// A persisted channel's file space across a stop (docs/plans/archive/agent-files.md R15; A12; debt D43): saved in the board's
// generation with its file table, restored before the first agent starts, refused onto a space already in use, and
// at the stop saved without any upload no posted message named. The supervisor and file spaces run against a fake
// Docker (FakeRuntime keeps each volume's entries) and the real state store on disk, on a fixed clock.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestInvalid, PersistMismatch, TeamLaunchFailed, classify } from '../../src/daemon/agents/index.js';
import { PersistedChannel, savedFiles } from '../../src/daemon/agents/persisted.js';
import { FileSpaceUnavailable, SpaceHoldsFiles, downloadBoundMs } from '../../src/daemon/files/index.js';
import { SavedDownloads } from '../../src/daemon/files/saved.js';
import { ChannelLock } from '../../src/daemon/files/lock.js';
import {
  StateStore,
  StateStoreCorrupt,
  TarParser,
  nodeStateFs,
  readStoredEntries,
  tarDirectory,
  tarFile,
  tarSymlink,
  type ChannelPointer,
  type SavedIndexEntry,
  type SavedReturnedFile,
} from '../../src/daemon/state/index.js';
import { DEFAULT_CHANNEL_BOUNDS } from '../../src/shared/allowance.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { present } from '../../src/shared/assert-present.js';
import type { DockerOutcome } from '../../src/daemon/container-runtime/index.js';
import { FILM_ALLOWANCE } from '../helpers/allowance.js';
import { FIXTURE_RECIPE, applyTar, type FakeEntry } from '../helpers/daemon-fakes.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { KEEPER, harness, persistenceRoot, until, type Harness } from '../helpers/persistence.js';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const VOLUME = 'asha-abcd1234-0123abcd-main';

/** Every harness's clock: each generation's savedAt and each file table row's time. */
const NOW = '2026-10-23T00:00:00.000Z';
const clock = () => new Date(NOW);

/** The sha256 of an empty board's record, `{"session":1,"entries":[]}` and a newline (shasum -a 256): 27 bytes. */
const EMPTY_BOARD_SHA256 = 'a63392ce1d6fd14f5b6b9f53bc980ccc7b4f987da5cf7b36c0b82ec32a8ba268';

afterEach(() => {
  vi.useRealTimers();
  // The spies on PersistedChannel's and ChannelLock's prototypes, whether or not the test that made them passed.
  vi.restoreAllMocks();
});

/** Teams persisting their files: `kept` (board and files), `filesonly`, and `boardonly` for the mismatch. */
const TEAMS = {
  'teams/kept/team.json': JSON.stringify({
    id: 'kept',
    description: 'Keeps its board and files.',
    persist: ['board', 'files'],
    entry: 'kim',
    members: [{ name: 'kim', recipe: 'kim.json' }],
  }),
  'teams/kept/kim.json': JSON.stringify({ ...KEEPER, id: 'kim', persist: ['workspace'] }),
  'teams/boardonly/team.json': JSON.stringify({
    id: 'boardonly',
    description: 'Keeps its board.',
    persist: ['board'],
    entry: 'kim',
    members: [{ name: 'kim', recipe: 'kim.json' }],
  }),
  'teams/boardonly/kim.json': JSON.stringify({ ...KEEPER, id: 'kim', persist: ['workspace'] }),
};

/** An upload's body. */
function body(files: { name: string; content: Buffer }[]): AsyncIterable<Uint8Array> {
  const all = Buffer.concat([
    Buffer.from(
      `${JSON.stringify(files.map((f) => ({ name: f.name, size: f.content.length, sha256: sha(f.content) })))}\n`,
    ),
    ...files.map((f) => f.content),
  ]);
  return {
    async *[Symbol.asyncIterator]() {
      await Promise.resolve();
      yield all;
    },
  };
}

/** An upload a posted message named: kept in the space and the file table. */
async function attached(h: Harness, name: string, content: string) {
  const r = await h.files.upload({
    channel: 'main',
    user: 'ivy',
    body: body([{ name, content: Buffer.from(content) }]),
  });
  if (!r.ok) throw new Error(r.detail);
  expect(h.files.claim('main', r.answer.upload).ok).toBe(true);
  h.files.used('main', r.answer.upload, { user: 'ivy', agents: ['kim-1'] });
  return r.answer;
}

/** The /channel path of an upload's one file, and the upload's folder in the space (`upload-<16 hex>`, random). */
function placed(answer: Awaited<ReturnType<typeof attached>>): { readonly path: string; readonly folder: string } {
  const path = present(answer.files[0], "the upload's first file").path;
  return { path, folder: present(path.split('/')[2], `${path}'s folder segment`) };
}

/** The file table's row for an upload of `content` by ivy, at `path`, recorded at NOW. */
function row(path: string, content: string) {
  return { path, size: Buffer.byteLength(content), sha256: sha(content), user: 'ivy', time: NOW };
}

/** A user's message delivered to kim and acknowledged: the channel's checkpoint follows. */
async function ackOne(h: Harness, text: string): Promise<void> {
  const before = h.inbox.get(h.container(0))?.length ?? 0;
  h.input(text, 'ivy');
  // A persisted member's next delivery is released once the checkpoint before it has run (agent-persistence R10).
  await until(() => {
    expect(h.inbox.get(h.container(0))?.length ?? 0).toBe(before + 1);
  });
  const member0 = h.container(0);
  h.ack(
    member0,
    present(present(h.inbox.get(member0), `inbox for ${member0}`).at(-1), `inbox for ${member0}, last entry`),
  );
}

/** The channel's promoted generation: its pointer, the entries of its files.tar and the tar itself, and its file table. */
async function saved(h: Harness) {
  const pointer = await h.state.readChannelPointer('main');
  if (pointer === undefined) throw new Error('no channel pointer');
  const dir = h.state.channelDir('main');
  const entries =
    pointer.assets.files === undefined
      ? []
      : await readStoredEntries(h.state.assetPath(dir, pointer, 'files'), 'channel', (f) => h.state.stream(f));
  const tar = pointer.assets.files === undefined ? undefined : await readFile(h.state.assetPath(dir, pointer, 'files'));
  const table = await h.state.readFilesTable(dir, pointer);
  const tableText =
    pointer.filesTable === undefined
      ? ''
      : await readFile(join(dir, `gen-${String(pointer.generation)}`, 'files-table.json'), 'utf8');
  return { pointer, entries, tar, table, tableText };
}

/** The entry names of a tar, in order. */
function tarNames(bytes: Buffer): string[] {
  const names: string[] = [];
  for (let at = 0; at + 512 <= bytes.length;) {
    const header = bytes.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const text = (from: number, length: number): string => header.subarray(from, from + length).toString('latin1');
    const end = (field: string): string => field.slice(0, field.includes('\0') ? field.indexOf('\0') : field.length);
    names.push(end(text(0, 100)));
    at += 512 + Math.ceil(parseInt(end(text(124, 12)).trim() || '0', 8) / 512) * 512;
  }
  return names;
}

/** Every record `h`'s logger wrote above info, whole: its warnings and errors. */
function failures(h: Harness): unknown[] {
  return h.logger.entries.filter((e) => e.level !== 'info');
}

/** A team launch's error whole: its class, team, member, members left online, message and cause. */
function refusal(error: unknown): unknown[] {
  const e = error as TeamLaunchFailed;
  return [e instanceof TeamLaunchFailed, e.team, e.member, e.stillOnline, e.message, e.cause];
}

/** An error of a class the supervisor does not export, as toEqual compares one: its name, message and own fields. */
function errorLike(name: string, message: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { name, ...fields });
}

/** A volume's entries, each copied: what a later change to the volume cannot reach. */
function snapshotOf(volume: { readonly entries: ReadonlyMap<string, unknown> }): [string, unknown][] {
  return [...volume.entries].map(([name, entry]) => [name, structuredClone(entry)]);
}

/**
 * The over_bound case's timeout, above its suite's 30 s: it saves a space of 1,001 entries twice on the real disk, 2.5 s
 * alone and 20.7 s at the slowest measured under load (2026-11-30, three or four copies of the persistence files at
 * once). 60 s is 2.9 times that.
 */
const OVER_BOUND_TIMEOUT_MS = 60_000;

// Each case writes generations to the real disk, fsync included, and waits on them with `until`, which bounds a wait by
// its test's timeout less a second (29 s here): bounded at 30 s, not vitest's 5 s, which legitimate work passed under
// disk load — a case that takes about 0.34 s alone (measured 2026-10-11) took over 5 s in a full shuffled run while
// Spotlight indexed at 98 % CPU (PRINCIPLES §14.5); under 8 parallel runs one took about 20 s (2026-11-04,
// R3-RELIABILITY-001).
describe("a persisted channel's files (R15, A12)", { timeout: 30_000 }, () => {
  it('saves board.json, files.tar rooted at channel/ and files-table.json in one generation; the table is exactly {path, size, sha256, user, time} and holds no message text', async () => {
    const h = await harness({ root: await persistenceRoot(TEAMS), clock });
    await h.supervisor.launchTeam('kept', h.main, h.teamSink);
    const a = placed(await attached(h, 'notes.txt', 'the attachment\n'));
    await ackOne(h, 'canary-7d1f message text');
    await until(async () => {
      expect((await h.state.readChannelPointer('main'))?.assets.files).toBeDefined();
    });
    const { pointer, entries, tar, table, tableText } = await saved(h);
    // The table's one row, exactly its five fields, the upload's time the clock's: no message text, no file name field.
    expect(tableText).toBe(`${JSON.stringify([row(a.path, 'the attachment\n')])}\n`);
    expect(table).toEqual([row(a.path, 'the attachment\n')]);
    expect(h.files.table('main')).toEqual([row(a.path, 'the attachment\n')]);
    // One generation of board, files and table: its files.tar the folder and the file under channel/, rounded to
    // whole blocks — three headers, the file's one data block and the two end blocks: 3,072 bytes; the record's hash
    // is the stored tar's own (its folder's name is random).
    expect(entries).toEqual([
      { name: 'channel', type: 'directory' },
      { name: `channel/${a.folder}`, type: 'directory' },
      { name: `channel/${a.folder}/notes.txt`, type: 'file', size: 15, sha256: sha('the attachment\n') },
    ]);
    expect(pointer).toEqual({
      kind: 'channel',
      generation: 1,
      savedAt: NOW,
      team: 'kept',
      assets: {
        board: { bytes: 27, files: 0, sha256: EMPTY_BOARD_SHA256 },
        files: { bytes: 3_072, files: 1, sha256: sha(present(tar, 'the stored files.tar')) },
      },
      filesTable: { bytes: Buffer.byteLength(tableText), files: 1, sha256: sha(tableText) },
      lastDelivery: null,
      memoryTainted: true,
    });
    expect(failures(h)).toEqual([]);
  });

  it('a persisted channel whose team saves no files does not persist files, and is still asked a checkpoint (files-delete-rename R17, R18; the delta review DU-L1)', async () => {
    const h = await harness({ root: await persistenceRoot(TEAMS), clock });
    await h.supervisor.launchTeam('boardonly', h.main, h.teamSink);
    expect([h.supervisor.persistsFiles('main'), h.supervisor.checkpointChannel('main')]).toEqual([false, true]);
    expect(failures(h)).toEqual([]);
  });

  it('a promotion drops each deleted returned file entry none of whose ids its returned files hold (files-delete-rename R17, A10)', async () => {
    const h = await harness({ root: await persistenceRoot(TEAMS), clock });
    await h.supervisor.launchTeam('kept', h.main, h.teamSink);
    await ackOne(h, 'one');
    await until(async () => {
      expect((await h.state.readChannelPointer('main'))?.generation).toBe(1);
    });
    const entry = { ids: ['f'.repeat(32)], path: 'b1.png', size: 3, sha256: sha('one') };
    expect(await h.state.addFilesDeleted('main', entry)).toEqual([{ ...entry, at: NOW }]);
    await ackOne(h, 'two');
    await until(async () => {
      expect((await h.state.readChannelPointer('main'))?.generation).toBe(2);
      expect(await h.state.readFilesDeleted('main')).toEqual([]);
    });
    expect(failures(h)).toEqual([]);
  });

  it('a restart fills the new space from files.tar before the first agent starts, and restores the file table', async () => {
    const root = await persistenceRoot(TEAMS);
    const first = await harness({ root, clock });
    await first.supervisor.launchTeam('kept', first.main, first.teamSink);
    const a = placed(await attached(first, 'notes.txt', 'kept across a stop\n'));
    await ackOne(first, 'one');
    await until(async () => {
      expect((await first.state.readChannelPointer('main'))?.assets.files).toBeDefined();
    });
    expect(first.files.table('main')).toEqual([row(a.path, 'kept across a stop\n')]);
    await first.supervisor.stopAll('test');

    const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
    await second.supervisor.launchTeam('kept', second.main, second.teamSink);
    const volume = 'asha-abcd1234-4567cdef-main';
    // The new space made, its one copy in the saved files (in place of an empty root's), and read, before kim starts.
    const kim = second.container(0);
    const image = present(second.runtime.starts[0], "kim's start").image;
    expect(second.runtime.calls).toEqual([
      'ensureReady 4321',
      `createVolume ${volume}`,
      `volumeLabel ${volume} asha.space`,
      `createHolder ${volume}-files ${image} ${volume}`,
      `copyIn ${volume}-files`,
      `copyIn ${volume}-files input ended, end blocks present`,
      `copyIn ${volume}-files exit 0`,
      `copyOut ${volume}-files /channel`,
      `start ${kim}`,
    ]);
    // The space holds the saved folder and its file, and nothing else, owned by the agent's user.
    const secondVolume = present(second.runtime.volumes.get(volume), `volume ${volume}`);
    expect([...secondVolume.entries]).toEqual([
      [a.folder, { type: 'dir', owner: '1000:1000' }],
      [
        a.path.slice('/channel/'.length),
        { type: 'file', content: Buffer.from('kept across a stop\n'), owner: '1000:1000', mode: 0o644 },
      ],
    ]);
    expect(secondVolume.rootOwner).toBe('1000:1000');
    // The table restored: the first run's row, as it was recorded then.
    expect(second.files.table('main')).toEqual([row(a.path, 'kept across a stop\n')]);
    expect([failures(first), failures(second)]).toEqual([[], []]);
  });

  it(
    'a space over its bound fails the save over_bound, keeps the previous generation, and says so on the channel once',
    async () => {
      const h = await harness({ root: await persistenceRoot(TEAMS), clock });
      await h.supervisor.launchTeam('kept', h.main, h.teamSink);
      await ackOne(h, 'one');
      await until(async () => {
        expect((await h.state.readChannelPointer('main'))?.generation).toBe(1);
      });
      const space = present(h.runtime.volumes.get(VOLUME), `volume ${VOLUME}`);
      for (let i = 0; i < 1_001; i++)
        space.entries.set(`f${String(i)}`, {
          type: 'file',
          content: Buffer.from('x'),
          owner: '1000:1000',
          mode: 0o644,
        });
      const notices: string[] = [];
      h.main.watchAll((e) => {
        if (e.type === 'message' && e.message.text.startsWith('⚠')) notices.push(e.message.text);
      });
      await ackOne(h, 'two');
      await until(() => {
        expect(h.logger.entries.some((e) => e.event === 'state.save_failed')).toBe(true);
      });
      await ackOne(h, 'three');
      await until(() => {
        expect(h.logger.entries.filter((e) => e.event === 'state.save_failed')).toHaveLength(2);
      });
      // The two failed saves, whole, and nothing else above info: the space's root and f0 to f999 are 1,001 entries, f999
      // the one past the space's bound of 1,000.
      const overBound = {
        level: 'error',
        event: 'state.save_failed',
        fields: {
          identity: 'main',
          asset: 'files',
          reason: 'over_bound',
          error: new Error('channel/f999: channel is over its bound of 1000 entries'),
        },
      };
      expect(failures(h)).toEqual([overBound, overBound]);
      expect((await h.state.readChannelPointer('main'))?.generation).toBe(1);
      expect(notices).toEqual([
        "⚠ channel main's state is not being saved (over_bound); what changes on its board and in /channel from now on is lost when it stops",
      ]);
    },
    OVER_BOUND_TIMEOUT_MS,
  );

  it('onto a channel whose space holds a file this run: refused files_space_in_use and the space unchanged; onto an empty one: filled', async () => {
    const root = await persistenceRoot({ ...TEAMS, 'recipes/greeter.json': JSON.stringify(FIXTURE_RECIPE) });
    const first = await harness({ root, clock });
    await first.supervisor.launchTeam('kept', first.main, first.teamSink);
    const kept = placed(await attached(first, 'saved.txt', 'from the last run\n'));
    await ackOne(first, 'one');
    await until(async () => {
      expect((await first.state.readChannelPointer('main'))?.assets.files).toBeDefined();
    });
    await first.supervisor.stopAll('test');

    // In use: an agent of this run made the space, a file was attached, the agent left.
    const busy = await harness({ root, home: first.home, runId: '4567cdef', base: 'greet', clock });
    const greeter = await busy.supervisor.launchNew('greeter', busy.main, busy.sink);
    await attached(busy, 'this-run.txt', 'this run\n');
    await busy.supervisor.stopHandle('main', greeter.handle, 'test');
    const volume = 'asha-abcd1234-4567cdef-main';
    const busyVolume = present(busy.runtime.volumes.get(volume), `volume ${volume}`);
    const before = snapshotOf(busyVolume);
    const error = await busy.supervisor.launchTeam('kept', busy.main, busy.teamSink).catch((e: unknown) => e);
    const message =
      "channel main's file space already holds files this run put there, and the team's saved files would replace them; stop the daemon first (asha --stop)";
    expect(refusal(error)).toEqual([
      true,
      'kept',
      'kim',
      [],
      `team kept: member "kim" did not start: ${message}`,
      errorLike('FilesSpaceInUse', message, { channel: 'main' }),
    ]);
    expect(classify(error)).toBe('files_space_in_use');
    // Every entry as it was, its content and mode included.
    expect(snapshotOf(busyVolume)).toEqual(before);

    // Empty: the agent left before any file came.
    const empty = await harness({ root, home: first.home, runId: '89abcdef', base: 'greet', clock });
    const g = await empty.supervisor.launchNew('greeter', empty.main, empty.sink);
    await empty.supervisor.stopHandle('main', g.handle, 'test');
    await empty.supervisor.launchTeam('kept', empty.main, empty.teamSink);
    const emptyVolume = present(
      empty.runtime.volumes.get('asha-abcd1234-89abcdef-main'),
      'volume asha-abcd1234-89abcdef-main',
    );
    // Filled with the saved folder and its file alone, each whole, owned by the agent's user, and its table restored.
    expect([...emptyVolume.entries]).toEqual([
      [kept.folder, { type: 'dir', owner: '1000:1000' }],
      [
        kept.path.slice('/channel/'.length),
        { type: 'file', content: Buffer.from('from the last run\n'), owner: '1000:1000', mode: 0o644 },
      ],
    ]);
    expect(empty.files.table('main')).toEqual([row(kept.path, 'from the last run\n')]);
    expect([failures(first), failures(busy), failures(empty)]).toEqual([[], [], []]);
  });

  it("a team failing before its first member's start fills the new space leaves its saved files unfilled: the solo agent after it gets the space empty (the cleanup review's R1-DESIGN-004)", async () => {
    const root = await persistenceRoot({ ...TEAMS, 'recipes/greeter.json': JSON.stringify(FIXTURE_RECIPE) });
    const first = await harness({ root, clock });
    await first.supervisor.launchTeam('kept', first.main, first.teamSink);
    await attached(first, 'saved.txt', 'from the last run\n');
    await ackOne(first, 'one');
    await until(async () => {
      expect((await first.state.readChannelPointer('main'))?.assets.files).toBeDefined();
    });
    await first.supervisor.stopAll('test');

    const second = await harness({ root, home: first.home, runId: '4567cdef', base: 'greet', clock });
    // kim's start fails at its first step, before it makes the space the saved files were set up to fill.
    const unconfined = new Error('the container runtime cannot confine its containers');
    second.runtime.readyError = unconfined;
    const error = await second.supervisor.launchTeam('kept', second.main, second.teamSink).catch((e: unknown) => e);
    expect(refusal(error)).toEqual([
      true,
      'kept',
      'kim',
      [],
      'team kept: member "kim" did not start: the container runtime cannot confine its containers',
      unconfined,
    ]);
    second.runtime.readyError = undefined;
    await second.supervisor.launchNew('greeter', second.main, second.sink);
    const volume = 'asha-abcd1234-4567cdef-main';
    expect([...present(second.runtime.volumes.get(volume), `volume ${volume}`).entries.keys()]).toEqual([]);
    expect(second.files.table('main')).toEqual([]);
    // kim's failed start is the team's failure, logged; the greeter's launch after it logged nothing above info.
    expect([failures(first), failures(second)]).toEqual([
      [],
      [
        {
          level: 'error',
          event: 'team.launch_failed',
          fields: { team: 'kept', channel: 'main', member: 'kim', stopping: [], error: unconfined },
        },
      ],
    ]);
  });

  // Found 2026-12-11 (applications R81a): a launch that failed once its first member's start had filled the space left it
  // behind, and every later launch was refused files_space_in_use until the daemon restarted.
  describe('a team launch that failed leaves the next one able to', () => {
    const PAIR = {
      ...TEAMS,
      'teams/kept/team.json': JSON.stringify({
        id: 'kept',
        description: 'Keeps its board and files.',
        persist: ['board', 'files'],
        entry: 'kim',
        members: ['kim', 'lee'].map((name) => ({ name, recipe: `${name}.json` })),
      }),
      'teams/kept/lee.json': JSON.stringify({ ...KEEPER, id: 'lee', persist: ['workspace'] }),
      'teams/beside/team.json': JSON.stringify({
        id: 'beside',
        description: 'Keeps the same.',
        persist: ['board', 'files'],
        entry: 'max',
        members: [{ name: 'max', recipe: 'max.json' }],
      }),
      'teams/beside/max.json': JSON.stringify({ ...KEEPER, id: 'max', persist: ['workspace'] }),
      'recipes/greeter.json': JSON.stringify(FIXTURE_RECIPE),
    };
    const SPACE = 'asha-abcd1234-4567cdef-main';

    /** A home whose channel saved one file, a new run on it with nobody online, and `lee`, the second member, failing. */
    async function afterRestart(kim: readonly string[] = ['workspace']) {
      // The earlier run's team of one, so one acknowledgement settles its message.
      const first = await harness({ root: await persistenceRoot(TEAMS), clock });
      await first.supervisor.launchTeam('kept', first.main, first.teamSink);
      const kept = placed(await attached(first, 'saved.txt', 'from the last run\n'));
      await ackOne(first, 'one');
      await until(async () => {
        expect((await first.state.readChannelPointer('main'))?.assets.files).toBeDefined();
      });
      await first.supervisor.stopAll('test');
      const h = await harness({
        root: await persistenceRoot({
          ...PAIR,
          'teams/kept/kim.json': JSON.stringify({ ...KEEPER, id: 'kim', persist: kim }),
        }),
        home: first.home,
        runId: '4567cdef',
        clock,
      });
      const connect = h.runtime.onStart;
      const launch = (team = 'kept') =>
        h.supervisor.launchTeam(team, h.main, h.teamSink).then(
          (agents) => agents.map((agent) => agent.handle),
          (error: unknown) => error,
        );
      const fails = async (): Promise<unknown> => {
        let started = 0;
        h.runtime.onStart = (spec) => {
          started += 1;
          if (started === 2) h.runtime.exit(spec.name, 1);
          else connect(spec);
        };
        const error = await launch();
        h.runtime.onStart = connect;
        return error instanceof TeamLaunchFailed ? error.member : error;
      };
      const space = () => h.runtime.volumes.get(SPACE)?.entries;
      return { h, launch, fails, space, saved: [kept.folder, kept.path.slice('/channel/'.length)] };
    }

    it('its space goes with it, and the next fills the saved files anew', async () => {
      const t = await afterRestart();
      expect(await t.fails()).toBe('lee');
      expect([t.space(), t.h.files.exists('main'), t.h.supervisor.hasAgentsOn('main')]).toEqual([
        undefined,
        false,
        false,
      ]);
      expect(await t.launch()).toEqual(['kim-2', 'lee-1']);
      expect([...(t.space()?.keys() ?? [])]).toEqual(t.saved);
    });

    it('so does an empty one an agent of this run left, which it had filled', async () => {
      const t = await afterRestart();
      const greeter = await t.h.supervisor.launchNew('greeter', t.h.main, t.h.sink);
      await t.h.supervisor.stopHandle('main', greeter.handle, 'test');
      expect(await t.fails()).toBe('lee');
      expect(t.space()).toBeUndefined();
      expect(await t.launch()).toEqual(['kim-2', 'lee-1']);
    });

    it("but never one that held an agent's files: the team is refused, as before, and they are kept", async () => {
      const t = await afterRestart();
      const greeter = await t.h.supervisor.launchNew('greeter', t.h.main, t.h.sink);
      const mine: FakeEntry = { type: 'file', content: Buffer.from('mine'), owner: '1000:1000', mode: 0o644 };
      present(t.space(), 'the space').set('mine.txt', mine);
      await t.h.supervisor.stopHandle('main', greeter.handle, 'test');
      expect(classify(await t.launch())).toBe('files_space_in_use');
      expect([...(t.space() ?? [])]).toEqual([['mine.txt', mine]]);
    });

    it('nor while another agent came onto the channel meanwhile, whose space it then is', async () => {
      const t = await afterRestart();
      const connect = t.h.runtime.onStart;
      let started = 0;
      let greeter: Promise<unknown> | undefined;
      t.h.runtime.onStart = (spec) => {
        started += 1;
        if (started !== 2) {
          connect(spec);
          return;
        }
        // The greeter comes online as lee's start fails.
        greeter = t.h.supervisor.launchNew('greeter', t.h.main, t.h.sink).then(() => {
          t.h.runtime.exit(spec.name, 1);
        });
      };
      expect(await t.launch()).toBeInstanceOf(TeamLaunchFailed);
      await greeter;
      expect([...(t.space()?.keys() ?? [])]).toEqual(t.saved);
    });

    /** The launch, its second member's start given to `meanwhile`, which ends it when done. */
    async function failsAfter(t: Awaited<ReturnType<typeof afterRestart>>, meanwhile: () => Promise<unknown>) {
      const connect = t.h.runtime.onStart;
      let started = 0;
      const done = Promise.withResolvers<undefined>();
      t.h.runtime.onStart = (spec) => {
        started += 1;
        if (started !== 2) {
          connect(spec);
          return;
        }
        meanwhile().then(
          () => {
            done.resolve(undefined);
            t.h.runtime.exit(spec.name, 1);
          },
          (error: unknown) => {
            done.reject(error);
            t.h.runtime.exit(spec.name, 1);
          },
        );
      };
      const error = await t.launch();
      t.h.runtime.onStart = connect;
      await done.promise;
      expect(error).toBeInstanceOf(TeamLaunchFailed);
    }

    it("nor one a solo agent wrote to meanwhile, though it has left, or a person's file went into: they are kept", async () => {
      const solo = await afterRestart();
      const mine: FakeEntry = { type: 'file', content: Buffer.from('mine'), owner: '1000:1000', mode: 0o644 };
      await failsAfter(solo, async () => {
        const greeter = await solo.h.supervisor.launchNew('greeter', solo.h.main, solo.h.sink);
        present(solo.space(), 'the space').set('mine.txt', mine);
        await solo.h.supervisor.stopHandle('main', greeter.handle, 'test');
      });
      expect([...(solo.space()?.keys() ?? [])]).toEqual([...solo.saved, 'mine.txt']);
      const sent = await afterRestart();
      let folder = '';
      await failsAfter(sent, async () => {
        ({ folder } = placed(await attached(sent.h, 'new.txt', 'sent to kim\n')));
      });
      expect([...(sent.space()?.keys() ?? [])]).toEqual([...sent.saved, folder, `${folder}/new.txt`]);
      expect(classify(await sent.launch())).toBe('files_space_in_use');
    });

    it('nor one an agent returned a file from, or a whole team had before its members left', async () => {
      const t = await afterRestart([]);
      await failsAfter(t, async () => {
        const paths = [`/channel/${present(t.saved[1], 'the saved file')}`];
        const returned = await t.h.files.returnFiles({
          channel: 'main',
          user: 'ivy',
          handle: 'kim-1',
          conversation: 'c1',
          paths,
        });
        expect(returned.ok).toBe(true);
      });
      expect([...(t.space()?.keys() ?? [])]).toEqual(t.saved);
      const whole = await afterRestart();
      expect(await whole.launch()).toEqual(['kim-1', 'lee-1']);
      for (const handle of ['kim-1', 'lee-1']) await whole.h.supervisor.stopHandle('main', handle, 'test');
      expect(await whole.fails()).toBe('lee');
      expect([...(whole.space()?.keys() ?? [])]).toEqual(whole.saved);
    });

    it('a solo agent launched as it goes waits for that, and is given one of its own', async () => {
      const t = await afterRestart();
      const gate = Promise.withResolvers<undefined>();
      const { files, runtime } = t.h;
      await files.ensure('main', 'an-image');
      runtime.onListSpace = async () => {
        await gate.promise;
        return undefined;
      };
      const first = files.usage('main');
      const removed = files.remove('main');
      const ensured = files.ensure('main', 'another-image');
      gate.resolve(undefined);
      await Promise.all([first, removed]);
      expect([await ensured, files.exists('main')]).toEqual([SPACE, true]);
      expect(runtime.calls.filter((call) => /^(create|remove)Volume/.test(call))).toEqual([
        `createVolume ${SPACE}`,
        `removeVolume ${SPACE}`,
        `createVolume ${SPACE}`,
      ]);
    });

    it('of two that overlap, the last to fail takes it', async () => {
      const t = await afterRestart();
      const connect = t.h.runtime.onStart;
      const held: string[] = [];
      t.h.runtime.onStart = (spec) => {
        if (/-(lee|max)-/.test(spec.name)) held.push(spec.name);
        else connect(spec);
      };
      const first = t.launch();
      await until(() => {
        expect(held).toHaveLength(1);
      });
      // The second is on its way, with nothing started yet, when the first fails.
      const gate = Promise.withResolvers<undefined>();
      const ready = t.h.runtime.readyPorts.length;
      t.h.runtime.onEnsureReady = () => gate.promise.then(() => undefined);
      const both = [first, t.launch('beside')];
      await until(() => {
        expect(t.h.runtime.readyPorts).toHaveLength(ready + 1);
      });
      t.h.runtime.exit(
        present(
          held.find((name) => name.includes('-lee-')),
          'lee',
        ),
        1,
      );
      await both[0];
      expect([...(t.space()?.keys() ?? [])]).toEqual(t.saved);
      gate.resolve(undefined);
      await until(() => {
        expect(held).toHaveLength(2);
      });
      t.h.runtime.exit(
        present(
          held.find((name) => name.includes('-max-')),
          'max',
        ),
        1,
      );
      for (const each of await Promise.all(both)) expect(each).toBeInstanceOf(TeamLaunchFailed);
      expect(t.space()).toBeUndefined();
    });

    // Docker makes a volume a container names and does not find: a save that read the space after its removal found it
    // empty, and replaced the saved files with nothing.
    it('a checkpoint under way as it fails ends before the space goes, what it saves the files as they were', async () => {
      // kim keeps nothing of its own, so it answers before its team is whole.
      const t = await afterRestart([]);
      const gate = Promise.withResolvers<undefined>();
      const order: string[] = [];
      const begin = t.h.state.begin.bind(t.h.state);
      const copyOut = t.h.runtime.copyOut.bind(t.h.runtime);
      let gated = false;
      await failsAfter(t, async () => {
        // Held before it asks for the space's lock, which the removal would otherwise take first.
        t.h.state.begin = async (dir) => {
          gated = true;
          await gate.promise;
          return begin(dir);
        };
        t.h.runtime.copyOut = async (...args) => {
          const copied = await copyOut(...args);
          order.push('copied');
          return copied;
        };
        const removeVolume = t.h.runtime.removeVolume.bind(t.h.runtime);
        t.h.runtime.removeVolume = (volume) => {
          order.push('removed');
          return removeVolume(volume);
        };
        await ackOne(t.h, 'while lee starts');
        await until(() => {
          expect(gated).toBe(true);
        });
        setTimeout(() => {
          gate.resolve(undefined);
        }, 50);
      });
      expect(order).toEqual(['copied', 'removed']);
      const names = (await saved(t.h)).entries.map((entry) => entry.name);
      expect(names).toEqual(['channel', ...t.saved.map((name) => `channel/${name}`)]);
      expect(await t.launch()).toEqual(['kim-2', 'lee-1']);
      expect([...(t.space()?.keys() ?? [])]).toEqual(t.saved);
    });

    it('a stop meanwhile saves what is there, before the space goes with it', async () => {
      const t = await afterRestart();
      const connect = t.h.runtime.onStart;
      const starting = Promise.withResolvers<undefined>();
      t.h.runtime.onStart = (spec) => {
        if (spec.name.includes('-lee-')) starting.resolve(undefined);
        else connect(spec);
      };
      const launch = t.launch();
      await starting.promise;
      const mine: FakeEntry = { type: 'file', content: Buffer.from('mine'), owner: '1000:1000', mode: 0o644 };
      present(t.space(), 'the space').set('mine.txt', mine);
      await t.h.supervisor.stopChannel('main', 'cli', () => undefined);
      expect(await launch).toBeInstanceOf(TeamLaunchFailed);
      const names = (await saved(t.h)).entries.map((entry) => entry.name);
      expect(names).toEqual(['channel', ...['mine.txt', ...t.saved].map((name) => `channel/${name}`)]);
      expect(t.space()).toBeUndefined();
    });

    it('a read, a save or a fill that waited for the space through its removal is refused, and makes nothing anew', async () => {
      const t = await afterRestart();
      const { files, runtime } = t.h;
      await files.ensure('main', 'an-image');
      const gate = Promise.withResolvers<undefined>();
      runtime.onListSpace = async () => {
        await gate.promise;
        return undefined;
      };
      const first = files.usage('main');
      const removed = files.remove('main');
      const { signal } = new AbortController();
      const waiting = [
        files.usage('main'),
        files.saveListing('main', signal),
        files.snapshot('main', () => () => Promise.resolve('more'), signal),
        files.readForPlugin('main', '', () => Promise.resolve('more'), signal),
        files.fillIfEmpty('main', { archive: () => body([]), table: [] }),
      ];
      gate.resolve(undefined);
      await first;
      await removed;
      const why = 'the space of channel main was removed';
      const ends = await Promise.allSettled(waiting as Promise<unknown>[]);
      expect(ends.map((end) => (end.status === 'fulfilled' ? end.value : (end.reason as Error).message))).toEqual([
        why,
        { ok: false, detail: why },
        { ok: false, detail: why },
        { ok: false, detail: why },
        expect.stringContaining(why),
      ]);
      expect(runtime.volumes.has(SPACE)).toBe(false);
    });

    it.each([
      ['a space the launch makes', false],
      ['an empty one that was there', true],
    ])(
      'when the copy of the saved files into %s fails part way: nothing of it stays, and they are still saved',
      async (_name, there) => {
        const t = await afterRestart();
        if (there) {
          const greeter = await t.h.supervisor.launchNew('greeter', t.h.main, t.h.sink);
          await t.h.supervisor.stopHandle('main', greeter.handle, 'test');
        }
        const pointer = await t.h.state.readChannelPointer('main');
        // The first copy of the saved files extracts them, then fails, as one cut short would.
        let cut = false;
        t.h.runtime.onCopyIn = async (name, input) => {
          if (cut || !input.bytes.includes('from the last run')) return undefined;
          cut = true;
          await applyTar(t.h.runtime.spaceOf(name), input.bytes);
          return { kind: 'exited', code: 1, stderr: 'Error: no space left on device' };
        };
        expect(classify(await t.launch())).toBe('container_runtime');
        expect([cut, [...(t.space()?.keys() ?? [])]]).toEqual([true, []]);
        expect(await t.h.state.readChannelPointer('main')).toEqual(pointer);
        expect(await t.launch()).toEqual(['kim-1', 'lee-1']);
        expect([...(t.space()?.keys() ?? [])]).toEqual(t.saved);
      },
    );

    it('a space that cannot be removed is logged, and the launch answers its own failure', async () => {
      const t = await afterRestart();
      t.h.runtime.removeVolume = () => Promise.reject(new Error('volume is in use'));
      expect(await t.fails()).toBe('lee');
      expect(t.h.logger.entries.map((entry) => entry.event)).toContain('files.space_remove_failed');
    });
  });

  it('a team persisting only the board, launched onto an online channel persisting board and files: persist_mismatch', async () => {
    const h = await harness({ root: await persistenceRoot(TEAMS), clock });
    await h.supervisor.launchTeam('kept', h.main, h.teamSink);
    const error = await h.supervisor.launchTeam('boardonly', h.main, h.teamSink).catch((e: unknown) => e);
    expect(classify(error)).toBe('persist_mismatch');
    expect(refusal(error)).toEqual([
      true,
      'boardonly',
      'kim',
      [],
      'team boardonly: member "kim" did not start: channel main is online persisting [board, files], and team boardonly persists [board]; stop it first (asha --stop)',
      new PersistMismatch('main', ['board', 'files'], 'boardonly', ['board']),
    ]);
    // A refusal is its caller's to report: the supervisor logged nothing above info.
    expect(failures(h)).toEqual([]);
  });

  it('a team persisting only the board, launched after a restart onto a channel whose saved state holds board and files: persist_mismatch, the generation kept (completion review, finding 6)', async () => {
    const root = await persistenceRoot(TEAMS);
    const first = await harness({ root, clock });
    await first.supervisor.launchTeam('kept', first.main, first.teamSink);
    await attached(first, 'notes.txt', 'kept across a stop\n');
    await ackOne(first, 'one');
    await until(async () => {
      expect((await first.state.readChannelPointer('main'))?.assets.files).toBeDefined();
    });
    await first.supervisor.stopAll('test');
    const kept = await first.state.readChannelPointer('main');

    const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
    const error = await second.supervisor
      .launchTeam('boardonly', second.main, second.teamSink)
      .catch((e: unknown) => e);
    expect(classify(error)).toBe('persist_mismatch');
    const message =
      "channel main's saved state holds [board, files], and team boardonly persists [board]: its next save would drop files; launch a team that persists them, or remove them with asha --reset-state channel=main";
    expect(refusal(error)).toEqual([
      true,
      'boardonly',
      'kim',
      [],
      `team boardonly: member "kim" did not start: ${message}`,
      errorLike('SavedAssetsDropped', message, {
        channel: 'main',
        saved: ['board', 'files'],
        team: 'boardonly',
        persist: ['board'],
      }),
    ]);
    // Refused before any runtime call, its saved generation kept, nothing logged above info.
    expect(second.runtime.calls).toEqual([]);
    expect(await second.state.readChannelPointer('main')).toEqual(kept);
    expect([failures(first), failures(second)]).toEqual([[], []]);
  });

  it("at the stop the final checkpoint takes the lock with an upload in flight (aborted, not rolled back), and is promoted on the daemon's clock before its 5 s bound can pass, saving no unused upload's folder or records", async () => {
    // The daemon's timers are fake, so no bound fires unless the test moves them, and it never does: a final
    // checkpoint that waited for the upload's lock would wait out its STATE_STOP_CHECKPOINT_MS and fail `timeout`
    // only if its timer fired; here it never fires, and the stop settling at all shows it never waited for it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = await harness({ root: await persistenceRoot(TEAMS), clock });
    await h.supervisor.launchTeam('kept', h.main, h.teamSink);
    const used = placed(await attached(h, 'used.txt', 'named by a message\n'));
    const unused = await h.files.upload({
      channel: 'main',
      user: 'ivy',
      body: body([{ name: 'unused.txt', content: Buffer.from('answered, never named') }]),
    });
    if (!unused.ok) throw new Error(unused.detail);
    // A failed copy whose rollback failed: its folder stays in the space.
    h.runtime.onCopyIn = async (_n, input): Promise<DockerOutcome> => {
      await applyTar(present(h.runtime.volumes.get(VOLUME), `volume ${VOLUME}`), input.bytes);
      return { kind: 'exited', code: 1, stderr: 'failed after extracting' };
    };
    h.runtime.onRollback = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'cannot remove' });
    const failed = await h.files.upload({
      channel: 'main',
      user: 'ivy',
      body: body([{ name: 'failed.txt', content: Buffer.from('f') }]),
    });
    const space = present(h.runtime.volumes.get(VOLUME), `volume ${VOLUME}`);
    const failedFolder = present(
      [...space.entries.keys()].find((n) => n.endsWith('/failed.txt'))?.split('/')[0],
      "the failed upload's folder",
    );
    // The refusal whole, its drain of the request's body the server's to call.
    expect(failed).toEqual({
      ok: false,
      reason: 'rollback_failed',
      status: 500,
      detail: `the failed copy's folder ${failedFolder} could not be removed`,
      drain: expect.any(Function) as unknown,
    });
    h.runtime.onRollback = () => Promise.resolve(undefined);
    // In flight: extracted, then held until the stop kills it.
    h.runtime.onCopyIn = async (_n, input, signal) => {
      await applyTar(present(h.runtime.volumes.get(VOLUME), `volume ${VOLUME}`), input.bytes);
      return new Promise((_, reject) =>
        signal?.addEventListener(
          'abort',
          () => {
            reject(signal.reason as Error);
          },
          { once: true },
        ),
      );
    };
    const inFlight = h.files.upload({
      channel: 'main',
      user: 'ivy',
      body: body([{ name: 'inflight.txt', content: Buffer.from('i') }]),
    });
    await until(() => {
      expect([...space.entries.keys()].some((n) => n.endsWith('/inflight.txt'))).toBe(true);
    });
    await h.supervisor.stopAll('test');
    // The in-flight copy killed by the stop, and not rolled back: the one rollback is the failed copy's, of its folder.
    expect(await inFlight).toEqual({
      ok: false,
      reason: 'stopping',
      status: 503,
      detail: 'the daemon is stopping; the copy was killed',
      drain: expect.any(Function) as unknown,
    });
    const image = present(h.runtime.starts[0], "kim's start").image;
    expect(h.runtime.rollbacks).toEqual([{ volume: VOLUME, image, folder: failedFolder }]);
    // The stop's final checkpoint promoted main's first generation — its board's 27 bytes and its files.tar's 3,072,
    // the used upload's folder and file — and no save failed.
    const { pointer, entries, tar, table, tableText } = await saved(h);
    expect(h.logger.entries.filter((e) => e.event === 'state.promoted' && e.fields['identity'] === 'main')).toEqual([
      { level: 'info', event: 'state.promoted', fields: { identity: 'main', generation: 1, bytes: 3_099, files: 1 } },
    ]);
    expect(pointer).toEqual({
      kind: 'channel',
      generation: 1,
      savedAt: NOW,
      team: 'kept',
      assets: {
        board: { bytes: 27, files: 0, sha256: EMPTY_BOARD_SHA256 },
        files: { bytes: 3_072, files: 1, sha256: sha(present(tar, 'the stored files.tar')) },
      },
      filesTable: { bytes: Buffer.byteLength(tableText), files: 1, sha256: sha(tableText) },
      lastDelivery: null,
      memoryTainted: false,
    });
    // Saved: the used upload's folder and file alone, and its row alone.
    expect(entries).toEqual([
      { name: 'channel', type: 'directory' },
      { name: `channel/${used.folder}`, type: 'directory' },
      { name: `channel/${used.folder}/used.txt`, type: 'file', size: 19, sha256: sha('named by a message\n') },
    ]);
    expect(table).toEqual([row(used.path, 'named by a message\n')]);
    // Above info, and nothing else: the failed copy, its failed rollback and its refusal, then the in-flight copy's
    // refusal as the stop killed it — no state.save_failed.
    const refused = (reason: string, detail: string) => ({
      level: 'error',
      event: 'files.refused',
      fields: { channel: 'main', reason, name: null, error: new Error(detail) },
    });
    expect(failures(h)).toEqual([
      {
        level: 'error',
        event: 'files.copy_failed',
        fields: {
          channel: 'main',
          volume: VOLUME,
          folder: failedFolder,
          reason: 'exit',
          error: new Error('docker cp exited 1: failed after extracting'),
        },
      },
      {
        level: 'error',
        event: 'files.rollback_failed',
        fields: {
          channel: 'main',
          volume: VOLUME,
          folder: failedFolder,
          error: new Error('the rollback exited 1: cannot remove'),
        },
      },
      refused('rollback_failed', `the failed copy's folder ${failedFolder} could not be removed`),
      refused('stopping', 'the daemon is stopping; the copy was killed'),
    ]);
  });
});

// docs/plans/archive/film-crew.md R34 (A7, A18): a channel whose team declares an allowance saves its files in increments —
// only what changed, each file by its own copy without the space's lock, promoted in part at its bound — and is
// restored in bounded archives with its bounds and returned files. R32a's records persist with it.
// docs/plans/archive/image-generation.md R39 (the owner, 2026-12-06: the website's past images all said "The server no longer has
// this picture"): a channel saved whole keeps each returned file's id with its files, so a reply's file downloads again
// by the same id after a restart — from the saved generation while the channel has no space (files/saved.ts), and
// from the restored space once its team is launched again. Before, a whole save kept the bytes and not the ids.
describe(
  "a persisted channel's returned files across a restart, saved whole (image-generation R39)",
  { timeout: 30_000 },
  () => {
    const PICTURE = Buffer.alloc(5_000, 9);
    const picture = { type: 'file', content: PICTURE, owner: '1000:1000', mode: 0o644 } as const;

    /** A download into memory: its outcome and its bytes. */
    async function fetched(
      download: (id: string, sink: Parameters<SavedDownloads['download']>[1]) => Promise<unknown>,
      id: string,
    ): Promise<readonly [unknown, Buffer, number | undefined]> {
      const bytes: Buffer[] = [];
      let size: number | undefined;
      const answer = await download(id, {
        begin: (file) => {
          size = file.size;
        },
        write: (chunk) => {
          bytes.push(chunk);
          return Promise.resolve();
        },
      });
      return [answer, Buffer.concat(bytes), size] as const;
    }

    /** A run of `kept` that returns b1.png and an attachment, saves them, and stops: their records and the root. */
    async function returnedAndStopped() {
      const root = await persistenceRoot(TEAMS);
      const first = await harness({ root, clock });
      await first.supervisor.launchTeam('kept', first.main, first.teamSink);
      present(first.runtime.volumes.get(VOLUME), `volume ${VOLUME}`).entries.set('b1.png', picture);
      const upload = placed(await attached(first, 'brief.txt', 'a blue mug\n'));
      const returned = await first.files.returnFiles({
        channel: 'main',
        conversation: 'c1',
        user: 'ivy',
        handle: 'kim-1',
        paths: ['/channel/b1.png', upload.path],
      });
      if (!returned.ok) throw new Error(returned.rule);
      await ackOne(first, 'one');
      await until(async () => {
        expect((await first.state.readChannelPointer('main'))?.filesReturned).toBeDefined();
      });
      await first.supervisor.stopAll('test');
      return { root, first, upload, files: returned.files };
    }

    it("saves files-returned.json beside files.tar, exactly each record's id, name, size, sha256, conversation and an attachment's folder", async () => {
      const { first, upload, files } = await returnedAndStopped();
      const pointer = present(await first.state.readChannelPointer('main'), 'the channel pointer');
      const dir = first.state.channelDir('main');
      const ids = files.map((f) => f.id);
      expect(pointer.filesIncrements).toBeUndefined();
      expect(await first.state.readFilesReturned(dir, pointer)).toEqual([
        { id: ids[0], name: 'b1.png', size: 5_000, sha256: sha(PICTURE), conversation: 'c1' },
        {
          id: ids[1],
          name: 'brief.txt',
          size: 11,
          sha256: sha('a blue mug\n'),
          conversation: 'c1',
          folder: upload.folder,
        },
      ]);
      expect(failures(first)).toEqual([]);
    });

    it('with the channel down after a restart, each returned file downloads from the saved generation by its id, byte for byte; an id no channel saved is unknown', async () => {
      const { root, first, files } = await returnedAndStopped();
      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      const saved = new SavedDownloads({
        state: second.state,
        logger: second.logger,
        live: (channel) => second.files.exists(channel),
        boundMs: downloadBoundMs,
      });
      const download = (id: string, sink: Parameters<SavedDownloads['download']>[1]) => saved.download(id, sink);
      const [b1, brief] = files.map((f) => f.id);
      expect(second.files.exists('main')).toBe(false);
      expect(await fetched(download, present(b1, 'b1.png'))).toEqual([{ ok: true }, PICTURE, 5_000]);
      expect(await fetched(download, present(brief, 'brief.txt'))).toEqual([
        { ok: true },
        Buffer.from('a blue mug\n'),
        11,
      ]);
      const nobody = 'f'.repeat(32);
      expect(await fetched(download, nobody)).toEqual([
        { ok: false, reason: 'unknown', rule: `no returned file ${nobody}` },
        Buffer.alloc(0),
        undefined,
      ]);
      // files-tab-redesign R4, Q8: what the cloud's list asks, with no byte read: the saved files know both, and no other.
      expect([
        await saved.knows(present(b1, 'b1.png')),
        await saved.knows(present(brief, 'brief.txt')),
        await saved.knows(nobody),
      ]).toEqual([true, true, false]);
      expect(second.files.knows(present(b1, 'b1.png'))).toBe(false);
      // docs/plans/chat.md step 3: whose channel each is, which holds an application key to its own channel's files.
      expect([
        await saved.channelOf(present(b1, 'b1.png')),
        await saved.channelOf(nobody),
        await saved.channelOf('not an id'),
        second.files.channelOf(present(b1, 'b1.png')),
      ]).toEqual(['main', undefined, undefined, undefined]);
      // The space's own download knows none of them before the team is launched: the saved files are what answers.
      expect(await fetched((id, sink) => second.files.download(id, sink), present(b1, 'b1.png'))).toEqual([
        { ok: false, reason: 'unknown', rule: `no returned file ${String(b1)}` },
        Buffer.alloc(0),
        undefined,
      ]);
      expect(failures(second)).toEqual([]);
    });

    it('once the team is launched again its restored space downloads the same ids, and the saved files no longer answer for the live channel', async () => {
      const { root, first, files } = await returnedAndStopped();
      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      await second.supervisor.launchTeam('kept', second.main, second.teamSink);
      const [b1] = files.map((f) => f.id);
      const id = present(b1, 'b1.png');
      expect(await fetched((i, sink) => second.files.download(i, sink), id)).toEqual([{ ok: true }, PICTURE, 5_000]);
      const saved = new SavedDownloads({
        state: second.state,
        logger: second.logger,
        live: (channel) => second.files.exists(channel),
        boundMs: downloadBoundMs,
      });
      expect(await fetched((i, sink) => saved.download(i, sink), id)).toEqual([
        { ok: false, reason: 'unknown', rule: `no returned file ${id}` },
        Buffer.alloc(0),
        undefined,
      ]);
      // files-tab-redesign R4, Q8: the live space knows the id now, and the saved files do not answer for it.
      expect([second.files.knows(id), await saved.knows(id), second.files.knows('f'.repeat(32))]).toEqual([
        true,
        false,
        false,
      ]);
      // docs/plans/chat.md step 3: the live space names the id's channel, and the saved files name none for it.
      expect([second.files.channelOf(id), await saved.channelOf(id), second.files.channelOf('f'.repeat(32))]).toEqual([
        'main',
        undefined,
        undefined,
      ]);
      expect(failures(second)).toEqual([]);
      await second.supervisor.stopAll('test');
    });

    it("a saved file whose bytes are not its record's is refused, logged files.refused, with no byte past the last but one sent", async () => {
      const { root, first, files } = await returnedAndStopped();
      // The saved tar rewritten with b1.png's bytes changed at the same size: the store's own hash is not checked here.
      const pointer = present(await first.state.readChannelPointer('main'), 'the channel pointer');
      const tarPath = first.state.assetPath(first.state.channelDir('main'), pointer, 'files');
      const tar = await readFile(tarPath);
      const at = tar.indexOf(PICTURE);
      expect(at).toBeGreaterThan(0);
      tar[at] = 1;
      await writeFile(tarPath, tar);
      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      const saved = new SavedDownloads({
        state: second.state,
        logger: second.logger,
        live: () => false,
        boundMs: downloadBoundMs,
      });
      const id = present(files[0], 'b1.png').id;
      const changed = Buffer.from(PICTURE);
      changed[0] = 1;
      const rule = `the file changed since the reply: 5000 bytes, sha256 ${sha(changed)}`;
      expect(await fetched((i, sink) => saved.download(i, sink), id)).toEqual([
        { ok: false, reason: 'refused', rule },
        changed.subarray(0, 4_999),
        5_000,
      ]);
      expect(failures(second)).toEqual([
        {
          level: 'error',
          event: 'files.refused',
          fields: { channel: 'main', reason: 'download_refused', name: 'b1.png', error: new Error(rule) },
        },
      ]);
    });
  },
);

// docs/plans/archive/image-generation.md R40: a team whose team.json says `"evict": "oldest"` puts its channel's space under
// eviction once it is launched whole; a team that does not, never.
describe('a team that evicts its oldest files (image-generation R40)', { timeout: 30_000 }, () => {
  it('a whole launch of a team declaring evict asks the file spaces to evict on its channel, once; a team without it never asks', async () => {
    const root = await persistenceRoot({
      ...TEAMS,
      'teams/evicts/team.json': JSON.stringify({
        id: 'evicts',
        description: 'Keeps its files, the newest first.',
        persist: ['files'],
        evict: 'oldest',
        entry: 'kim',
        members: [{ name: 'kim', recipe: 'kim.json' }],
      }),
      'teams/evicts/kim.json': JSON.stringify({ ...KEEPER, id: 'kim', persist: ['workspace'] }),
    });
    const asked: string[][] = [];
    for (const team of ['kept', 'evicts']) {
      const h = await harness({ root, clock });
      const evict = vi.spyOn(h.files, 'evictOldest');
      await h.supervisor.launchTeam(team, h.main, h.teamSink);
      asked.push(evict.mock.calls.map(([channel]) => channel));
      expect(failures(h)).toEqual([]);
      await h.supervisor.stopAll('test');
    }
    expect(asked).toEqual([[], ['main']]);
  });
});

// image-generation R39, the short review of 2026-12-06 (R1-COVERAGE-001; lows 5, 6 and 10): every way the saved files'
// download refuses, each by its exact rule, against a real store whose generations are written here by hand — a tar
// built entry by entry, an index naming what a test chooses — so a refusal path is reached with no daemon in between.
describe("the saved files' download refuses what it cannot vouch for (image-generation R39)", () => {
  const BYTES = Buffer.alloc(5_000, 7);
  const ID = 'a'.repeat(32);
  const OTHER = 'b'.repeat(32);
  /** b1.png's returned record at the space's root: 5,000 bytes of 7s. */
  const B1 = { id: ID, name: 'b1.png', size: 5_000, sha256: sha(BYTES), conversation: 'c1' } as const;
  const END = Buffer.alloc(1_024);
  const POINTER = { kind: 'channel', team: 'kept', lastDelivery: null, memoryTainted: false } as const;

  /** A store in a home of its own, and its logger. */
  async function store() {
    const home = await mkdtemp(join(tmpdir(), 'asha-saved-'));
    const logger = new RecordingLogger();
    const state = new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger,
      clock,
      insideGitTree: () => Promise.resolve(false),
    });
    return { home, state, logger };
  }

  /** Promotes `channel`'s generation saved whole: `tar` as its files.tar, `records` its returned files. */
  async function savedWhole(
    state: StateStore,
    channel: string,
    tar: Buffer,
    records: readonly SavedReturnedFile[] = [B1],
  ): Promise<ChannelPointer> {
    const gen = await state.begin(state.channelDir(channel));
    await gen.writeBytes('files', tar, 1);
    await gen.writeFilesReturned(records);
    return gen.promote<ChannelPointer>(POINTER, channel);
  }

  /** Promotes `channel`'s generation saved in increments: `bytes` as cover.png in its delta, `entries` its index. */
  async function savedIncrements(
    state: StateStore,
    entries: (offset: number) => SavedIndexEntry[],
    records: readonly SavedReturnedFile[] = [B1],
  ): Promise<ChannelPointer> {
    const gen = await state.begin(state.channelDir('main'));
    const delta = await gen.openDelta();
    const offset = await delta.begin('b1.png', BYTES.length, 1);
    await delta.write(BYTES);
    await delta.end();
    await delta.finish();
    await gen.writeFilesIndex({ bounds: DEFAULT_CHANNEL_BOUNDS, entries: entries(offset) });
    await gen.writeFilesReturned(records);
    return gen.promote<ChannelPointer>(POINTER, 'main');
  }

  /** b1.png's index entry in generation 1 at `offset`, its size `size`. */
  const indexed = (offset: number, size = BYTES.length, path = 'b1.png'): SavedIndexEntry => ({
    path,
    kind: 'file',
    generation: 1,
    offset,
    size,
    mtimeMs: 1_000,
    sha256: sha(BYTES),
  });

  /** A download into memory, as the route's sink sees it: the outcome, every size begun, and the bytes. */
  async function fetchedFrom(
    saved: SavedDownloads,
    id: string,
    signal?: AbortSignal,
  ): Promise<readonly [unknown, number[], Buffer]> {
    const begun: number[] = [];
    const bytes: Buffer[] = [];
    const answer = await saved.download(
      id,
      {
        begin: (file) => {
          begun.push(file.size);
        },
        write: (chunk) => {
          bytes.push(chunk);
          return Promise.resolve();
        },
      },
      signal,
    );
    return [answer, begun, Buffer.concat(bytes)] as const;
  }

  const downloads = (s: { state: StateStore; logger: RecordingLogger }, live: (c: string) => boolean = () => false) =>
    new SavedDownloads({ state: s.state, logger: s.logger, live, boundMs: downloadBoundMs });

  /** The one files.refused a refusal logs, naming b1.png and the rule. */
  const refusedLog = (rule: string) => ({
    level: 'error',
    event: 'files.refused',
    fields: { channel: 'main', reason: 'download_refused', name: 'b1.png', error: new Error(rule) },
  });
  const refused = (rule: string) => ({ ok: false, reason: 'refused', rule });
  const unknown = (id: string) => ({ ok: false, reason: 'unknown', rule: `no returned file ${id}` });

  it('an id that is not 32 lowercase hex is unknown before any read, and so is every id of a home with no state', async () => {
    const s = await store();
    await savedWhole(s.state, 'main', Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]));
    const saved = downloads(s);
    for (const id of ['../files.tar', ID.toUpperCase(), `${ID}0`, ID.slice(1)])
      expect(await fetchedFrom(saved, id)).toEqual([unknown(id), [], Buffer.alloc(0)]);
    const empty = await store();
    expect(await fetchedFrom(downloads(empty), ID)).toEqual([unknown(ID), [], Buffer.alloc(0)]);
    expect([s.logger.entries.filter((e) => e.level !== 'info'), empty.logger.entries]).toEqual([[], []]);
  });

  it('a whole save: the file downloads byte for byte, begun at its size; a live channel, a channel with no saved files and an id none saved are passed over', async () => {
    const s = await store();
    const board = await s.state.begin(s.state.channelDir('board'));
    await board.writeJson('board', { session: 1, entries: [] }, 0);
    await board.promote<ChannelPointer>(POINTER, 'board');
    await savedWhole(s.state, 'live', Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]), [
      { ...B1, id: OTHER },
    ]);
    await savedWhole(
      s.state,
      'main',
      Buffer.concat([tarFile('channel/a.txt', Buffer.from('first\n'), 1), tarFile('channel/b1.png', BYTES, 1), END]),
    );
    const saved = downloads(s, (channel) => channel === 'live');
    expect(await fetchedFrom(saved, ID)).toEqual([{ ok: true }, [5_000], BYTES]);
    expect(await fetchedFrom(saved, OTHER)).toEqual([unknown(OTHER), [], Buffer.alloc(0)]);
    expect(s.logger.entries.filter((e) => e.level !== 'info')).toEqual([]);
  });

  it("a channel whose saved state does not read is logged files.saved_unreadable and passed over: another channel's file is still found", async () => {
    const s = await store();
    await savedWhole(s.state, 'main', Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]));
    const broken = join(s.state.channelDir('aaa'), 'current.json');
    await mkdir(s.state.channelDir('aaa'), { recursive: true });
    await writeFile(broken, '{"kind":');
    expect(await fetchedFrom(downloads(s), ID)).toEqual([{ ok: true }, [5_000], BYTES]);
    expect(s.logger.entries.filter((e) => e.level !== 'info')).toEqual([
      {
        level: 'error',
        event: 'files.saved_unreadable',
        fields: { channel: 'aaa', error: new StateStoreCorrupt(broken, 'not JSON (SyntaxError)') },
      },
    ]);
  });

  it("knows, with a channel whose saved state does not read: another channel's id is known, and an id found nowhere is a failure, never a false (review C4)", async () => {
    const s = await store();
    await savedWhole(s.state, 'main', Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]));
    const broken = join(s.state.channelDir('aaa'), 'current.json');
    await mkdir(s.state.channelDir('aaa'), { recursive: true });
    await writeFile(broken, '{"kind":');
    const saved = downloads(s);
    expect(await saved.knows(ID)).toBe(true);
    await expect(saved.knows(OTHER)).rejects.toEqual(
      new Error(`the saved files of aaa did not read, so whether they hold ${OTHER} is not known`),
    );
    const unreadable = {
      level: 'error',
      event: 'files.saved_unreadable',
      fields: { channel: 'aaa', error: new StateStoreCorrupt(broken, 'not JSON (SyntaxError)') },
    };
    expect(s.logger.entries.filter((e) => e.level !== 'info')).toEqual([unreadable, unreadable]);
  });

  it('knows, asked for many ids at once, scans the saved state once for them all; a deleted id is not known (review C5)', async () => {
    const s = await store();
    await savedWhole(s.state, 'main', Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]));
    const pointers = vi.spyOn(s.state, 'readChannelPointer');
    const saved = downloads(s);
    expect(await Promise.all([saved.knows(ID), saved.knows(OTHER), saved.knows(ID)])).toEqual([true, false, true]);
    expect(pointers.mock.calls).toEqual([['main']]);
    // A scan asked after the last ended is a new one: what was deleted since is seen.
    vi.spyOn(s.state, 'readFilesDeleted').mockResolvedValue([{ ids: [ID] } as never]);
    expect(await saved.knows(ID)).toBe(false);
    expect(pointers.mock.calls).toEqual([['main'], ['main']]);
    expect(s.logger.entries.filter((e) => e.level !== 'info')).toEqual([]);
  });

  it('a files-returned.json changed on disk is not the sha256 its pointer records: logged files.saved_unreadable, and its ids unknown (low 5)', async () => {
    const s = await store();
    const pointer = await savedWhole(s.state, 'main', Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]));
    const path = join(s.state.channelDir('main'), 'gen-1', 'files-returned.json');
    const forged = Buffer.from(`${JSON.stringify([{ ...B1, sha256: sha(Buffer.alloc(5_000, 8)) }])}\n`);
    await writeFile(path, forged);
    expect(await fetchedFrom(downloads(s), ID)).toEqual([unknown(ID), [], Buffer.alloc(0)]);
    expect(s.logger.entries.filter((e) => e.level !== 'info')).toEqual([
      {
        level: 'error',
        event: 'files.saved_unreadable',
        fields: {
          channel: 'main',
          error: new StateStoreCorrupt(
            path,
            `its sha256 ${sha(forged)} is not the ${String(pointer.filesReturned?.sha256)} its pointer records`,
          ),
        },
      },
    ]);
  });

  it('a whole save refuses, each by its rule and logged files.refused once: an entry of another size before begin, an entry that is not a regular file, an entry not in the tar, a tar cut inside the entry, a malformed tar, and a reader that ended', async () => {
    const cases: [string, Buffer, AbortSignal | undefined, string, number[]][] = [
      [
        'another size',
        Buffer.concat([tarFile('channel/b1.png', Buffer.from('four'), 1), END]),
        undefined,
        'the file changed since the reply: 4 bytes, not 5000',
        [],
      ],
      [
        'a link',
        Buffer.concat([tarSymlink('channel/b1.png', '/etc/passwd', 1), END]),
        undefined,
        'channel/b1.png is not a regular file in its saved files',
        [],
      ],
      [
        'absent',
        Buffer.concat([tarFile('channel/b2.png', BYTES, 1), END]),
        undefined,
        'b1.png is not in its saved files',
        [],
      ],
      [
        'cut',
        tarFile('channel/b1.png', BYTES, 1).subarray(0, 512 + 4_096),
        undefined,
        'its saved files.tar: channel/b1.png: the archive ends inside this entry',
        [5_000],
      ],
      [
        // Cut before its end marker with the entry not met: the tar is what is wrong, not the record (it read "not in
        // its saved files" until the short review of 2026-12-06).
        'cut before it',
        tarFile('channel/b2.png', BYTES, 1),
        undefined,
        "its saved files.tar: (the archive's end): the archive ends before its end marker",
        [],
      ],
      [
        'malformed',
        Buffer.concat([Buffer.alloc(512, 0x41), END]),
        undefined,
        `its saved files.tar: ${'A'.repeat(100)}: its header checksum does not match`,
        [],
      ],
      [
        'ended',
        Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]),
        AbortSignal.abort(new Error('the reader hung up')),
        'the reader ended the download',
        [],
      ],
    ];
    const outcomes = [];
    for (const [what, tar, signal, rule, begun] of cases) {
      const s = await store();
      await savedWhole(s.state, 'main', tar);
      const [answer, sizes, bytes] = await fetchedFrom(downloads(s), ID, signal);
      outcomes.push([what, answer, sizes, bytes.length, s.logger.entries.filter((e) => e.level !== 'info')]);
      expect(outcomes.at(-1)).toEqual([what, refused(rule), begun, what === 'cut' ? 4_095 : 0, [refusedLog(rule)]]);
    }
    expect(outcomes).toHaveLength(7);
  });

  it("in increments: the bytes the index names, begun at the size it gives; a zero-byte file sends none; a path not in the index, an index size not the record's, a missing delta and a reader that ended are refused by their rules", async () => {
    const ok = await store();
    await savedIncrements(ok.state, (offset) => [indexed(offset)]);
    expect(await fetchedFrom(downloads(ok), ID)).toEqual([{ ok: true }, [5_000], BYTES]);

    const zero = await store();
    const empty = { ...B1, size: 0, sha256: sha('') };
    await savedIncrements(zero.state, () => [{ ...indexed(0, 0), sha256: sha('') }], [empty]);
    expect(await fetchedFrom(downloads(zero), ID)).toEqual([{ ok: true }, [0], Buffer.alloc(0)]);
    expect([ok.logger.entries, zero.logger.entries].map((l) => l.filter((e) => e.level !== 'info'))).toEqual([[], []]);

    const absent = await store();
    await savedIncrements(absent.state, (offset) => [indexed(offset, BYTES.length, 'b2.png')]);
    const sized = await store();
    await savedIncrements(sized.state, (offset) => [indexed(offset, 7)]);
    const gone = await store();
    await savedIncrements(gone.state, (offset) => [indexed(offset)]);
    const delta = gone.state.deltaPath(gone.state.channelDir('main'), 1);
    await rm(delta);
    const goneToo = await store();
    await savedIncrements(goneToo.state, (offset) => [indexed(offset)]);
    const lost = goneToo.state.deltaPath(goneToo.state.channelDir('main'), 1);
    await rm(lost);
    const ended = await store();
    await savedIncrements(ended.state, (offset) => [indexed(offset)]);
    const missing = `ENOENT: no such file or directory, open '${delta}'`;
    for (const [s, signal, rule, begun] of [
      [absent, undefined, 'b1.png is not in its saved files', []],
      [sized, undefined, 'the file changed since the reply: 7 bytes, not 5000', []],
      [gone, undefined, `its saved files could not be read: ${missing}`, [5_000]],
      // The read's own failure is said, though its reader has gone too.
      [
        goneToo,
        AbortSignal.abort(new Error('the reader hung up')),
        `its saved files could not be read: ENOENT: no such file or directory, open '${lost}'`,
        [5_000],
      ],
      [ended, AbortSignal.abort(new Error('the reader hung up')), 'the reader ended the download', [5_000]],
    ] as const)
      expect([await fetchedFrom(downloads(s), ID, signal), s.logger.entries.filter((e) => e.level !== 'info')]).toEqual(
        [[refused(rule), begun, Buffer.alloc(0)], [refusedLog(rule)]],
      );
  });

  it.each(['whole', 'increments'])(
    'saved %s: a reader that hangs up once it was given bytes is logged files.download_ended at info, what it was sent and the size, and no refusal',
    async (saved) => {
      const s = await store();
      if (saved === 'whole')
        await savedWhole(s.state, 'main', Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]));
      else await savedIncrements(s.state, (offset) => [indexed(offset)]);
      const before = s.logger.entries.length;
      const reader = new AbortController();
      const sent: number[] = [];
      const answer = await downloads(s).download(
        ID,
        {
          begin: () => undefined,
          write: (chunk) => {
            sent.push(chunk.length);
            reader.abort(new Error('the reader hung up'));
            return new Promise<void>(() => undefined);
          },
        },
        reader.signal,
      );
      expect(answer).toEqual(refused('the reader ended the download'));
      expect(sent).toHaveLength(1);
      expect(s.logger.entries.slice(before)).toEqual([
        {
          level: 'info',
          event: 'files.download_ended',
          fields: { channel: 'main', name: 'b1.png', sent: sent[0], size: 5_000 },
        },
      ]);
    },
  );

  it("a reader that stalls without closing is ended at the download's bound, the bound its size gives: refused and logged, the bound asked of the record's size (low 6)", async () => {
    const s = await store();
    await savedWhole(s.state, 'main', Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]));
    const asked: number[] = [];
    const saved = new SavedDownloads({
      state: s.state,
      logger: s.logger,
      live: () => false,
      boundMs: (bytes) => {
        asked.push(bytes);
        return 50;
      },
    });
    const begun: number[] = [];
    const answer = await saved.download(ID, {
      begin: (file) => {
        begun.push(file.size);
      },
      // A reader that never reads again and never closes: its write never settles.
      write: () => new Promise<void>(() => undefined),
    });
    const rule = 'the download passed its bound of 50 ms';
    expect([answer, asked, begun, s.logger.entries.filter((e) => e.level !== 'info')]).toEqual([
      refused(rule),
      [5_000],
      [5_000],
      [refusedLog(rule)],
    ]);
  });

  describe('a returned file deleted from the saved state (docs/plans/archive/files-delete-rename.md R17; A10)', () => {
    const TAR = Buffer.concat([tarFile('channel/b1.png', BYTES, 1), END]);
    const deletedFile = (s: { state: StateStore }) => join(s.state.channelDir('main'), 'files-deleted.json');
    const ENTRY = { ids: [ID], path: 'b1.png', size: 5_000, sha256: sha(BYTES), at: NOW };

    it('writes exactly its entry, answers saved, logs files.deleted; its id is unknown from then, and a second delete too', async () => {
      const s = await store();
      await savedWhole(s.state, 'main', TAR);
      const saved = downloads(s);
      expect(await saved.delete(ID)).toEqual({
        ok: true,
        channel: 'main',
        ids: [ID],
        path: 'b1.png',
        size: 5_000,
        sha256: sha(BYTES),
        bytes: 'saved',
      });
      expect(JSON.parse(await readFile(deletedFile(s), 'utf8'))).toEqual([ENTRY]);
      expect(s.logger.entries.filter((e) => e.event === 'files.deleted')).toEqual([
        {
          level: 'info',
          event: 'files.deleted',
          fields: { channel: 'main', name: 'b1.png', ids: [ID], bytes: 'saved' },
        },
      ]);
      expect(await fetchedFrom(saved, ID)).toEqual([unknown(ID), [], Buffer.alloc(0)]);
      expect(await saved.delete(ID)).toEqual(unknown(ID));
      expect(await saved.delete('../x')).toEqual(unknown('../x'));
      // A channel with a space in this run is the space's to delete from.
      const other = await store();
      await savedWhole(other.state, 'main', TAR);
      expect(await downloads(other, () => true).delete(ID)).toEqual(unknown(ID));
    });

    it("names every saved id of the same file, and only those of the deleted record's sha256", async () => {
      const s = await store();
      const again = { ...B1, id: OTHER };
      const rewritten = { ...B1, id: 'c'.repeat(32), size: 4, sha256: sha('new!') };
      await savedWhole(s.state, 'main', TAR, [B1, again, rewritten]);
      const deleted = await downloads(s).delete(ID);
      expect(deleted).toEqual({
        ok: true,
        channel: 'main',
        ids: [ID, OTHER],
        path: 'b1.png',
        size: 5_000,
        sha256: sha(BYTES),
        bytes: 'saved',
      });
    });

    it("savedFiles leaves the deleted ids out of the fill's returned files and names the path to remove while every saved record of it is the deleted sha256", async () => {
      const s = await store();
      const kept = { ...B1, id: OTHER, name: 'b2.png' };
      const pointer = await savedWhole(s.state, 'main', TAR, [B1, kept]);
      await downloads(s).delete(ID);
      const fill = await savedFiles(s.state, pointer, 'main');
      expect([fill?.returned, fill?.deleted]).toEqual([[kept], [{ path: 'b1.png', size: 5_000 }]]);
      expect(JSON.parse(await readFile(deletedFile(s), 'utf8'))).toEqual([ENTRY]);
    });

    it("savedFiles leaves a deleted attachment's file-table record out of the fill, and keeps every other (the short review UT-M3)", async () => {
      const s = await store();
      const folder = `upload-${'a'.repeat(16)}`;
      const attached = { ...B1, folder };
      const row = (path: string) => ({ path, size: 5_000, sha256: sha(BYTES), user: 'alice', time: NOW });
      const gen = await s.state.begin(s.state.channelDir('main'));
      await gen.writeBytes('files', Buffer.concat([tarFile(`channel/${folder}/b1.png`, BYTES, 1), END]), 1);
      await gen.writeFilesTable([row(`/channel/${folder}/b1.png`), row(`/channel/${folder}/b2.png`)]);
      await gen.writeFilesReturned([attached]);
      const pointer = await gen.promote<ChannelPointer>(POINTER, 'main');
      await downloads(s).delete(ID);
      const fill = await savedFiles(s.state, pointer, 'main');
      expect([fill?.returned, fill?.deleted, fill?.table]).toEqual([
        [],
        [{ path: `${folder}/b1.png`, size: 5_000 }],
        [row(`/channel/${folder}/b2.png`)],
      ]);
    });

    it('names no path to remove when a record of the same file with another sha256 is saved: the file was written again', async () => {
      const s = await store();
      const rewritten = { ...B1, id: OTHER, size: 4, sha256: sha('new!') };
      const pointer = await savedWhole(s.state, 'main', TAR, [B1]);
      await downloads(s).delete(ID);
      const later = await savedWhole(s.state, 'main', TAR, [B1, rewritten]);
      expect(pointer.generation).toBe(1);
      const fill = await savedFiles(s.state, later, 'main');
      expect([fill?.returned, fill?.deleted]).toEqual([[rewritten], undefined]);
    });

    it('names the path for each entry when both records of a file written again are deleted: a record another entry deletes is not judged (the short review CR-M1)', async () => {
      const s = await store();
      const rewritten = { ...B1, id: OTHER, size: 4, sha256: sha('new!') };
      const pointer = await savedWhole(s.state, 'main', TAR, [B1, rewritten]);
      await downloads(s).delete(ID);
      await downloads(s).delete(OTHER);
      const fill = await savedFiles(s.state, pointer, 'main');
      // Whichever of the two the saved bytes are, the fill's size check finds its entry and removes the file.
      expect([fill?.returned, fill?.deleted]).toEqual([
        [],
        [
          { path: 'b1.png', size: 5_000 },
          { path: 'b1.png', size: 4 },
        ],
      ]);
    });

    it('a generation whose returned files hold none of its ids empties the entry and names nothing, a new b1.png of another id kept', async () => {
      const s = await store();
      await savedWhole(s.state, 'main', TAR);
      await downloads(s).delete(ID);
      const fresh = { ...B1, id: OTHER };
      const later = await savedWhole(s.state, 'main', TAR, [fresh]);
      const fill = await savedFiles(s.state, later, 'main');
      expect([fill?.returned, fill?.deleted]).toEqual([[fresh], undefined]);
      expect(await readdir(s.state.channelDir('main'))).not.toContain('files-deleted.json');
      expect(await fetchedFrom(downloads(s), OTHER)).toEqual([{ ok: true }, [5_000], BYTES]);
    });

    it('a live delete is written whether or not the promoted generation holds its ids: the checkpoint in flight may (the short review CR-M2)', async () => {
      const s = await store();
      const live = { channel: 'main', ids: [ID], path: 'b1.png', size: 5_000, sha256: sha(BYTES) };
      // No generation promoted yet: the channel's first checkpoint is in flight.
      expect(await downloads(s).recordLive(live, true)).toBe(true);
      expect(JSON.parse(await readFile(deletedFile(s), 'utf8'))).toEqual([ENTRY]);
    });

    it('a file returned after a checkpoint took its snapshot and deleted before that checkpoint is promoted is removed at the next fill (the short review CR-M2)', async () => {
      const s = await store();
      // The promoted generation holds no returned file; the checkpoint in flight has b1.png, returned since.
      await savedWhole(s.state, 'main', TAR, []);
      const live = { channel: 'main', ids: [ID], path: 'b1.png', size: 5_000, sha256: sha(BYTES) };
      expect(await downloads(s).recordLive(live, true)).toBe(true);
      // That checkpoint is promoted with the id and the bytes; the daemon is killed before the next one.
      const promoted = await savedWhole(s.state, 'main', TAR, [B1]);
      const fill = await savedFiles(s.state, promoted, 'main');
      expect([fill?.returned, fill?.deleted]).toEqual([[], [{ path: 'b1.png', size: 5_000 }]]);
      expect(await fetchedFrom(downloads(s), ID)).toEqual([unknown(ID), [], Buffer.alloc(0)]);
    });
    it('a live delete on a channel with a space and no persisted channel is written when its promoted generation saved files, and the next fill does not restore the file (the delta review D-M1)', async () => {
      const s = await store();
      const pointer = await savedWhole(s.state, 'main', TAR);
      const live = { channel: 'main', ids: [ID], path: 'b1.png', size: 5_000, sha256: sha(BYTES) };
      // The space is there (a stop's tail, a failed stop, a launch failed after its fill); no persisted channel runs.
      expect(await downloads(s, () => true).recordLive(live, false)).toBe(true);
      expect(JSON.parse(await readFile(deletedFile(s), 'utf8'))).toEqual([ENTRY]);
      const fill = await savedFiles(s.state, pointer, 'main');
      expect([fill?.returned, fill?.deleted]).toEqual([[], [{ path: 'b1.png', size: 5_000 }]]);
      expect(await fetchedFrom(downloads(s), ID)).toEqual([unknown(ID), [], Buffer.alloc(0)]);
    });

    it('a live delete on a channel that never saved files and persists none writes nothing (the delta review D-M1)', async () => {
      const live = { channel: 'main', ids: [ID], path: 'b1.png', size: 5_000, sha256: sha(BYTES) };
      // No state at all; then a promoted generation that saved no files.
      const none = await store();
      expect(await downloads(none, () => true).recordLive(live, false)).toBe(false);
      expect(await none.state.exists()).toBe(false);
      const s = await store();
      const gen = await s.state.begin(s.state.channelDir('main'));
      await gen.writeBytes('board', Buffer.from('{}'), 0);
      await gen.promote<ChannelPointer>(POINTER, 'main');
      expect(await downloads(s, () => true).recordLive(live, false)).toBe(false);
      expect(await readdir(s.state.channelDir('main'))).not.toContain('files-deleted.json');
    });
  });

  it("StateStore.savedChannels: only a directory under channels/ whose name is a channel's, in code-unit order; none with no channels/ at all", async () => {
    const s = await store();
    expect(await s.state.savedChannels()).toEqual([]);
    const channels = join(s.state.dir, 'channels');
    for (const dir of ['main', 'b-2', 'Bad', '9lives', 'a'.repeat(33)])
      await mkdir(join(channels, dir), { recursive: true });
    await writeFile(join(channels, 'notdir'), 'x');
    expect(await s.state.savedChannels()).toEqual(['b-2', 'main']);
  });
});

describe(
  'a channel under an allowance saves its files in increments (docs/plans/archive/film-crew.md R34)',
  { timeout: 30_000 },
  () => {
    const HOLDER = `${VOLUME}-files`;
    /** `crew` declares an allowance and persists its files; its one member persists nothing. */
    const CREW = {
      'teams/crew/team.json': JSON.stringify({
        id: 'crew',
        description: 'Makes films.',
        persist: ['files'],
        entry: 'lead',
        allowance: FILM_ALLOWANCE,
        members: [{ name: 'lead', recipe: 'lead.json' }],
      }),
      'teams/crew/lead.json': JSON.stringify({
        ...FIXTURE_RECIPE,
        id: 'lead',
        messageTimeoutMs: 120_000,
        tools: ['reply_with_files'],
        // It hands its next unit to itself (film-crew R3a): a hand-off, which a checkpoint follows.
        selfDelivery: true,
      }),
    };
    /** A listing's time for an entry: a whole second and a fraction of a millisecond, as `stats.mtimeMs` gives one. */
    const T0 = 1_794_900_000_123.5;
    const fileAt = (content: string | Buffer, mtimeMs = T0): FakeEntry => ({
      type: 'file',
      content: typeof content === 'string' ? Buffer.from(content) : content,
      owner: '1000:1000',
      mode: 0o644,
      mtimeMs,
    });
    const space = (h: Harness, volume = VOLUME) => present(h.runtime.volumes.get(volume), `volume ${volume}`).entries;

    async function crew(options: Parameters<typeof harness>[0] = {}): Promise<Harness> {
      const h = await harness({ root: await persistenceRoot(CREW), clock, ...options });
      await h.supervisor.launchTeam('crew', h.main, h.teamSink);
      return h;
    }

    const generation = async (h: Harness): Promise<number> =>
      (await h.state.readChannelPointer('main'))?.generation ?? 0;

    /** A message delivered to the lead and acknowledged — the channel's checkpoint follows — and that checkpoint over. */
    async function checkpoint(h: Harness, done: 'promoted' | 'failed' = 'promoted'): Promise<void> {
      const before = await generation(h);
      const failedBefore = h.logger.entries.filter((e) => e.event === 'state.save_failed').length;
      const lead = h.container(0);
      const held = h.inbox.get(lead)?.length ?? 0;
      h.input('next', 'ivy');
      await until(() => {
        expect(h.inbox.get(lead)?.length ?? 0).toBe(held + 1);
      });
      h.ack(lead, present(present(h.inbox.get(lead), 'the inbox').at(-1), 'the delivery'));
      await until(async () => {
        if (done === 'promoted') expect(await generation(h)).toBe(before + 1);
        else expect(h.logger.entries.filter((e) => e.event === 'state.save_failed')).toHaveLength(failedBefore + 1);
      });
    }

    /** The copies a checkpoint made out of the space since `from`: each file's path, in order. */
    const copied = (h: Harness, from = 0): string[] =>
      h.runtime.calls.slice(from).flatMap((call) => {
        // Of whichever run's holder: a second daemon's space has another name, and its copies count as the first's do.
        const copy = /^copyOut \S+-files \/channel(?:\/(.*))?$/.exec(call);
        return copy === null ? [] : [copy[1] ?? ''];
      });

    /** The promoted generation's index, pointer and the names of the generations on disk. */
    async function savedState(h: Harness) {
      const pointer = present(await h.state.readChannelPointer('main'), 'the channel pointer');
      const dir = h.state.channelDir('main');
      const index = present(await h.state.readFilesIndex(dir, pointer), 'the files index');
      const generations = (await readdir(dir)).filter((name) => name.startsWith('gen-')).sort(byCodeUnit);
      return { pointer, dir, index, generations };
    }

    /** A saved file's bytes, read from its generation's delta where the index says they are. */
    async function savedBytes(h: Harness, path: string): Promise<Buffer> {
      const { dir, index } = await savedState(h);
      const entry = present(
        index.entries.find((e) => e.path === path),
        `the index entry of ${path}`,
      );
      if (entry.kind !== 'file') throw new Error(`${path} is no file`);
      const delta = await readFile(h.state.deltaPath(dir, entry.generation));
      return delta.subarray(entry.offset, entry.offset + entry.size);
    }

    /** The entries of a generation's delta, as a tar reader finds them: each name and size, in order. */
    async function deltaEntries(h: Harness, gen: number): Promise<[string, number][]> {
      const found: [string, number][] = [];
      const parser = new TarParser({
        entry: (header) => {
          found.push([header.name, header.size]);
          return Promise.resolve(undefined);
        },
        data: () => Promise.resolve(),
        entryEnd: () => Promise.resolve(undefined),
        end: () => Promise.resolve(),
      });
      const bytes = await readFile(h.state.deltaPath(h.state.channelDir('main'), gen));
      expect(await parser.push(bytes)).toBeUndefined();
      expect(parser.finish()).toBeUndefined();
      return found;
    }

    const stateEvents = (h: Harness, ...events: string[]) =>
      h.logger.entries
        .filter((e) => events.includes(e.event))
        .map((e) => ({ level: e.level, event: e.event, fields: e.fields }));

    it('a delete asks the running channel for a checkpoint, which saves at once with no message; a channel with none is asked nothing (files-delete-rename R18)', async () => {
      const h = await crew();
      space(h).set('ledger.json', fileAt('{"state":"making"}'));
      await checkpoint(h);
      const before = await generation(h);
      space(h).set('notes.md', fileAt('# Notes'));
      // A live delete is recorded in the saved state only on a channel that persists its files (CR-M2).
      expect([h.supervisor.persistsFiles('nowhere'), h.supervisor.persistsFiles('main')]).toEqual([false, true]);
      expect(h.supervisor.checkpointChannel('nowhere')).toBe(false);
      expect(h.supervisor.checkpointChannel('main')).toBe(true);
      await until(async () => {
        expect(await generation(h)).toBe(before + 1);
      });
      expect(await savedBytes(h, 'notes.md')).toEqual(Buffer.from('# Notes'));
    });

    it('the first checkpoint copies every file, smallest first, each by its own copy and never the whole space; a second after one new file copies only that file, and both generations stay while the index refers to them', async () => {
      const h = await crew();
      const entries = space(h);
      entries.set('ledger.json', fileAt('{"state":"making"}'));
      entries.set('sheets', { type: 'dir', owner: '1000:1000', mtimeMs: T0 });
      entries.set('sheets/c1.png', fileAt(Buffer.alloc(3_000, 7)));
      entries.set('bible-v1.md', fileAt('# Bible'));
      const from = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, from)).toEqual(['bible-v1.md', 'ledger.json', 'sheets/c1.png']);
      const first = await savedState(h);
      expect(first.index).toEqual({
        bounds: { bytes: 256_000_000, entries: 1_000, returned: 1_000, fileBytes: 25_000_000, returnMs: 20_000 },
        entries: [
          {
            path: 'bible-v1.md',
            kind: 'file',
            generation: 1,
            offset: 512,
            size: 7,
            mtimeMs: T0,
            sha256: sha('# Bible'),
          },
          {
            path: 'ledger.json',
            kind: 'file',
            generation: 1,
            offset: 1_536,
            size: 18,
            mtimeMs: T0,
            sha256: sha('{"state":"making"}'),
          },
          { path: 'sheets', kind: 'dir', mtimeMs: T0 },
          {
            path: 'sheets/c1.png',
            kind: 'file',
            generation: 1,
            offset: 2_560,
            size: 3_000,
            mtimeMs: T0,
            sha256: sha(Buffer.alloc(3_000, 7)),
          },
        ],
      });
      expect(first.pointer.filesIncrements).toEqual({ generations: [1], bytes: 3_025, entries: 1_000 });
      expect(await deltaEntries(h, 1)).toEqual([
        ['channel/bible-v1.md', 7],
        ['channel/ledger.json', 18],
        ['channel/sheets/c1.png', 3_000],
      ]);
      expect(await savedBytes(h, 'ledger.json')).toEqual(Buffer.from('{"state":"making"}'));
      // One new file: the second checkpoint copies it alone, into its own generation.
      entries.set('scene-s1-v1.json', fileAt('{"scene":1}', T0 + 5_000));
      const second = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, second)).toEqual(['scene-s1-v1.json']);
      const after = await savedState(h);
      expect(after.pointer.filesIncrements).toEqual({ generations: [1, 2], bytes: 3_036, entries: 1_000 });
      expect(after.generations).toEqual(['gen-1', 'gen-2']);
      expect(await deltaEntries(h, 2)).toEqual([['channel/scene-s1-v1.json', 11]]);
      expect(after.index.entries.map((e) => [e.path, e.kind === 'file' ? e.generation : null])).toEqual([
        ['bible-v1.md', 1],
        ['ledger.json', 1],
        ['scene-s1-v1.json', 2],
        ['sheets', null],
        ['sheets/c1.png', 1],
      ]);
      // Never a copy of all of /channel, and nothing above info.
      expect(h.runtime.calls.filter((call) => call === `copyOut ${HOLDER} /channel`)).toHaveLength(1);
      expect(failures(h)).toEqual([]);
      await h.supervisor.stopAll('test');
    });

    it('a file whose size and mtimeMs match the index is not copied again; one rewritten with a new mtimeMs at the same size, and one with a new size, are; a generation no index refers to is removed', async () => {
      const h = await crew();
      const entries = space(h);
      entries.set('same.txt', fileAt('unchanged'));
      entries.set('touched.txt', fileAt('same size'));
      entries.set('grown.txt', fileAt('v1'));
      await checkpoint(h);
      // A thousandth of a millisecond later, at the same size: changed, at the listing's full precision.
      entries.set('touched.txt', fileAt('SAME SIZE', T0 + 0.001));
      entries.set('grown.txt', fileAt('version 2', T0));
      const from = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, from)).toEqual(['grown.txt', 'touched.txt']);
      const state = await savedState(h);
      expect(
        state.index.entries.map((e) => (e.kind === 'file' ? [e.path, e.generation, e.mtimeMs, e.sha256] : e)),
      ).toEqual([
        ['grown.txt', 2, T0, sha('version 2')],
        ['same.txt', 1, T0, sha('unchanged')],
        ['touched.txt', 2, T0 + 0.001, sha('SAME SIZE')],
      ]);
      expect(state.generations).toEqual(['gen-1', 'gen-2']);
      // The last file of generation 1 rewritten: no index refers to it, and it is removed.
      entries.set('same.txt', fileAt('changed!!', T0 + 1));
      entries.delete('touched.txt');
      await checkpoint(h);
      const last = await savedState(h);
      expect(last.pointer.filesIncrements).toEqual({ generations: [2, 3], bytes: 18, entries: 1_000 });
      // Removed once the new pointer is in place: after the promotion, so waited for.
      await until(async () => {
        expect((await savedState(h)).generations).toEqual(['gen-2', 'gen-3']);
      });
      expect(last.index.entries.map((e) => e.path)).toEqual(['grown.txt', 'same.txt']);
      await h.supervisor.stopAll('test');
    });

    it('a checkpoint cut at its bound after 3 of 5 files promotes those 3, logs state.save_partial, and the next copies the other 2', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const h = await crew();
      const entries = space(h);
      for (const [i, name] of ['a', 'b', 'c', 'd', 'e'].entries())
        entries.set(`${name}.bin`, fileAt('x'.repeat(i + 1)));
      // The fourth copy is still running when the checkpoint's 60 s pass: a docker cp its bound then kills.
      let release!: () => void;
      let holding!: () => void;
      const held = new Promise<void>((resolve) => (holding = resolve));
      h.runtime.onCopy = (_name, path) => {
        if (path !== '/channel/d.bin') return Promise.resolve(undefined);
        holding();
        return new Promise((resolve) => {
          release = () => {
            resolve(undefined);
          };
        });
      };
      const from = h.runtime.calls.length;
      const lead = h.container(0);
      h.input('next', 'ivy');
      await until(() => {
        expect(h.inbox.get(lead)).toHaveLength(1);
      });
      h.ack(lead, present(h.inbox.get(lead)?.[0], 'the delivery'));
      await held;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(await generation(h)).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      release();
      await until(async () => {
        expect(await generation(h)).toBe(1);
      });
      expect(copied(h, from)).toEqual(['a.bin', 'b.bin', 'c.bin', 'd.bin']);
      expect((await savedState(h)).index.entries.map((e) => e.path)).toEqual(['a.bin', 'b.bin', 'c.bin']);
      expect(stateEvents(h, 'state.save_partial', 'state.save_failed', 'state.copy_failed')).toEqual([
        { level: 'warn', event: 'state.save_partial', fields: { channel: 'main', copied: 3, left: 2, bytes: 6 } },
      ]);
      // The next copies the two it left, and nothing else.
      h.runtime.onCopy = () => Promise.resolve(undefined);
      const next = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, next)).toEqual(['d.bin', 'e.bin']);
      expect((await savedState(h)).index.entries.map((e) => (e.kind === 'file' ? [e.path, e.generation] : e))).toEqual([
        ['a.bin', 1],
        ['b.bin', 1],
        ['c.bin', 1],
        ['d.bin', 2],
        ['e.bin', 2],
      ]);
      await h.supervisor.stopAll('test');
    });

    it('a checkpoint that reaches its bound having copied no file is a failed save: timeout, the previous generation kept, said once on the channel', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const h = await crew();
      space(h).set('a.bin', fileAt('x'));
      await checkpoint(h);
      space(h).set('b.bin', fileAt('yy', T0 + 9));
      let release!: () => void;
      let holding!: () => void;
      const held = new Promise<void>((resolve) => (holding = resolve));
      h.runtime.onCopy = (_name, path) => {
        if (path !== '/channel/b.bin') return Promise.resolve(undefined);
        holding();
        return new Promise((resolve) => {
          release = () => {
            resolve(undefined);
          };
        });
      };
      const lead = h.container(0);
      h.input('next', 'ivy');
      await until(() => {
        expect(h.inbox.get(lead)).toHaveLength(2);
      });
      h.ack(lead, present(h.inbox.get(lead)?.[1], 'the delivery'));
      await held;
      await vi.advanceTimersByTimeAsync(60_000);
      release();
      await until(() => {
        expect(stateEvents(h, 'state.save_failed')).toHaveLength(1);
      });
      expect(stateEvents(h, 'state.save_failed')).toEqual([
        {
          level: 'error',
          event: 'state.save_failed',
          fields: {
            identity: 'main',
            asset: 'files',
            reason: 'timeout',
            error: new Error('the checkpoint reached its bound before it had copied one file'),
          },
        },
      ]);
      const state = await savedState(h);
      expect([state.pointer.generation, state.generations, state.index.entries.map((e) => e.path)]).toEqual([
        1,
        ['gen-1'],
        ['a.bin'],
      ]);
      expect(stateEvents(h, 'state.save_partial')).toEqual([]);
      // The copy answers again: the stop's final checkpoint saves the file the failed one left.
      h.runtime.onCopy = () => Promise.resolve(undefined);
      await h.supervisor.stopAll('test');
      expect((await savedState(h)).index.entries.map((e) => e.path)).toEqual(['a.bin', 'b.bin']);
    });

    it('a return, and a measurement of the space, made during a checkpoint’s copy are answered: no copy holds the space’s lock', async () => {
      const h = await crew();
      const entries = space(h);
      entries.set('out.txt', fileAt('result\n'));
      entries.set('big.bin', fileAt(Buffer.alloc(50_000, 3)));
      let release!: () => void;
      let holding!: () => void;
      const held = new Promise<void>((resolve) => (holding = resolve));
      let first = true;
      h.runtime.onCopy = (_name, path) => {
        // The checkpoint's copy of big.bin, held; the return's own copy of out.txt runs.
        if (path !== '/channel/big.bin' || !first) return Promise.resolve(undefined);
        first = false;
        holding();
        return new Promise((resolve) => {
          release = () => {
            resolve(undefined);
          };
        });
      };
      const lead = h.container(0);
      h.input('next', 'ivy');
      await until(() => {
        expect(h.inbox.get(lead)).toHaveLength(1);
      });
      h.ack(lead, present(h.inbox.get(lead)?.[0], 'the delivery'));
      await held;
      const returned = await h.files.returnFiles({
        channel: 'main',
        conversation: 'c1',
        user: 'ivy',
        handle: 'lead-1',
        paths: ['/channel/out.txt'],
      });
      if (!returned.ok) throw new Error(returned.rule);
      expect(returned).toEqual({
        ok: true,
        files: [
          { id: present(returned.files[0], 'the returned file').id, name: 'out.txt', size: 7, sha256: sha('result\n') },
        ],
      });
      expect(await h.files.usage('main')).toEqual({
        bytes: 50_007,
        entries: 2,
        free: 100_000_000_000,
        volumeBytes: 200_000_000_000,
      });
      expect(await generation(h)).toBe(0);
      release();
      await until(async () => {
        expect(await generation(h)).toBe(1);
      });
      expect(failures(h)).toEqual([]);
      await h.supervisor.stopAll('test');
    });

    it("a stop's final checkpoint copies its small changed files and leaves a 2,000,000-byte one, naming it in files-left.json; the next run launches from that generation with the small files as stopped and without the one left, and its first checkpoint copies nothing", async () => {
      const root = await persistenceRoot(CREW);
      const h = await crew({ root });
      const entries = space(h);
      entries.set('production.json', fileAt('{"state":"making"}'));
      await checkpoint(h);
      const big = Buffer.alloc(2_000_000, 9);
      entries.set('production.json', fileAt('{"state":"stopped"}', T0 + 2_000));
      entries.set('shot.mp4', fileAt(big, T0 + 2_000));
      const from = h.runtime.calls.length;
      await h.supervisor.stopAll('test');
      expect(copied(h, from)).toEqual(['production.json']);
      const state = await savedState(h);
      expect(state.index.entries.map((e) => (e.kind === 'file' ? [e.path, e.generation, e.sha256] : e))).toEqual([
        ['production.json', 2, sha('{"state":"stopped"}')],
      ]);
      expect(JSON.parse(await readFile(join(state.dir, 'gen-2', 'files-left.json'), 'utf8'))).toEqual(['shot.mp4']);
      expect(state.pointer.filesLeft).toEqual({
        bytes: 13,
        files: 1,
        sha256: sha('["shot.mp4"]\n'),
      });
      expect(stateEvents(h, 'state.save_partial', 'state.save_failed')).toEqual([
        { level: 'warn', event: 'state.save_partial', fields: { channel: 'main', copied: 1, left: 1, bytes: 19 } },
      ]);

      // The next run: the launch verifies the generation, files-left.json among its files, and restores what was
      // saved — the ledger as it was at the stop, and no shot.mp4, whose unit a production finds interrupted (R29).
      const next = await harness({ root, home: h.home, runId: '4567cdef', clock });
      await next.supervisor.launchTeam('crew', next.main, next.teamSink);
      const restored = space(next, 'asha-abcd1234-4567cdef-main');
      expect([...restored].map(([name, e]) => [name, e.type === 'file' ? e.content.toString() : e.type])).toEqual([
        ['production.json', '{"state":"stopped"}'],
      ]);
      // Re-indexed as restored: generation 3, with no copies; the list of what was left goes with generation 2.
      const after = await savedState(next);
      expect([after.pointer.generation, after.pointer.filesIncrements?.generations, after.pointer.filesLeft]).toEqual([
        3,
        [2],
        undefined,
      ]);
      const from2 = next.runtime.calls.length;
      await checkpoint(next);
      expect(copied(next, from2)).toEqual([]);
      expect(failures(next)).toEqual([]);
      await next.supervisor.stopAll('test');
    });

    // The short code review of 80e54c15, R1-DESIGN-002: a stop during a checkpoint's copies aborted it at the stop's
    // 5 s, discarding what it had copied, and ran no final checkpoint.
    it('a stop that lands while a checkpoint is copying ends its copies at once: what it had copied is promoted, and the final checkpoint then copies the small file left', async () => {
      const h = await crew();
      const entries = space(h);
      for (const [i, name] of ['a.bin', 'b.bin', 'c.bin', 'd.bin', 'e.bin'].entries())
        entries.set(name, fileAt(Buffer.alloc(100 + i, i + 1)));
      let release!: () => void;
      let holding!: () => void;
      const held = new Promise<void>((resolve) => (holding = resolve));
      h.runtime.onCopy = (_name, path) => {
        if (path !== '/channel/d.bin') return Promise.resolve(undefined);
        h.runtime.onCopy = () => Promise.resolve(undefined);
        holding();
        return new Promise((resolve) => {
          release = () => {
            resolve(undefined);
          };
        });
      };
      const final = vi.spyOn(PersistedChannel.prototype, 'final');
      const from = h.runtime.calls.length;
      const lead = h.container(0);
      h.input('next', 'ivy');
      await until(() => {
        expect(h.inbox.get(lead)).toHaveLength(1);
      });
      h.ack(lead, present(h.inbox.get(lead)?.[0], 'the delivery'));
      // Three copied, the fourth's copy in flight: the stop begins.
      await held;
      const stopping = h.supervisor.stopAll('test');
      await until(() => {
        expect(final.mock.calls).toHaveLength(1);
      });
      release();
      await stopping;
      // The checkpoint's three, and the copy in flight, which the stop ended; then, in the final checkpoint's own
      // generation, the two it left — each small enough for a stop.
      expect(copied(h, from)).toEqual(['a.bin', 'b.bin', 'c.bin', 'd.bin', 'd.bin', 'e.bin']);
      const state = await savedState(h);
      expect(state.index.entries.map((e) => (e.kind === 'file' ? [e.path, e.generation] : e))).toEqual([
        ['a.bin', 1],
        ['b.bin', 1],
        ['c.bin', 1],
        ['d.bin', 2],
        ['e.bin', 2],
      ]);
      // Promoted in part, said once, and never a failed save: nothing else above info.
      expect(failures(h)).toEqual([
        { level: 'warn', event: 'state.save_partial', fields: { channel: 'main', copied: 3, left: 2, bytes: 303 } },
      ]);
    });

    // The unit-test review's R1-SEM-007 (b): the re-index after a restore, failing.
    it('a re-index whose listing fails after a restore is a failed save, said once, and the files are restored all the same: the team launches on the generation it restored from', async () => {
      const root = await persistenceRoot(CREW);
      const first = await crew({ root });
      space(first).set('ledger.json', fileAt('{"state":"making"}'));
      await checkpoint(first);
      await first.supervisor.stopAll('test');
      const saved = (await savedState(first)).pointer.generation;

      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      // The space is made new and filled as it is made: the first listing of it is the re-index's.
      let listings = 0;
      second.runtime.onListSpace = () => {
        listings += 1;
        return Promise.resolve({
          kind: 'exited' as const,
          code: 1,
          stdout: '',
          overflow: false,
          stderr: 'ls: /channel: I/O error',
        });
      };
      await second.supervisor.launchTeam('crew', second.main, second.teamSink);
      const restored = space(second, 'asha-abcd1234-4567cdef-main');
      expect([...restored].map(([name, e]) => [name, e.type === 'file' ? e.content.toString() : e.type])).toEqual([
        ['ledger.json', '{"state":"making"}'],
      ]);
      expect([listings, (await savedState(second)).pointer.generation]).toEqual([1, saved]);
      expect(
        second.logger.entries
          .filter((e) => e.level !== 'info')
          .map((e) => [e.event, e.fields['asset'], e.fields['reason'], (e.fields['error'] as Error).message]),
      ).toEqual([['state.save_failed', 'files', 'copy_failed', 'listing the space exited 1: ls: /channel: I/O error']]);
      // Not re-indexed, the next checkpoint copies the file again — its restored mtime is not its saved one — and saves.
      second.runtime.onListSpace = () => Promise.resolve(undefined);
      const from = second.runtime.calls.length;
      await checkpoint(second);
      expect(copied(second, from)).toEqual(['ledger.json']);
      await second.supervisor.stopAll('test');
    });

    // The short reviews of 80e54c15: the code review's R1-DESIGN-001, the unit-test review's R1-SEM-007 (b).
    it('a checkpoint whose listing fails, and one in which every copy fails, are failed saves — state.save_failed, the notice once, the generation before kept — and the next checkpoint saves', async () => {
      const h = await crew();
      const entries = space(h);
      entries.set('a.txt', fileAt('aaa'));
      await checkpoint(h);
      entries.set('b.txt', fileAt('bbb', T0 + 1_000));
      const notices: string[] = [];
      h.main.watchAll((e) => {
        if (e.type === 'message' && e.message.text.startsWith('⚠')) notices.push(e.message.text);
      });
      const list = h.runtime.onListSpace;
      h.runtime.onListSpace = () =>
        Promise.resolve({
          kind: 'exited' as const,
          code: 1,
          stdout: '',
          overflow: false,
          stderr: 'ls: /channel: I/O error',
        });
      await checkpoint(h, 'failed');
      h.runtime.onListSpace = list;
      h.runtime.onCopy = () => Promise.resolve({ ok: false as const, detail: 'No such container' });
      await checkpoint(h, 'failed');
      expect(await generation(h)).toBe(1);
      const failed = stateEvents(h, 'state.save_failed').map((e) => [
        e.fields['identity'],
        e.fields['asset'],
        e.fields['reason'],
        (e.fields['error'] as Error).message,
      ]);
      expect(failed).toEqual([
        ['main', 'files', 'copy_failed', 'listing the space exited 1: ls: /channel: I/O error'],
        ['main', 'files', 'copy_failed', 'none of the 1 changed files was copied: 1 copies failed'],
      ]);
      expect(notices).toEqual([
        "⚠ channel main's state is not being saved (copy_failed); what changes in /channel from now on is lost when it stops",
      ]);
      h.runtime.onCopy = () => Promise.resolve(undefined);
      await checkpoint(h);
      expect((await savedState(h)).index.entries.map((e) => e.path)).toEqual(['a.txt', 'b.txt']);
      await h.supervisor.stopAll('test');
    });

    it('a copy whose header mtime is the listing’s truncated to its second is kept — 865.9999 s is 865 — and one a second off the listing is discarded and left for the next checkpoint', async () => {
      const h = await crew();
      const entries = space(h);
      // 1,794,821,865,999.9 ms: a header that rounded would say 866; docker cp truncates, 865.
      entries.set('a.txt', fileAt('aaa', 1_794_821_865_999.9));
      entries.set('b.txt', fileAt('bbb', 1_794_821_865_009.8357));
      // The listing saw b.txt a second later than the file its copy then reads (rewritten in between).
      const lines = [
        'file 3 1794821865999.9 a.txt',
        'file 3 1794821866009.8357 b.txt',
        'vanished 0',
        'unnamed 0 0',
        'free 1 2',
        'end',
      ];
      h.runtime.onListSpace = () =>
        Promise.resolve({
          kind: 'exited',
          code: 0,
          overflow: false,
          stderr: '',
          stdout: lines.map((l) => `${l}\0`).join(''),
        });
      const from = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, from)).toEqual(['a.txt', 'b.txt']);
      expect((await savedState(h)).index.entries).toEqual([
        {
          path: 'a.txt',
          kind: 'file',
          generation: 1,
          offset: 512,
          size: 3,
          mtimeMs: 1_794_821_865_999.9,
          sha256: sha('aaa'),
        },
      ]);
      expect(stateEvents(h, 'state.copy_discarded', 'state.save_partial', 'state.copy_failed')).toEqual([
        {
          level: 'info',
          event: 'state.copy_discarded',
          fields: {
            channel: 'main',
            path: 'b.txt',
            detail: 'its header says 3 bytes at 1794821865 s, the listing 3 bytes at 1794821866 s',
          },
        },
        { level: 'warn', event: 'state.save_partial', fields: { channel: 'main', copied: 1, left: 1, bytes: 3 } },
      ]);
      // The next listing gives the file as it is: copied and kept.
      h.runtime.onListSpace = () => Promise.resolve(undefined);
      const next = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, next)).toEqual(['b.txt']);
      expect((await savedState(h)).index.entries.map((e) => e.path)).toEqual(['a.txt', 'b.txt']);
      await h.supervisor.stopAll('test');
    });

    it('a copy the runtime fails is left, logged state.copy_failed with docker’s own detail, and copied by the next checkpoint; the checkpoint goes on and promotes the others', async () => {
      const h = await crew();
      const entries = space(h);
      entries.set('a.txt', fileAt('a'));
      entries.set('b.txt', fileAt('bb'));
      entries.set('c.txt', fileAt('ccc'));
      const detail = `docker cp ${HOLDER}:/channel/b.txt - exited 1: Error response from daemon: read failed`;
      h.runtime.onCopy = (_name, path) =>
        Promise.resolve(path === '/channel/b.txt' ? { ok: false as const, detail } : undefined);
      await checkpoint(h);
      expect((await savedState(h)).index.entries.map((e) => e.path)).toEqual(['a.txt', 'c.txt']);
      expect(stateEvents(h, 'state.copy_failed', 'state.save_partial', 'state.save_failed')).toEqual([
        {
          level: 'warn',
          event: 'state.copy_failed',
          fields: { channel: 'main', path: 'b.txt', error: new Error(detail) },
        },
        { level: 'warn', event: 'state.save_partial', fields: { channel: 'main', copied: 2, left: 1, bytes: 4 } },
      ]);
      h.runtime.onCopy = () => Promise.resolve(undefined);
      const next = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, next)).toEqual(['b.txt']);
      expect(await savedBytes(h, 'b.txt')).toEqual(Buffer.from('bb'));
      await h.supervisor.stopAll('test');
    });

    it('a file appended to while it is copied is saved with exactly its header’s size of bytes, a version it held; the next checkpoint sees it changed and saves it whole', async () => {
      const h = await crew();
      const entries = space(h);
      const before = Buffer.alloc(1_000, 1);
      const after = Buffer.concat([before, Buffer.alloc(9_000, 2)]);
      entries.set('log.txt', fileAt(before));
      // An agent's append_file lands once docker cp has opened the file and written its header.
      h.runtime.onCopying = (_name, path) => {
        if (path === '/channel/log.txt') entries.set('log.txt', fileAt(after, T0 + 1_500));
      };
      await checkpoint(h);
      const first = await savedState(h);
      expect(first.index.entries).toEqual([
        { path: 'log.txt', kind: 'file', generation: 1, offset: 512, size: 1_000, mtimeMs: T0, sha256: sha(before) },
      ]);
      expect(await savedBytes(h, 'log.txt')).toEqual(before);
      h.runtime.onCopying = () => undefined;
      await checkpoint(h);
      expect((await savedState(h)).index.entries).toEqual([
        {
          path: 'log.txt',
          kind: 'file',
          generation: 2,
          offset: 512,
          size: 10_000,
          mtimeMs: T0 + 1_500,
          sha256: sha(after),
        },
      ]);
      expect(failures(h)).toEqual([]);
      await h.supervisor.stopAll('test');
    });

    it("write_file's temp file, at the root or in a folder, is neither copied nor indexed, and logs nothing; a link and a FIFO are skipped with one state.save_skipped each checkpoint, and the checkpoint promotes", async () => {
      const h = await crew();
      const entries = space(h);
      entries.set('kept.txt', fileAt('kept'));
      entries.set('.asha-0123456789ab.tmp', fileAt('half-written'));
      entries.set('out', { type: 'dir', owner: '1000:1000', mtimeMs: T0 });
      entries.set('out/.asha-fedcba987654.tmp', fileAt('half-written too'));
      // A name that only looks like one is a file like any other.
      entries.set('.asha-0123456789ab.tmp.txt', fileAt('mine'));
      const from = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, from)).toEqual(['.asha-0123456789ab.tmp.txt', 'kept.txt']);
      expect((await savedState(h)).index.entries.map((e) => e.path)).toEqual([
        '.asha-0123456789ab.tmp.txt',
        'kept.txt',
        'out',
      ]);
      expect(failures(h)).toEqual([]);
      entries.set('link', { type: 'link', target: 'kept.txt' });
      entries.set('pipe', { type: 'fifo' });
      entries.set('new.txt', fileAt('new', T0 + 7));
      const next = h.runtime.calls.length;
      await checkpoint(h);
      await checkpoint(h);
      expect(copied(h, next)).toEqual(['new.txt']);
      expect((await savedState(h)).index.entries.map((e) => e.path)).toEqual([
        '.asha-0123456789ab.tmp.txt',
        'kept.txt',
        'new.txt',
        'out',
      ]);
      const skipped = {
        level: 'warn',
        event: 'state.save_skipped',
        fields: { channel: 'main', count: 2, first: 'link' },
      };
      expect(failures(h)).toEqual([skipped, skipped]);
      await h.supervisor.stopAll('test');
    });

    it("after a pack command's write-back of three files a checkpoint saves each whole, with its sha256 and the folder it made; its staging folder is in no index, and a second write-back over one of them is saved again", async () => {
      const h = await crew();
      const written = ['w1.png', 'w2.png', 'w3.json'].map(
        (name, i) => [name, Buffer.alloc(700 * (i + 1), 0x41 + i)] as const,
      );
      const back = (files: readonly (readonly [string, Buffer])[], mtime: number) =>
        h.files.writeFromPlugin(
          'main',
          { entries: files.length + 1, bytes: files.reduce((n, [, content]) => n + content.length, 0) },
          async function* () {
            await Promise.resolve();
            yield Buffer.concat([
              tarDirectory('channel/out', mtime),
              ...files.map(([name, content]) => tarFile(`channel/out/${name}`, content, mtime)),
              Buffer.alloc(1_024),
            ]);
          },
          new AbortController().signal,
        );
      expect(await back(written, 1_794_900_000)).toEqual({ ok: true });
      const from = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, from)).toEqual(['out/w1.png', 'out/w2.png', 'out/w3.json']);
      expect((await savedState(h)).index.entries).toEqual([
        { path: 'out', kind: 'dir', mtimeMs: 1_794_900_000_000 },
        ...written.map(([name, content], i) => ({
          path: `out/${name}`,
          kind: 'file',
          generation: 1,
          // Each entry's header, then its bytes padded to the block: 700 to 1,024, 1,400 to 1,536.
          offset: [512, 2_048, 4_096][i],
          size: content.length,
          mtimeMs: 1_794_900_000_000,
          sha256: sha(content),
        })),
      ]);
      for (const [name, content] of written) expect(await savedBytes(h, `out/${name}`)).toEqual(content);
      // The command writes one of them again, a second later: that one alone is copied.
      const again = [['w2.png', Buffer.alloc(1_400, 0x5a)]] as const;
      expect(await back(again, 1_794_900_001)).toEqual({ ok: true });
      const next = h.runtime.calls.length;
      await checkpoint(h);
      expect(copied(h, next)).toEqual(['out/w2.png']);
      expect(await savedBytes(h, 'out/w2.png')).toEqual(Buffer.alloc(1_400, 0x5a));
      expect(failures(h)).toEqual([]);
      await h.supervisor.stopAll('test');
    });

    it('an output with files and a hand-off are each followed by a checkpoint, with no ack; a channel saved whole is checkpointed after its acks alone', async () => {
      const h = await crew();
      // Each checkpoint asked for, counted where it is asked: an absence is then read at once, never waited for.
      const request = vi.spyOn(PersistedChannel.prototype, 'request');
      const wrote = vi.spyOn(PersistedChannel.prototype, 'wrote');
      space(h).set('out.txt', fileAt('result\n'));
      const lead = h.container(0);
      const token = present(h.tokens.get(lead), "the lead's token");
      const message = h.input('go', 'ivy');
      await until(() => {
        expect(h.inbox.get(lead)).toHaveLength(1);
      });
      const span = 'a'.repeat(16);
      expect(
        (
          await h.supervisor.postWithFiles(
            token,
            { conversation: message.conversation, text: 'Here.', files: ['/channel/out.txt'] },
            span,
          )
        ).ok,
      ).toBe(true);
      await until(async () => {
        expect(await generation(h)).toBe(1);
      });
      // The lead hands its next unit to itself: an internal message to a named agent.
      space(h).set('next.txt', fileAt('n', T0 + 3));
      h.supervisor.post(
        token,
        { kind: 'internal', text: 'board s1', conversation: message.conversation, to: 'lead-1' },
        span,
      );
      await until(async () => {
        expect(await generation(h)).toBe(2);
      });
      expect((await savedState(h)).index.entries.map((e) => e.path)).toEqual(['next.txt', 'out.txt']);
      // One for the output with files, one for the hand-off; a message to no one named is no hand-off, and asks none.
      expect(wrote.mock.calls).toHaveLength(2);
      const requested = request.mock.calls.length;
      h.supervisor.post(token, { kind: 'internal', text: 'thinking', conversation: message.conversation }, span);
      expect([wrote.mock.calls.length, request.mock.calls.length]).toEqual([2, requested]);
      expect(await generation(h)).toBe(2);
      await h.supervisor.stopAll('test');
      request.mockClear();

      // The same team with no allowance: its files are saved whole, after its acks alone.
      const declared = { ...(JSON.parse(CREW['teams/crew/team.json']) as Record<string, unknown>) };
      delete declared['allowance'];
      const whole = await harness({
        root: await persistenceRoot({ ...CREW, 'teams/crew/team.json': JSON.stringify(declared) }),
        clock,
      });
      await whole.supervisor.launchTeam('crew', whole.main, whole.teamSink);
      space(whole).set('out.txt', fileAt('result\n'));
      const its = present(whole.tokens.get(whole.container(0)), "the lead's token");
      const asked = whole.input('go', 'ivy');
      await until(() => {
        expect(whole.inbox.get(whole.container(0))).toHaveLength(1);
      });
      const reply = { conversation: asked.conversation, text: 'Here.', files: ['/channel/out.txt'] };
      expect((await whole.supervisor.postWithFiles(its, reply, span)).ok).toBe(true);
      whole.supervisor.post(
        its,
        { kind: 'internal', text: 'board s1', conversation: asked.conversation, to: 'lead-1' },
        span,
      );
      // Neither asked for a checkpoint: a channel saved whole is checkpointed after its acks alone.
      expect(request.mock.calls).toHaveLength(0);
      expect(await whole.state.readChannelPointer('main')).toBeUndefined();
      whole.ack(whole.container(0), present(whole.inbox.get(whole.container(0))?.[0], "the lead's delivery"));
      expect(request.mock.calls).toHaveLength(1);
      await until(async () => {
        expect((await whole.state.readChannelPointer('main'))?.generation).toBe(1);
      });
      await whole.supervisor.stopAll('test');
    });

    it('a restore of three generations reproduces every sha256, the raised bounds, the file table and the returned files — the first of the earlier run downloads by its id — reports its archive, and the checkpoint right after it copies nothing', async () => {
      const root = await persistenceRoot(CREW);
      const first = await crew({ root });
      const entries = space(first);
      entries.set('bible-v1.md', fileAt('# Bible'));
      entries.set('sheets', { type: 'dir', owner: '1000:1000', mtimeMs: T0 });
      entries.set('sheets/c1.png', fileAt(Buffer.alloc(3_000, 7)));
      entries.set('empty.txt', fileAt(''));
      entries.set('cover.png', fileAt(Buffer.alloc(3_000, 5)));
      const upload = placed(await attached(first, 'brief.txt', 'a film about a potter\n'));
      first.files.raise('main', { bytes: 3_523_400_000, entries: 3_828, returned: 1_486, fileBytes: 80_000_000 });
      const returned = await first.files.returnFiles({
        channel: 'main',
        conversation: 'c1',
        user: 'ivy',
        handle: 'lead-1',
        paths: ['/channel/cover.png', '/channel/bible-v1.md', upload.path],
      });
      if (!returned.ok) throw new Error(returned.rule);
      await checkpoint(first);
      entries.set('scene-s1-v1.json', fileAt('{"scene":1}', T0 + 1_000));
      await checkpoint(first);
      entries.set('bible-v1.md', fileAt('# Bible, revised', T0 + 2_000));
      await checkpoint(first);
      expect((await savedState(first)).generations).toEqual(['gen-1', 'gen-2', 'gen-3']);
      const want = new Map(
        [...entries].flatMap(([name, entry]) => (entry.type === 'file' ? [[name, sha(entry.content)] as const] : [])),
      );
      await first.supervisor.stopAll('test');

      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      // The daemon's start reads every pointer, so the set-up's wait is sized by what the channel saved (R34 item 4):
      // its entries bound, 3,828 — one page — and its saved bytes, at most three archives and the re-index's listing.
      await second.state.cleanupAtStart();
      const turn = vi.spyOn(ChannelLock.prototype, 'acquire');
      await second.supervisor.launchTeam('crew', second.main, second.teamSink);
      // 300,000 for the space's lock, (2 + 1 + 3 + 1) docker calls of 60,000 for the fill, and a minute: not the
      // 540,000 of a channel with nothing saved.
      expect(turn.mock.calls.filter((call) => call[2] === 'crew').map((call) => call[0])).toEqual([780_000]);
      turn.mockRestore();
      const volume = 'asha-abcd1234-4567cdef-main';
      const restored = space(second, volume);
      expect(
        new Map(
          [...restored].flatMap(([name, entry]) =>
            entry.type === 'file' ? [[name, sha(entry.content)] as const] : [],
          ),
        ),
      ).toEqual(want);
      expect(
        [...restored]
          .filter(([, e]) => e.type === 'dir')
          .map(([name]) => name)
          .sort(byCodeUnit),
      ).toEqual(['sheets', upload.folder]);
      // One archive of at most C bytes of files, copied in before the lead starts, and said as a phase.
      const lead = second.container(0);
      expect(second.runtime.calls.filter((c) => c.startsWith('copyIn') && c.endsWith('exit 0'))).toHaveLength(1);
      const copiedIn = second.runtime.calls.findIndex((c) => c.startsWith('copyIn') && c.endsWith('exit 0'));
      const started = second.runtime.calls.indexOf(`start ${lead}`);
      expect([copiedIn >= 0, started > copiedIn]).toEqual([true, true]);
      expect(second.reports.filter((r) => r.startsWith('phase restoring'))).toEqual(['phase restoring 1/1']);
      // The bounds as raised, the file table, and the returned files of the earlier run.
      expect(second.files.boundsOf('main')).toEqual({
        bytes: 3_523_400_000,
        entries: 3_828,
        returned: 1_486,
        fileBytes: 80_000_000,
        returnMs: 20_667,
      });
      expect(second.files.table('main')).toEqual([row(upload.path, 'a film about a potter\n')]);
      expect(second.files.recordsHeld('main')).toBe(3);
      const downloaded = async (i: number) => {
        const bytes: Buffer[] = [];
        const answer = await second.files.download(present(returned.files[i], 'a returned file').id, {
          begin: () => undefined,
          write: (chunk) => {
            bytes.push(chunk);
            return Promise.resolve();
          },
        });
        return [answer, Buffer.concat(bytes)] as const;
      };
      // The first returned file of the earlier run downloads by its id, byte for byte (R32a); so does the upload.
      expect(await downloaded(0)).toEqual([{ ok: true }, Buffer.alloc(3_000, 5)]);
      expect(await downloaded(2)).toEqual([{ ok: true }, Buffer.from('a film about a potter\n')]);
      // The bible was rewritten after it was returned: its download is refused as changed, as in the first run.
      expect(await downloaded(1)).toEqual([
        { ok: false, reason: 'refused', rule: 'bible-v1.md: the file changed since the reply: 16 bytes, not 7' },
        Buffer.alloc(0),
      ]);
      // Re-indexed as restored: a generation with no copies, each file at the mtime its restore gave it, a whole second.
      const state = await savedState(second);
      expect([state.pointer.generation, state.pointer.filesIncrements?.generations]).toEqual([5, [1, 2, 3]]);
      expect(await readdir(join(state.dir, 'gen-5'))).not.toContain('files-delta.tar');
      expect(state.index.entries.filter((e) => e.kind === 'file').map((e) => [e.path, e.mtimeMs % 1_000])).toEqual([
        ['bible-v1.md', 0],
        ['cover.png', 0],
        ['empty.txt', 0],
        ['scene-s1-v1.json', 0],
        ['sheets/c1.png', 0],
        [upload.path.slice('/channel/'.length), 0],
      ]);
      const from = second.runtime.calls.length;
      await checkpoint(second);
      expect(copied(second, from)).toEqual([]);
      expect((await savedState(second)).pointer.filesIncrements?.generations).toEqual([1, 2, 3]);
      // Nothing above info but the refused download of the bible, changed since its reply.
      expect([failures(first), second.logger.entries.filter((e) => e.level !== 'info')]).toEqual([
        [],
        [
          {
            level: 'error',
            event: 'files.refused',
            fields: {
              channel: 'main',
              name: 'bible-v1.md',
              reason: 'download_refused',
              error: new Error('bible-v1.md: the file changed since the reply: 16 bytes, not 7'),
            },
          },
        ],
      ]);
      await second.supervisor.stopAll('test');
    });

    it('with the channel down after a restart, a returned file downloads from the delta its index names, by its id (image-generation R39)', async () => {
      const root = await persistenceRoot(CREW);
      const first = await crew({ root });
      space(first).set('cover.png', fileAt(Buffer.alloc(3_000, 5)));
      const returned = await first.files.returnFiles({
        channel: 'main',
        conversation: 'c1',
        user: 'ivy',
        handle: 'lead-1',
        paths: ['/channel/cover.png'],
      });
      if (!returned.ok) throw new Error(returned.rule);
      await checkpoint(first);
      await first.supervisor.stopAll('test');
      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      const saved = new SavedDownloads({
        state: second.state,
        logger: second.logger,
        live: () => false,
        boundMs: downloadBoundMs,
      });
      const bytes: Buffer[] = [];
      const begun: { readonly name: string; readonly size: number }[] = [];
      const answer = await saved.download(present(returned.files[0], 'cover.png').id, {
        begin: (file) => {
          begun.push(file);
        },
        write: (chunk) => {
          bytes.push(chunk);
          return Promise.resolve();
        },
      });
      // Begun once, at the record's name and size (the short review of 2026-12-06, low 10).
      expect([answer, begun, Buffer.concat(bytes)]).toEqual([
        { ok: true },
        [{ name: 'cover.png', size: 3_000 }],
        Buffer.alloc(3_000, 5),
      ]);
      expect([failures(first), failures(second)]).toEqual([[], []]);
    });

    it('a restore in archives of at most C bytes: with C at 10 bytes, five files restore in four archives, none over it but for one file larger than C alone, each said as it begins; a file whose saved bytes changed fails the fill, naming it', async () => {
      const h = await crew();
      const entries = space(h);
      for (const [name, size] of [
        ['a', 4],
        ['b', 6],
        ['c', 7],
        ['d', 25],
        ['e', 3],
      ] as const)
        entries.set(`${name}.bin`, fileAt(name.repeat(size)));
      await checkpoint(h);
      const { pointer, dir } = await savedState(h);
      await h.supervisor.stopAll('test');
      const fill = present(await savedFiles(h.state, pointer, 'main', 10), 'the saved files');
      const fresh = await harness({ root: h.root, clock, runId: '89ab0123' });
      await fresh.files.ensure('main', 'asha-image-x:tag');
      const said: string[] = [];
      fresh.runtime.copyIns.length = 0;
      expect(
        await fresh.files.fillIfEmpty('main', { ...fill, onArchive: (i, n) => said.push(`${String(i)}/${String(n)}`) }),
      ).toBe(true);
      expect(said).toEqual(['1/4', '2/4', '3/4', '4/4']);
      // a (4) and b (6) fill the first; c (7); d (25), larger than C, alone; e (3).
      const names = fresh.runtime.copyIns.map((copy) => tarNames(copy.bytes));
      expect(names).toEqual([
        ['channel/', 'channel/a.bin', 'channel/b.bin'],
        ['channel/c.bin'],
        ['channel/d.bin'],
        ['channel/e.bin'],
      ]);
      const volume = present(fresh.runtime.volumes.get('asha-abcd1234-89ab0123-main'), 'the fresh volume');
      expect([...volume.entries].map(([name, e]) => [name, e.type === 'file' ? e.content.toString() : e.type])).toEqual(
        [
          ['a.bin', 'aaaa'],
          ['b.bin', 'bbbbbb'],
          ['c.bin', 'ccccccc'],
          ['d.bin', 'd'.repeat(25)],
          ['e.bin', 'eee'],
        ],
      );
      // One byte of c.bin's saved copy changed on disk: checked on the host, before a byte of it is streamed.
      const delta = h.state.deltaPath(dir, 1);
      const bytes = await readFile(delta);
      const index = present(await h.state.readFilesIndex(dir, pointer), 'the index');
      const c = present(
        index.entries.find((e) => e.path === 'c.bin'),
        'c.bin',
      );
      if (c.kind !== 'file') throw new Error('c.bin is a file');
      bytes[c.offset] = 0x58;
      await writeFile(delta, bytes);
      const again = await harness({ root: h.root, clock, runId: 'cdef4567' });
      await again.files.ensure('main', 'asha-image-x:tag');
      const error = await again.files.fillIfEmpty('main', fill).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(FileSpaceUnavailable);
      expect((error as Error).message).toBe(
        `the file space of channel main could not be created (fill): saved state is corrupt: ${delta}: c.bin: its sha256 ${sha('Xcccccc')} is not the ${sha('ccccccc')} its index records; remove it with asha --reset-state`,
      );
      // Nothing half-filled is left: the space is emptied again.
      expect(present(again.runtime.volumes.get('asha-abcd1234-cdef4567-main'), 'the volume').entries.size).toBe(0);
    });

    it('a channel saved whole before its team declared an allowance is restored from files.tar, and its first checkpoint under the allowance copies every file into increments', async () => {
      const whole = { ...JSON.parse(CREW['teams/crew/team.json']) } as Record<string, unknown>;
      delete whole['allowance'];
      const root = await persistenceRoot({ ...CREW, 'teams/crew/team.json': JSON.stringify(whole) });
      const first = await harness({ root, clock });
      await first.supervisor.launchTeam('crew', first.main, first.teamSink);
      space(first).set('a.txt', fileAt('a'));
      space(first).set('b.txt', fileAt('bb'));
      await checkpoint(first);
      expect((await first.state.readChannelPointer('main'))?.filesIncrements).toBeUndefined();
      await first.supervisor.stopAll('test');
      await writeFile(join(root, 'teams', 'crew', 'team.json'), CREW['teams/crew/team.json']);
      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      const saved = present(await second.state.readChannelPointer('main'), 'the whole save').generation;
      await second.supervisor.launchTeam('crew', second.main, second.teamSink);
      expect(second.reports.filter((r) => r.startsWith('phase restoring'))).toEqual([]);
      // No index to re-time: the whole save stands as it was, its files.tar the only copy of the files.
      expect(await generation(second)).toBe(saved);
      // A first checkpoint that cannot copy every file is a failed save: an index naming only some would replace the
      // whole save, which holds them all.
      const detail = 'docker cp exited 1: read failed';
      second.runtime.onCopy = (_name, path) =>
        Promise.resolve(path === '/channel/b.txt' ? { ok: false as const, detail } : undefined);
      await checkpoint(second, 'failed');
      expect(await generation(second)).toBe(saved);
      expect(await readdir(join(second.state.channelDir('main'), `gen-${String(saved)}`))).toContain('files.tar');
      expect(stateEvents(second, 'state.save_failed', 'state.copy_failed')).toEqual([
        {
          level: 'warn',
          event: 'state.copy_failed',
          fields: { channel: 'main', path: 'b.txt', error: new Error(detail) },
        },
        {
          level: 'error',
          event: 'state.save_failed',
          fields: {
            identity: 'main',
            asset: 'files',
            reason: 'copy_failed',
            error: new Error(
              "the first checkpoint in increments left 1 of the space's files unsaved; its whole save is kept until one copies them all",
            ),
          },
        },
      ]);
      second.runtime.onCopy = () => Promise.resolve(undefined);
      const from = second.runtime.calls.length;
      await checkpoint(second);
      expect(
        second.runtime.calls
          .slice(from)
          .filter((c) => c.startsWith('copyOut'))
          .map((c) => c.split(' ').at(-1)),
      ).toEqual(['/channel/a.txt', '/channel/b.txt']);
      const state = await savedState(second);
      expect(state.index.entries.map((e) => e.path)).toEqual(['a.txt', 'b.txt']);
      expect(await readdir(join(state.dir, `gen-${String(state.pointer.generation)}`))).not.toContain('files.tar');
      await second.supervisor.stopAll('test');
    });
  },
);

// docs/plans/archive/film-crew.md R29a (A7): a team may resume its entry member on launch, by a record only the daemon
// writes — in the channel's state directory, on that member's call — and never by anything in the file space.
describe(
  'a team resumes its entry member on launch (docs/plans/archive/film-crew.md R29a)',
  { timeout: 30_000 },
  () => {
    const RESUMING = {
      'teams/crew/team.json': JSON.stringify({
        id: 'crew',
        description: 'Makes films.',
        persist: ['files'],
        entry: 'lead',
        resume: { member: 'lead', text: 'continue' },
        members: [
          { name: 'lead', recipe: 'lead.json' },
          { name: 'editor', recipe: 'editor.json' },
        ],
      }),
      'teams/crew/lead.json': JSON.stringify({ ...FIXTURE_RECIPE, id: 'lead', messageTimeoutMs: 120_000 }),
      'teams/crew/editor.json': JSON.stringify({ ...FIXTURE_RECIPE, id: 'editor', messageTimeoutMs: 120_000 }),
    };
    const recordFile = (h: Harness) => join(h.state.channelDir('main'), 'resume.json');
    const token = (h: Harness, i: number) => present(h.tokens.get(h.container(i)), `the token of member ${String(i)}`);

    /** The crew online on `main`, and a message from `user` the lead holds: its conversation. */
    async function working(h: Harness, user: string): Promise<string> {
      await h.supervisor.launchTeam('crew', h.main, h.teamSink);
      const before = h.inbox.get(h.container(0))?.length ?? 0;
      const message = h.input('Make a 1-minute film.', user, 'lead-1');
      await until(() => {
        expect(h.inbox.get(h.container(0))).toHaveLength(before + 1);
      });
      return message.conversation;
    }

    const resumedRecords = (h: Harness) => h.logger.entries.filter((e) => e.event === 'team.resumed');

    it("a relaunch after resume(true) in a conversation asked by alice posts exactly one input from alice to the entry member, carrying the record's three redelivered fields, before any other delivery; after resume(false), none", async () => {
      const root = await persistenceRoot(RESUMING);
      const first = await harness({ root, clock });
      const conversation = await working(first, 'alice');
      await first.supervisor.resume(token(first, 0), { conversation, resume: true });
      // The daemon's own record, in the channel's state directory: who asked, in which conversation, and when.
      expect(JSON.parse(await readFile(recordFile(first), 'utf8'))).toEqual({
        resume: true,
        user: 'alice',
        conversation,
        message: conversation,
        at: NOW,
      });
      await first.supervisor.stopAll('test');

      const second = await harness({ root, home: first.home, runId: '4567cdef', clock, idPrefix: 'second' });
      await second.supervisor.launchTeam('crew', second.main, second.teamSink);
      const [lead, editor] = [second.container(0), second.container(1)];
      await until(() => {
        expect(second.inbox.get(lead)).toHaveLength(1);
      });
      const resumed = present(second.inbox.get(lead)?.[0], "the lead's first delivery").message;
      expect(resumed).toEqual({
        id: resumed.id,
        channel: 'main',
        conversation: resumed.id,
        user: 'alice',
        from: 'alice',
        to: 'lead-1',
        kind: 'input',
        text: 'continue',
        at: NOW,
        redelivered: { savedAt: NOW, originalConversation: conversation, originalMessage: conversation },
      });
      // A new conversation with the default budget, and the entry member alone.
      expect([resumed.id === conversation, second.inbox.get(editor)]).toEqual([false, []]);
      expect(second.main.budgetOfConversation(resumed.conversation)).toEqual({ posts: 32, tokens: null });
      expect(resumedRecords(second)).toEqual([
        {
          level: 'info',
          event: 'team.resumed',
          fields: { channel: 'main', team: 'crew', member: 'lead', user: 'alice' },
        },
      ]);
      // It finishes: resume(false), in the conversation it now works in. The next relaunch posts nothing.
      await second.supervisor.resume(token(second, 0), { conversation: resumed.conversation, resume: false });
      expect(JSON.parse(await readFile(recordFile(second), 'utf8'))).toEqual({
        resume: false,
        user: 'alice',
        conversation: resumed.conversation,
        message: resumed.conversation,
        at: NOW,
      });
      await second.supervisor.stopAll('test');

      const third = await harness({ root, home: first.home, runId: '89ab0123', clock, idPrefix: 'third' });
      await third.supervisor.launchTeam('crew', third.main, third.teamSink);
      expect([third.inbox.get(third.container(0)), third.inbox.get(third.container(1)), resumedRecords(third)]).toEqual(
        [[], [], []],
      );
      await third.supervisor.stopAll('test');
    });

    it('a file named resume.json written into /channel by an agent posts none: it is saved and restored as any file, and no record of the daemon’s says to resume', async () => {
      const root = await persistenceRoot(RESUMING);
      const first = await harness({ root, clock });
      const conversation = await working(first, 'alice');
      const forged = JSON.stringify({ resume: true, user: 'mallory', conversation, message: conversation, at: NOW });
      present(first.runtime.volumes.get(VOLUME), 'the main volume').entries.set('resume.json', {
        type: 'file',
        content: Buffer.from(forged),
        owner: '1000:1000',
        mode: 0o644,
      });
      await first.supervisor.stopAll('test');
      expect((await first.state.readChannelPointer('main'))?.assets.files).toBeDefined();
      expect(await first.state.readResume('main')).toBeUndefined();

      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      await second.supervisor.launchTeam('crew', second.main, second.teamSink);
      // The file is back in the space, byte for byte, and nothing was posted for it.
      const restored = present(second.runtime.volumes.get('asha-abcd1234-4567cdef-main'), 'the restored volume');
      const file = present(restored.entries.get('resume.json'), 'the restored resume.json');
      expect(file.type === 'file' ? file.content.toString() : file.type).toBe(forged);
      expect([second.inbox.get(second.container(0)), resumedRecords(second)]).toEqual([[], []]);
      await second.supervisor.stopAll('test');
    });

    it('with a record that says to resume and no saved files to restore, nothing is posted: only a launch that fills the space from a saved generation resumes', async () => {
      const root = await persistenceRoot(RESUMING);
      const first = await harness({ root, clock });
      const conversation = await working(first, 'alice');
      await first.supervisor.resume(token(first, 0), { conversation, resume: true });
      // No stop, so no checkpoint: the daemon was killed. Its record survives; no generation was ever promoted.
      expect(await first.state.readChannelPointer('main')).toBeUndefined();
      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      await second.supervisor.launchTeam('crew', second.main, second.teamSink);
      expect([second.inbox.get(second.container(0)), resumedRecords(second)]).toEqual([[], []]);
      await second.supervisor.stopAll('test');
      await first.supervisor.stopAll('test');
    });

    it("is refused from another member's token, in a conversation the caller holds no delivery in, and from a team that declares no resume: each names the rule and writes nothing", async () => {
      const h = await harness({ root: await persistenceRoot({ ...TEAMS, ...RESUMING }), clock });
      const conversation = await working(h, 'alice');
      await expect(h.supervisor.resume(token(h, 1), { conversation, resume: true })).rejects.toStrictEqual(
        new AgentRequestInvalid(
          "editor-1 keeps no resume record for channel main: only the member a team's team.json names in resume does",
        ),
      );
      await expect(h.supervisor.resume(token(h, 0), { conversation: 'nope', resume: true })).rejects.toStrictEqual(
        new AgentRequestInvalid('lead-1 holds no delivery in conversation nope'),
      );
      // A conversation the channel holds, in which the lead holds nothing: its delivery acknowledged.
      h.ack(h.container(0), present(h.inbox.get(h.container(0))?.[0], "the lead's delivery"));
      await expect(h.supervisor.resume(token(h, 0), { conversation, resume: true })).rejects.toStrictEqual(
        new AgentRequestInvalid(`lead-1 holds no delivery in conversation ${conversation}`),
      );
      expect(await h.state.readResume('main')).toBeUndefined();
      await h.supervisor.stopAll('test');

      const other = await harness({ root: await persistenceRoot({ ...TEAMS, ...RESUMING }), clock });
      await other.supervisor.launchTeam('kept', other.main, other.teamSink);
      const asked = other.input('hello', 'alice', 'kim-1');
      await until(() => {
        expect(other.inbox.get(other.container(0))).toHaveLength(1);
      });
      await expect(
        other.supervisor.resume(token(other, 0), { conversation: asked.conversation, resume: true }),
      ).rejects.toStrictEqual(
        new AgentRequestInvalid(
          "kim-1 keeps no resume record for channel main: only the member a team's team.json names in resume does",
        ),
      );
      // Its delivery acknowledged, so the stop has nothing to wait for.
      other.ack(other.container(0), present(other.inbox.get(other.container(0))?.[0], "kim's delivery"));
      await other.supervisor.stopAll('test');
    });

    // The short reviews of 80e54c15: the code review's R1-DESIGN-002, the unit-test review's R1-SEM-008. A persisted
    // entry member has re-sends; the resume input was queued behind them.
    it('a persisted entry member is given the resume input first, and its re-sent input after it: before any other message', async () => {
      const kept = {
        ...RESUMING,
        'teams/crew/lead.json': JSON.stringify({ ...KEEPER, id: 'lead', persist: ['workspace'] }),
      };
      const root = await persistenceRoot(kept);
      const first = await harness({ root, clock });
      await first.supervisor.launchTeam('crew', first.main, first.teamSink);
      const lead = first.container(0);
      // One input acknowledged, so the channel's files are saved; a second, from alice, in hand when the daemon dies.
      first.input('Make a 1-minute film.', 'alice', 'lead-1');
      await until(() => {
        expect(first.inbox.get(lead)).toHaveLength(1);
      });
      first.ack(lead, present(first.inbox.get(lead)?.[0], 'the first delivery'));
      await until(async () => {
        expect((await first.state.readChannelPointer('main'))?.assets.files).toBeDefined();
      });
      const working = first.input('Make it two minutes.', 'alice', 'lead-1');
      await until(() => {
        expect(first.inbox.get(lead)).toHaveLength(2);
      });
      await first.supervisor.resume(token(first, 0), { conversation: working.conversation, resume: true });

      // Killed: no stop. The next daemon restores the files, resumes the lead, and re-sends what it never acknowledged.
      const second = await harness({ root, home: first.home, runId: '4567cdef', clock, idPrefix: 'second' });
      await second.supervisor.launchTeam('crew', second.main, second.teamSink);
      const again = second.container(0);
      await until(() => {
        expect(second.inbox.get(again)).toHaveLength(1);
      });
      const resumed = present(second.inbox.get(again)?.[0], "the lead's first delivery");
      expect([resumed.message.text, resumed.message.user, resumed.message.redelivered]).toEqual([
        'continue',
        'alice',
        { savedAt: NOW, originalConversation: working.conversation, originalMessage: working.conversation },
      ]);
      // One delivery at a time: the re-sent input comes once the resume input is acknowledged, and nothing before it.
      second.ack(again, resumed);
      await until(() => {
        expect(second.inbox.get(again)).toHaveLength(2);
      });
      const resent = present(second.inbox.get(again)?.[1], "the lead's second delivery").message;
      expect([resent.text, resent.user, resent.redelivered?.originalMessage]).toEqual([
        'Make it two minutes.',
        'alice',
        working.id,
      ]);
      second.ack(again, present(second.inbox.get(again)?.[1], "the lead's second delivery"));
      await second.supervisor.stopAll('test');
      first.ack(lead, present(first.inbox.get(lead)?.[1], 'the second delivery'));
      await first.supervisor.stopAll('test');
    });

    // The short reviews of 80e54c15: the code review's R1-RELIABILITY-001. The record was read after the team was told
    // launched, so one the store could not read left every member online on a channel that saved nothing.
    it('a relaunch whose resume record the store cannot read fails before any member starts: nothing online, the saved state as it was', async () => {
      const root = await persistenceRoot(RESUMING);
      const first = await harness({ root, clock });
      const conversation = await working(first, 'alice');
      await first.supervisor.resume(token(first, 0), { conversation, resume: true });
      await first.supervisor.stopAll('test');
      const pointer = await first.state.readChannelPointer('main');
      await writeFile(recordFile(first), '{"resume":true');

      const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
      const failed = await second.supervisor.launchTeam('crew', second.main, second.teamSink).catch((e: unknown) => e);
      expect(failed).toEqual(new StateStoreCorrupt(recordFile(first), 'not JSON (SyntaxError)'));
      expect([
        second.runtime.starts,
        second.supervisor.hasAgentsOn('main'),
        second.reports.filter((r) => r.startsWith('team')),
        resumedRecords(second),
        await second.state.readChannelPointer('main'),
      ]).toEqual([[], false, [], [], pointer]);
      // The reset the error names clears it, and the team then launches with nothing to resume.
      await second.state.reset({ channel: 'main' });
      await second.supervisor.launchTeam('crew', second.main, second.teamSink);
      expect([second.inbox.get(second.container(0)), resumedRecords(second)]).toEqual([[], []]);
      await second.supervisor.stopAll('test');
    });

    // The unit-test review of c4cbbe21, R1-SEM-002: the record is read before the space is filled. Above, the space does
    // not exist yet, so nothing is filled under either order; here an agent of this run made it and left it empty, where
    // "fill, then read" would restore the saved file and then fail, leaving the next launch files_space_in_use.
    it('a relaunch whose resume record the store cannot read, onto a space this run made and left empty, fills nothing: the space stays empty and its table too', async () => {
      const root = await persistenceRoot({ ...RESUMING, 'recipes/greeter.json': JSON.stringify(FIXTURE_RECIPE) });
      const first = await harness({ root, clock });
      const conversation = await working(first, 'alice');
      const upload = await first.files.upload({
        channel: 'main',
        user: 'alice',
        body: body([{ name: 'saved.txt', content: Buffer.from('from the last run\n') }]),
      });
      if (!upload.ok) throw new Error(upload.detail);
      expect(first.files.claim('main', upload.answer.upload).ok).toBe(true);
      first.files.used('main', upload.answer.upload, { user: 'alice', agents: ['lead-1'] });
      await first.supervisor.resume(token(first, 0), { conversation, resume: true });
      await first.supervisor.stopAll('test');
      const pointer = await first.state.readChannelPointer('main');
      // The saved state holds the space's files: a fill would put saved.txt in the space.
      expect((await saved(first)).entries.map((e) => e.name.split('/').at(-1))).toContain('saved.txt');
      await writeFile(recordFile(first), '{"resume":true');

      const second = await harness({ root, home: first.home, runId: '4567cdef', base: 'greet', clock });
      const greeter = await second.supervisor.launchNew('greeter', second.main, second.sink);
      await second.supervisor.stopHandle('main', greeter.handle, 'test');
      const volume = present(
        second.runtime.volumes.get('asha-abcd1234-4567cdef-main'),
        'volume asha-abcd1234-4567cdef-main',
      );
      expect(snapshotOf(volume)).toEqual([]);
      const failed = await second.supervisor.launchTeam('crew', second.main, second.teamSink).catch((e: unknown) => e);
      expect(failed).toEqual(new StateStoreCorrupt(recordFile(first), 'not JSON (SyntaxError)'));
      expect([
        snapshotOf(volume),
        second.files.table('main'),
        second.supervisor.hasAgentsOn('main'),
        resumedRecords(second),
        await second.state.readChannelPointer('main'),
      ]).toEqual([[], [], false, [], pointer]);
    });

    // The unit-test review's R1-SEM-009 and the code review's R1-SECURITY-001: the record is the entry member's alone.
    it("is refused from a member of another team that bears the entry member's name, and from an agent launched alone beside the crew: nothing is written", async () => {
      const others = {
        ...RESUMING,
        'teams/second/team.json': JSON.stringify({
          id: 'second',
          description: 'Another team, its entry also named lead.',
          persist: ['files'],
          entry: 'lead',
          members: [{ name: 'lead', recipe: 'lead.json' }],
        }),
        'teams/second/lead.json': JSON.stringify({ ...FIXTURE_RECIPE, id: 'lead', messageTimeoutMs: 120_000 }),
      };
      const h = await harness({ root: await persistenceRoot(others), clock });
      await h.supervisor.launchTeam('crew', h.main, h.teamSink);
      const [other] = await h.supervisor.launchTeam('second', h.main, h.teamSink);
      const alone = await h.supervisor.launchNew('greeter', h.main, h.sink);
      const handles = [present(other, "the second team's lead").handle, alone.handle];
      expect(handles[0]).toBe('lead-2');
      for (const [i, handle] of handles.entries()) {
        const container = h.container(2 + i);
        const asked = h.input('hello', 'alice', handle);
        await until(() => {
          expect(h.inbox.get(container)).toHaveLength(1);
        });
        await expect(
          h.supervisor.resume(present(h.tokens.get(container), `the token of ${handle}`), {
            conversation: asked.conversation,
            resume: true,
          }),
        ).rejects.toStrictEqual(
          new AgentRequestInvalid(
            `${handle} keeps no resume record for channel main: only the member a team's team.json names in resume does`,
          ),
        );
      }
      expect(await h.state.readResume('main')).toBeUndefined();
      await h.supervisor.stopAll('test');
    });

    // The code review's R1-SECURITY-001: an agent a member launches joins under its recipe's id, in its launcher's
    // team — and that id may be the entry member's name. It is never the entry.
    it("is refused from an agent a member launched under the entry member's own name: the record is the entry member's, by its launch and not by its name", async () => {
      const launching = {
        ...RESUMING,
        // The editor may launch the recipe the entry member runs: the launched agent joins as `lead`, of team crew.
        'teams/crew/editor.json': JSON.stringify({
          ...FIXTURE_RECIPE,
          id: 'editor',
          messageTimeoutMs: 120_000,
          launch: { recipes: ['lead'], maxPerConversation: 1 },
        }),
      };
      const h = await harness({ root: await persistenceRoot(launching), clock });
      const conversation = await working(h, 'alice');
      h.input('cut it', 'alice', 'editor-1');
      await until(() => {
        expect(h.inbox.get(h.container(1))).toHaveLength(1);
      });
      const held = present(h.inbox.get(h.container(1))?.[0], "the editor's delivery").deliveryId;
      const launched = await h.supervisor.launchFor(
        token(h, 1),
        { delivery: held, recipe: 'lead' },
        new AbortController().signal,
      );
      expect(launched).toEqual({ ok: true, handle: 'lead-2' });
      const container = h.container(2);
      const asked = h.input('hello', 'alice', 'lead-2');
      await until(() => {
        expect(h.inbox.get(container)).toHaveLength(1);
      });
      await expect(
        h.supervisor.resume(present(h.tokens.get(container), "the launched agent's token"), {
          conversation: asked.conversation,
          resume: true,
        }),
      ).rejects.toStrictEqual(
        new AgentRequestInvalid(
          "lead-2 keeps no resume record for channel main: only the member a team's team.json names in resume does",
        ),
      );
      expect(await h.state.readResume('main')).toBeUndefined();
      // The entry member itself still keeps it.
      await h.supervisor.resume(token(h, 0), { conversation, resume: true });
      expect((await h.state.readResume('main'))?.resume).toBe(true);
      await h.supervisor.stopAll('test');
    });
  },
);

// A team's spaces private to some members (docs/plans/archive/model-training-team.md R29): saved and restored with the
// channel's files, each beside them in the generation and as they are saved — whole for a team with no allowance, in
// increments for one with — made from its saved files by its first member, and refused onto a team that would drop one.
describe("a persisted team's spaces (model-training-team R29)", { timeout: 30_000 }, () => {
  const TRAIN = `${VOLUME}.train`;
  const team = (id: string, extra: Record<string, unknown> = {}, spaces?: unknown) => ({
    [`teams/${id}/team.json`]: JSON.stringify({
      id,
      description: 'Trains a model.',
      persist: ['files'],
      entry: 'kim',
      members: [{ name: 'kim', recipe: 'kim.json' }],
      spaces: spaces ?? [{ name: 'train', members: ['kim'], bytes: 1_000_000, entries: 100 }],
      ...extra,
    }),
    [`teams/${id}/kim.json`]: JSON.stringify({
      ...KEEPER,
      id: 'kim',
      persist: ['workspace'],
      messageTimeoutMs: 120_000,
    }),
  });
  const T0 = 1_794_900_000_123.5;
  const fileAt = (content: string, mtimeMs = T0): FakeEntry => ({
    type: 'file',
    content: Buffer.from(content),
    owner: '1000:1000',
    mode: 0o644,
    mtimeMs,
  });
  const volumeOf = (h: Harness, name: string) => present(h.runtime.volumes.get(name), `volume ${name}`).entries;
  const spaced = async (h: Harness) => {
    await until(async () => {
      expect((await h.state.readChannelPointer('main'))?.spaces).toBeDefined();
    });
    return present(await h.state.readChannelPointer('main'), 'the channel pointer');
  };

  it("saves a member's space whole as space.<name>.tar beside files.tar, and a restart makes the space from it, before its member starts, with nothing of it in the channel's", async () => {
    const root = await persistenceRoot(team('trainers'));
    const first = await harness({ root, clock });
    await first.supervisor.launchTeam('trainers', first.main, first.teamSink);
    volumeOf(first, TRAIN).set('rows.jsonl', fileAt('{"q":1}\n'));
    await ackOne(first, 'one');
    const pointer = await spaced(first);
    const dir = first.state.channelDir('main');
    const tar = await readFile(join(dir, `gen-${String(pointer.generation)}`, 'space.train.tar'));
    expect(pointer.spaces).toEqual({ train: { files: { bytes: tar.length, files: 1, sha256: sha(tar) } } });
    expect(
      await readStoredEntries(first.state.spacePath(dir, pointer, 'train'), 'channel', (f) => first.state.stream(f)),
    ).toEqual([
      { name: 'channel', type: 'directory' },
      { name: 'channel/rows.jsonl', type: 'file', size: 8, sha256: sha('{"q":1}\n') },
    ]);
    await first.supervisor.stopAll('test');

    const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
    await second.supervisor.launchTeam('trainers', second.main, second.teamSink);
    const volume = 'asha-abcd1234-4567cdef-main';
    const train = `${volume}.train`;
    const kim = second.container(0);
    const image = present(second.runtime.starts[0], "kim's start").image;
    // The channel's space made from its saved root, then the team space from its own tar, then kim.
    expect(second.runtime.calls).toEqual([
      'ensureReady 4321',
      `createVolume ${volume}`,
      `volumeLabel ${volume} asha.space`,
      `createHolder ${volume}-files ${image} ${volume}`,
      `copyIn ${volume}-files`,
      `copyIn ${volume}-files input ended, end blocks present`,
      `copyIn ${volume}-files exit 0`,
      `copyOut ${volume}-files /channel`,
      `createVolume ${train}`,
      `volumeLabel ${train} asha.space`,
      `createHolder ${train}-files ${image} ${train}`,
      `copyIn ${train}-files`,
      `copyIn ${train}-files input ended, end blocks present`,
      `copyIn ${train}-files exit 0`,
      `copyOut ${train}-files /channel`,
      `start ${kim}`,
    ]);
    expect([...volumeOf(second, train).keys()]).toEqual(['rows.jsonl']);
    expect(present(volumeOf(second, train).get('rows.jsonl'), 'rows.jsonl')).toMatchObject({
      type: 'file',
      content: Buffer.from('{"q":1}\n'),
    });
    expect([...volumeOf(second, volume).keys()]).toEqual([]);
    // Its next checkpoint saves it again, from the restored space.
    await ackOne(second, 'two');
    await until(async () => {
      expect((await second.state.readChannelPointer('main'))?.generation).toBe(pointer.generation + 1);
    });
    expect((await second.state.readChannelPointer('main'))?.spaces).toEqual(pointer.spaces);
    expect([failures(first), failures(second)]).toEqual([[], []]);
  });

  it('under an allowance saves the space in increments — its own index and delta, only what changed copied — and a restart restores it from them and copies nothing again', async () => {
    const root = await persistenceRoot(team('trainers', { allowance: FILM_ALLOWANCE }));
    const first = await harness({ root, clock });
    await first.supervisor.launchTeam('trainers', first.main, first.teamSink);
    volumeOf(first, TRAIN).set('rows.jsonl', fileAt('{"q":1}\n'));
    await ackOne(first, 'one');
    const one = await spaced(first);
    const dir = first.state.channelDir('main');
    expect(one.spaces?.['train']?.increments).toEqual({ generations: [one.generation], bytes: 8, entries: 100 });
    expect(await first.state.readSpaceIndex(dir, one, 'train')).toEqual({
      bounds: { bytes: 1_000_000, entries: 100, returned: 1_000, fileBytes: 25_000_000, returnMs: 20_000 },
      entries: [
        {
          path: 'rows.jsonl',
          kind: 'file',
          generation: one.generation,
          offset: 512,
          size: 8,
          mtimeMs: T0,
          sha256: sha('{"q":1}\n'),
        },
      ],
    });
    // Unchanged, the next checkpoint copies nothing of it, and the generation holding its bytes stays.
    const from = first.runtime.calls.length;
    await ackOne(first, 'two');
    await until(async () => {
      expect((await first.state.readChannelPointer('main'))?.generation).toBe(one.generation + 1);
    });
    expect(first.runtime.calls.slice(from).filter((c) => c.startsWith(`copyOut ${TRAIN}-files`))).toEqual([]);
    const two = present(await first.state.readChannelPointer('main'), 'the pointer');
    expect(two.spaces?.['train']?.increments?.generations).toEqual([one.generation]);
    await first.supervisor.stopAll('test');

    const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
    await second.supervisor.launchTeam('trainers', second.main, second.teamSink);
    const train = 'asha-abcd1234-4567cdef-main.train';
    expect([...volumeOf(second, train).keys()]).toEqual(['rows.jsonl']);
    // Re-timed at its restore (as the channel's files are, film-crew R34 item 4): the next checkpoint copies nothing.
    // The first run's stop saved one generation more, and the channel's own re-timing another as this launch made its space.
    const launched = present(await second.state.readChannelPointer('main'), 'the pointer').generation;
    expect(launched).toBe(two.generation + 2);
    const after = second.runtime.calls.length;
    await ackOne(second, 'three');
    await until(async () => {
      expect((await second.state.readChannelPointer('main'))?.generation).toBe(launched + 1);
    });
    expect(second.runtime.calls.slice(after).filter((c) => c.startsWith(`listSpace ${train} `))).toHaveLength(1);
    expect(second.runtime.calls.slice(after).filter((c) => c.startsWith(`copyOut ${train}-files /channel/`))).toEqual(
      [],
    );
    expect([failures(first), failures(second)]).toEqual([[], []]);
  });

  it("a space whose copies the channel's own ran past their end leaves its last good save, logged by name, and the channel's checkpoint is promoted as without it; a restart restores both", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const spaces = [{ name: 'train', members: ['kim'], bytes: 4_000_000, entries: 100 }];
    const root = await persistenceRoot(team('trainers', { allowance: FILM_ALLOWANCE }, spaces));
    const first = await harness({ root, clock });
    await first.supervisor.launchTeam('trainers', first.main, first.teamSink);
    volumeOf(first, VOLUME).set('a.bin', fileAt('x'));
    volumeOf(first, TRAIN).set('rows.jsonl', fileAt('{"q":1}\n'));
    await ackOne(first, 'one');
    const good = await spaced(first);
    const dir = first.state.channelDir('main');
    const goodIndex = await first.state.readSpaceIndex(dir, good, 'train');
    expect(goodIndex?.entries.map((e) => e.path)).toEqual(['rows.jsonl']);
    // The channel's b.bin is copied, its c.bin held past the copies' 60 s; the space's new file is copied only then.
    volumeOf(first, VOLUME).set('b.bin', fileAt('yy', T0 + 9));
    volumeOf(first, VOLUME).set('c.bin', fileAt('zzz', T0 + 9));
    const big = 'r'.repeat(1_000_001);
    volumeOf(first, TRAIN).set('more.jsonl', fileAt(big, T0 + 9));
    const hold = (holder: string, path: string) => {
      let release!: () => void;
      let reached!: () => void;
      const held = new Promise<void>((resolve) => (reached = resolve));
      return {
        held,
        release: () => {
          release();
        },
        copy: (name: string, at: string): Promise<undefined> | undefined => {
          if (name !== holder || at !== path) return undefined;
          reached();
          return new Promise((resolve) => {
            release = () => {
              resolve(undefined);
            };
          });
        },
      };
    };
    const channelCopy = hold(`${VOLUME}-files`, '/channel/c.bin');
    const spaceCopy = hold(`${TRAIN}-files`, '/channel/more.jsonl');
    first.runtime.onCopy = (name, path) =>
      channelCopy.copy(name, path) ?? spaceCopy.copy(name, path) ?? Promise.resolve(undefined);
    const from = first.runtime.calls.length;
    const events = first.logger.entries.length;
    await ackOne(first, 'two');
    await channelCopy.held;
    await vi.advanceTimersByTimeAsync(60_000);
    channelCopy.release();
    // The space's copies begin at the end of the channel's: their timer is 0 ms, and the docker cp it kills is cut.
    await spaceCopy.held;
    await vi.advanceTimersByTimeAsync(1);
    spaceCopy.release();
    await until(async () => {
      expect((await first.state.readChannelPointer('main'))?.generation).toBe(good.generation + 1);
    });
    const cut = present(await first.state.readChannelPointer('main'), 'the pointer');
    expect(first.runtime.calls.slice(from).filter((c) => /^copyOut \S+-files /.test(c))).toEqual([
      `copyOut ${VOLUME}-files /channel/b.bin`,
      `copyOut ${VOLUME}-files /channel/c.bin`,
      `copyOut ${TRAIN}-files /channel/more.jsonl`,
    ]);
    // The channel's files as before R29: what it copied promoted. The space's last good save carried unchanged.
    expect((await first.state.readFilesIndex(dir, cut))?.entries.map((e) => e.path)).toEqual(['a.bin', 'b.bin']);
    expect(cut.spaces).toEqual(good.spaces);
    expect(await first.state.readSpaceIndex(dir, cut, 'train')).toEqual(goodIndex);
    expect(
      first.logger.entries
        .slice(events)
        .filter((e) => e.level !== 'info')
        .map((e) => [e.level, e.event, e.fields]),
    ).toEqual([
      // kim's own workspace checkpoint, run at the same ack, passes its bound in the 60 s the clock moved: not the channel's.
      [
        'error',
        'state.save_failed',
        {
          identity: 'main/trainers/kim',
          asset: 'workspace',
          reason: 'timeout',
          error: errorLike('CheckpointTimedOut', 'the checkpoint did not finish within its bound', {}),
        },
      ],
      ['warn', 'state.save_partial', { channel: 'main', copied: 1, left: 1, bytes: 2 }],
      [
        'error',
        'state.space_save_failed',
        {
          channel: 'main',
          space: 'train',
          reason: 'timeout',
          error: new Error('the checkpoint reached its bound before it had copied one file'),
        },
      ],
    ]);
    // The stop's final checkpoint copies c.bin and leaves more.jsonl, over its 1,000,000 bytes: the space's save stands.
    first.runtime.onCopy = () => Promise.resolve(undefined);
    await first.supervisor.stopAll('test');
    const last = present(await first.state.readChannelPointer('main'), 'the pointer');
    expect(last.generation).toBe(cut.generation + 1);
    expect(await first.state.readSpaceIndex(dir, last, 'train')).toEqual(goodIndex);

    const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
    await second.supervisor.launchTeam('trainers', second.main, second.teamSink);
    const volume = 'asha-abcd1234-4567cdef-main';
    expect([...volumeOf(second, volume).keys()].sort(byCodeUnit)).toEqual(['a.bin', 'b.bin', 'c.bin']);
    // The fake's copy in sets no mtime: the entry is otherwise the saved file whole.
    expect([...volumeOf(second, `${volume}.train`)]).toEqual([
      ['rows.jsonl', { type: 'file', content: Buffer.from('{"q":1}\n'), owner: '1000:1000', mode: 0o644 }],
    ]);
    expect(failures(second)).toEqual([]);
  });

  const IN_USE =
    "channel main's file space already holds files this run put there, and the team's saved files would replace them; stop the daemon first (asha --stop)";

  it('a saved space onto one already made that holds files is refused files_space_in_use before any member starts', async () => {
    const root = await persistenceRoot(team('trainers'));
    const first = await harness({ root, clock });
    await first.supervisor.launchTeam('trainers', first.main, first.teamSink);
    volumeOf(first, TRAIN).set('rows.jsonl', fileAt('{"q":1}\n'));
    await ackOne(first, 'one');
    await spaced(first);
    await first.supervisor.stopAll('test');

    // A relaunch keeps the channel's persistence, so no launch of this run reaches the check with the space made: the
    // file spaces answer as a space made and holding files would.
    const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
    const exists = vi.spyOn(second.files, 'privateExists').mockReturnValue(true);
    const fill = vi.spyOn(second.files, 'fillIfEmpty');
    fill.mockImplementation((_channel, _fill, space) => Promise.resolve(space === undefined));
    const error = await second.supervisor.launchTeam('trainers', second.main, second.teamSink).catch((e: unknown) => e);
    expect(refusal(error)).toEqual([
      true,
      'trainers',
      'kim',
      [],
      `team trainers: member "kim" did not start: ${IN_USE}`,
      errorLike('FilesSpaceInUse', IN_USE, { channel: 'main' }),
    ]);
    expect(classify(error)).toBe('files_space_in_use');
    expect(exists.mock.calls).toEqual([['main', 'train']]);
    expect(fill.mock.calls.map(([channel, , space]) => [channel, space])).toEqual([['main', 'train']]);
    expect(second.runtime.starts).toEqual([]);
  });

  it("a space its member's start finds holding files (SpaceHoldsFiles) refuses the launch files_space_in_use", async () => {
    const h = await harness({ root: await persistenceRoot(team('trainers')), clock });
    vi.spyOn(h.files, 'ensurePrivate').mockRejectedValueOnce(new SpaceHoldsFiles('main'));
    const error = await h.supervisor.launchTeam('trainers', h.main, h.teamSink).catch((e: unknown) => e);
    expect(refusal(error)).toEqual([
      true,
      'trainers',
      'kim',
      [],
      `team trainers: member "kim" did not start: ${IN_USE}`,
      errorLike('FilesSpaceInUse', IN_USE, { channel: 'main' }),
    ]);
    expect(classify(error)).toBe('files_space_in_use');
    expect(h.runtime.starts).toEqual([]);
  });

  it("refuses a team that does not declare a space the channel's saved state holds: its next save would drop it", async () => {
    const root = await persistenceRoot({
      ...team('trainers'),
      ...team('plain', {}, [{ name: 'eval', members: ['kim'], bytes: 1_000, entries: 10 }]),
    });
    const first = await harness({ root, clock });
    await first.supervisor.launchTeam('trainers', first.main, first.teamSink);
    await ackOne(first, 'one');
    await spaced(first);
    await first.supervisor.stopAll('test');
    const second = await harness({ root, home: first.home, runId: '4567cdef', clock });
    const error = await second.supervisor.launchTeam('plain', second.main, second.teamSink).catch((e: unknown) => e);
    const message =
      "channel main's saved state holds [files, space train], and team plain persists [files, space eval]: its next save would drop space train; launch a team that persists them, or remove them with asha --reset-state channel=main";
    expect(refusal(error)).toEqual([
      true,
      'plain',
      'kim',
      [],
      `team plain: member "kim" did not start: ${message}`,
      errorLike('SavedAssetsDropped', message, {
        channel: 'main',
        saved: ['files', 'space train'],
        team: 'plain',
        persist: ['files', 'space eval'],
      }),
    ]);
    expect(second.runtime.starts).toEqual([]);
  });
});
