// The team notes store (docs/plans/archive/team-notes.md R1, R8, R9, R11; A1, A2, A11, A12, A14, A15, A15b, A19b): where a
// note lives and how it is written, its bounds, its one chain per team, and its start-up clean-up.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  NotesNameInvalid,
  TeamNotesCorrupt,
  TeamNotesStore,
  userKey,
  type NoteToWrite,
} from '../../src/daemon/notes/index.js';
import { ReplacedNotSynced } from '../../src/daemon/private-file/index.js';
import { StateInsideGitTree, StateStore, StateStoreCorrupt } from '../../src/daemon/state/store.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { nodeStateFs, type StateFs } from '../../src/daemon/state/index.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { InjectedFault, MemoryStateFs, SpyFs, outsideGitTree } from '../helpers/state-fakes.js';

const T0 = Date.parse('2026-12-07T00:00:00.000Z');

/** A clock that ticks one second at each reading, from T0. */
function ticking(): () => Date {
  let n = 0;
  return () => new Date(T0 + 1000 * n++);
}

/** A user note of team t1 by `a`, on channel main in alice's conversation m1, with `over` over it. */
function note(over: Partial<NoteToWrite> = {}): NoteToWrite {
  return {
    team: 't1',
    scope: 'user',
    kind: 'pref',
    key: 'style',
    text: 'photoreal',
    evidence: [],
    author: 'a',
    origin: { channel: 'main', conversation: 'm1' },
    user: 'alice',
    ...over,
  };
}

const SERVER = note({ scope: 'server', kind: 'fact', key: 'edit.rung-x', text: 'outcome=missed rung=qwen-image-edit' });

const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function realHome(): Promise<string> {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'asha-notes-')));
  homes.push(home);
  return home;
}

function memoryStore(fs: StateFs = new MemoryStateFs(), clock = ticking()) {
  const logger = new RecordingLogger();
  return { store: new TeamNotesStore({ guard: outsideGitTree, dir: '/s', fs, clock, logger }), logger, fs };
}

const key = (channel: string, user: string): string =>
  createHash('sha256').update(`${channel}/${user}`).digest('hex').slice(0, 16);

describe('team notes store (team-notes R1, R11)', () => {
  it('paths and modes: server.json and user/<channel>/<key>.json, directories 0700 with each parent fsynced, files 0600, one replace a write (A1)', async () => {
    const home = await realHome();
    const fs = new SpyFs(home, nodeStateFs);
    const store = new TeamNotesStore({
      guard: outsideGitTree,
      dir: join(home, 'state'),
      fs,
      clock: ticking(),
      logger: new RecordingLogger(),
    });
    await store.write(SERVER);
    await store.write(note());
    const userFile = `state/teams/t1/notes/user/main/${key('main', 'alice')}.json`;
    expect(userKey('main', 'alice')).toBe(key('main', 'alice'));
    expect(fs.calls).toEqual([
      'mkdirp state/teams/t1/notes',
      'fsyncDir state/teams/t1',
      'fsyncDir state/teams',
      'fsyncDir state',
      `fsyncDir ${home}`,
      'replace state/teams/t1/notes/server.json',
      'mkdirp state/teams/t1/notes/user/main',
      'fsyncDir state/teams/t1/notes/user',
      'fsyncDir state/teams/t1/notes',
      'fsyncDir state/teams/t1',
      'fsyncDir state/teams',
      'fsyncDir state',
      `fsyncDir ${home}`,
      `replace ${userFile}`,
    ]);
    const mode = async (path: string): Promise<number> => (await stat(join(home, path))).mode & 0o777;
    for (const dir of [
      'state/teams',
      'state/teams/t1',
      'state/teams/t1/notes',
      'state/teams/t1/notes/user',
      'state/teams/t1/notes/user/main',
    ])
      expect([dir, await mode(dir)]).toEqual([dir, 0o700]);
    for (const file of ['state/teams/t1/notes/server.json', userFile])
      expect([file, await mode(file)]).toEqual([file, 0o600]);
    // Exactly R1's keys, in a user file with its channel and user.
    expect(JSON.parse(await readFile(join(home, userFile), 'utf8'))).toEqual({
      schema: 1,
      team: 't1',
      scope: 'user',
      channel: 'main',
      user: 'alice',
      written: 1,
      notes: [
        {
          id: createHash('sha256')
            .update(
              ['t1', 'user', 'main', 'alice', '1', '2026-12-07T00:00:01.000Z', 'a', 'pref', 'style', 'photoreal'].join(
                '\n',
              ),
            )
            .digest('hex')
            .slice(0, 16),
          kind: 'pref',
          key: 'style',
          text: 'photoreal',
          evidence: [],
          author: 'a',
          at: '2026-12-07T00:00:01.000Z',
          origin: { channel: 'main', conversation: 'm1' },
        },
      ],
    });
  });

  it.each([
    ['team', note({ team: '../x' }), 'team "../x" cannot name a team notes file'],
    ['channel', note({ origin: { channel: 'A', conversation: 'm1' } }), 'channel "A" cannot name a team notes file'],
    ['user', note({ user: 'Alice' }), 'user "Alice" cannot name a team notes file'],
  ])('paths and modes: a bad %s throws before any fs call (A1)', async (_, bad, message) => {
    // Every method of the filesystem recorded, reads and listings too: none may run.
    const touched: string[] = [];
    const recording = new Proxy(new MemoryStateFs(), {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          touched.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const { store } = memoryStore(recording);
    await expect(store.write(bad)).rejects.toThrow(
      new NotesNameInvalid(message.split(' ')[0] ?? '', JSON.parse(message.split(' ')[1] ?? '""') as string),
    );
    await expect(
      store.read(bad.team, {
        scopes: ['user'],
        kinds: ['pref'],
        channel: bad.origin.channel,
        user: bad.user,
        limit: 20,
      }),
    ).rejects.toThrow(message);
    expect(touched).toEqual([]);
  });

  describe('corrupt file (A2)', () => {
    const path = '/s/teams/t1/notes/server.json';
    const good = {
      schema: 1,
      team: 't1',
      scope: 'server',
      written: 1,
      notes: [
        {
          id: '0'.repeat(16),
          kind: 'fact',
          key: 'k',
          text: 'a=b',
          evidence: [],
          author: 'a',
          at: '2026-12-07T00:00:00.000Z',
          origin: { channel: 'main', conversation: 'm1' },
        },
      ],
    };
    const [first] = good.notes;
    it.each([
      [
        'an extra top-level key',
        JSON.stringify({ ...good, extra: 1 }),
        'not exactly {schema, team, scope, written, notes}',
      ],
      [
        'a note with an extra key',
        JSON.stringify({ ...good, notes: [{ ...first, extra: 1 }] }),
        'notes[0] is not exactly {id, kind, key, text, evidence, author, at, origin}',
      ],
      [
        'a note missing origin',
        JSON.stringify({ ...good, notes: [{ ...first, origin: undefined }] }),
        'notes[0] is not exactly {id, kind, key, text, evidence, author, at, origin}',
      ],
      ['non-JSON', '{', 'not JSON (SyntaxError)'],
      [
        'a note whose text is not a string',
        JSON.stringify({ ...good, notes: [{ ...first, text: 7 }] }),
        'notes[0] has a field of the wrong type',
      ],
      [
        'a note whose origin channel is not a string',
        JSON.stringify({ ...good, notes: [{ ...first, origin: { channel: 1, conversation: 'm1' } }] }),
        'notes[0].origin is not exactly {channel, conversation}',
      ],
      ['another schema', JSON.stringify({ ...good, schema: 2 }), 'not schema 1 of team t1, scope server'],
      ["another team's file", JSON.stringify({ ...good, team: 't2' }), 'not schema 1 of team t1, scope server'],
      ['notes that are not a list', JSON.stringify({ ...good, notes: {} }), 'notes is not a list'],
      [
        'written below its notes',
        JSON.stringify({ ...good, written: 0 }),
        'written is not a whole number of at least its notes',
      ],
      [
        'written a fraction',
        JSON.stringify({ ...good, written: 1.5 }),
        'written is not a whole number of at least its notes',
      ],
    ])(
      '%s makes a read throw TeamNotesCorrupt, naming the path, the rule and the team reset',
      async (_, content, detail) => {
        const fs = new MemoryStateFs();
        fs.files.set(path, Buffer.from(content));
        const { store } = memoryStore(fs);
        const error = await store
          .read('t1', { scopes: ['server'], kinds: ['fact'], channel: 'main', user: 'alice', limit: 20 })
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(TeamNotesCorrupt);
        expect((error as Error).message).toBe(
          `team notes are corrupt: ${path}: ${detail}; remove them with asha --reset-state notes=t1`,
        );
      },
    );

    it('a user file whose channel is not a string makes a read throw TeamNotesCorrupt naming it', async () => {
      const fs = new MemoryStateFs();
      const userPath = `/s/teams/t1/notes/user/main/${key('main', 'alice')}.json`;
      fs.files.set(
        userPath,
        Buffer.from(
          JSON.stringify({ schema: 1, team: 't1', scope: 'user', channel: 7, user: 'alice', written: 0, notes: [] }),
        ),
      );
      const { store } = memoryStore(fs);
      await expect(
        store.read('t1', { scopes: ['user'], kinds: ['pref'], channel: 'main', user: 'alice', limit: 20 }),
      ).rejects.toThrow(
        `team notes are corrupt: ${userPath}: its channel and user are not strings; remove them with asha --reset-state notes=t1`,
      );
    });

    it('the good file reads', async () => {
      const fs = new MemoryStateFs();
      fs.files.set(path, Buffer.from(JSON.stringify(good)));
      const { store } = memoryStore(fs);
      expect(
        await store.read('t1', { scopes: ['server'], kinds: ['fact'], channel: 'main', user: 'alice', limit: 20 }),
      ).toEqual([{ ...first, scope: 'server' }]);
    });
  });

  describe('eviction (A11)', () => {
    it('500 notes then one more: 500 kept, the first gone, evicted 1, one team_notes.evicted line naming it', async () => {
      const { store, logger, fs } = memoryStore();
      const ids: string[] = [];
      for (let i = 0; i < 500; i++) {
        const written = await store.write(note({ key: `k${String(i)}` }));
        if (!written.ok) throw new Error('refused');
        expect(written.evicted).toBe(0);
        ids.push(written.note.id);
      }
      const last = await store.write(note({ key: 'k500' }));
      if (!last.ok) throw new Error('refused');
      expect(last.evicted).toBe(1);
      const file = JSON.parse(
        String((fs as MemoryStateFs).files.get(`/s/teams/t1/notes/user/main/${key('main', 'alice')}.json`)),
      ) as {
        written: number;
        notes: { id: string }[];
      };
      expect(file.written).toBe(501);
      expect(file.notes.map((n) => n.id)).toEqual([...ids.slice(1), last.note.id]);
      // Every line in order: a write's each, and the last write's eviction before its own line.
      expect(logger.entries.map((e) => e.event)).toEqual([
        ...Array.from({ length: 500 }, () => 'team_notes.written'),
        'team_notes.evicted',
        'team_notes.written',
      ]);
      expect(logger.entries.filter((e) => e.event === 'team_notes.evicted')).toEqual([
        {
          level: 'info',
          event: 'team_notes.evicted',
          fields: {
            team: 't1',
            scope: 'user',
            channel: 'main',
            user: 'alice',
            id: ids[0],
            kind: 'pref',
            key: 'k0',
            at: '2026-12-07T00:00:00.000Z',
          },
        },
      ]);
    });

    it('299-code-unit texts of é: the file is at most 262,144 bytes after every write, the oldest evicted first, each logged', async () => {
      const { store, logger, fs } = memoryStore();
      const path = `/s/teams/t1/notes/user/main/${key('main', 'alice')}.json`;
      const ids: string[] = [];
      let evicted = 0;
      for (let i = 0; i < 400; i++) {
        const written = await store.write(note({ key: `k${String(i)}`, text: 'é'.repeat(299) }));
        if (!written.ok) throw new Error('refused');
        ids.push(written.note.id);
        evicted += written.evicted;
        expect((fs as MemoryStateFs).files.get(path)?.byteLength ?? 0).toBeLessThanOrEqual(262_144);
      }
      const file = JSON.parse(String((fs as MemoryStateFs).files.get(path))) as { notes: { id: string }[] };
      // A note of k100 to k399 is 767 bytes of JSON and its comma, k59 to k99 one fewer, and the file's head 97: 341
      // fit in 262,144, so 59 went, oldest first.
      expect([evicted, file.notes.length]).toEqual([59, 341]);
      expect(file.notes.map((n) => n.id)).toEqual(ids.slice(59));
      expect(logger.entries.filter((e) => e.event === 'team_notes.evicted').map((e) => e.fields['id'])).toEqual(
        ids.slice(0, 59),
      );
      // 400 written lines and 59 evicted, nothing else.
      expect(
        logger.entries.filter((e) => e.event !== 'team_notes.evicted' && e.event !== 'team_notes.written'),
      ).toEqual([]);
      expect(logger.entries.filter((e) => e.event === 'team_notes.written')).toHaveLength(400);
    });
  });

  describe('256 users (A12)', () => {
    const users = (n: number): string[] => Array.from({ length: n }, (_, i) => `user-${String(i + 1)}`);

    it("a 257th user is refused notes_full, nothing written, one team_notes.full line; an existing user's write succeeds", async () => {
      const { store, logger, fs } = memoryStore();
      for (const user of users(256)) expect((await store.write(note({ user }))).ok).toBe(true);
      const files = () =>
        [...(fs as MemoryStateFs).files.keys()].filter((f) => f.startsWith('/s/teams/t1/notes/user/'));
      const before = (fs as MemoryStateFs).calls.length;
      expect(await store.write(note({ user: 'user-257' }))).toEqual({ ok: false, reason: 'notes_full' });
      expect(files()).toHaveLength(256);
      expect((fs as MemoryStateFs).calls.slice(before)).toEqual([]);
      // 256 written lines, then the one full line: nothing else.
      expect(logger.entries.map((e) => e.event)).toEqual([
        ...Array.from({ length: 256 }, () => 'team_notes.written'),
        'team_notes.full',
      ]);
      expect(logger.entries.at(-1)).toEqual({
        level: 'warn',
        event: 'team_notes.full',
        fields: { team: 't1', users: 256 },
      });
      expect((await store.write(note({ user: 'user-1' }))).ok).toBe(true);
      // A user on another channel is another user (R1): the cap counts every channel.
      expect(await store.write(note({ user: 'user-1', origin: { channel: 'lab', conversation: 'm9' } }))).toEqual({
        ok: false,
        reason: 'notes_full',
      });
    });

    it('two concurrent first writes for new users at 255 files: one succeeds, one notes_full, 256 files', async () => {
      const { store, fs } = memoryStore();
      for (const user of users(255)) await store.write(note({ user }));
      const both = await Promise.all([
        store.write(note({ user: 'user-900' })),
        store.write(note({ user: 'user-901' })),
      ]);
      expect(both.map((w) => w.ok)).toEqual([true, false]);
      expect(
        [...(fs as MemoryStateFs).files.keys()].filter((f) => f.startsWith('/s/teams/t1/notes/user/')),
      ).toHaveLength(256);
    });
  });

  describe('serialised writes (A14)', () => {
    it('20 concurrent writes of the same text to one file: 20 notes, 20 distinct ids, in call order, written 20', async () => {
      const fixed = (): Date => new Date(T0);
      const { store, fs } = memoryStore(new MemoryStateFs(), fixed);
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          store.write(note({ origin: { channel: 'main', conversation: `c${String(i)}` } })),
        ),
      );
      const file = JSON.parse(
        String((fs as MemoryStateFs).files.get(`/s/teams/t1/notes/user/main/${key('main', 'alice')}.json`)),
      ) as {
        written: number;
        notes: { id: string; origin: { conversation: string } }[];
      };
      expect(file.written).toBe(20);
      expect(file.notes.map((n) => n.origin.conversation)).toEqual(
        Array.from({ length: 20 }, (_, i) => `c${String(i)}`),
      );
      expect(new Set(file.notes.map((n) => n.id)).size).toBe(20);
      expect(results.map((r) => (r.ok ? r.note.id : ''))).toEqual(file.notes.map((n) => n.id));
    });

    it("a replace that rejects before its rename answers that error, the file's content unchanged", async () => {
      const home = await realHome();
      const fs = new SpyFs(home, nodeStateFs);
      const store = new TeamNotesStore({
        guard: outsideGitTree,
        dir: join(home, 'state'),
        fs,
        clock: ticking(),
        logger: new RecordingLogger(),
      });
      await store.write(SERVER);
      const path = join(home, 'state/teams/t1/notes/server.json');
      const before = await readFile(path, 'utf8');
      fs.faults.push({ op: 'replace', path: 'server.json' });
      await expect(store.write(SERVER)).rejects.toThrow(new InjectedFault({ op: 'replace', path: 'server.json' }));
      expect(await readFile(path, 'utf8')).toBe(before);
    });

    it('a ReplacedNotSynced rejection, after the rename, is answered as a failure with the new content in place', async () => {
      const home = await realHome();
      const fs = new SpyFs(home, nodeStateFs);
      const store = new TeamNotesStore({
        guard: outsideGitTree,
        dir: join(home, 'state'),
        fs,
        clock: ticking(),
        logger: new RecordingLogger(),
      });
      await store.write(SERVER);
      fs.faults.push({ op: 'replaceUnsynced', path: 'server.json' });
      await expect(store.write(SERVER)).rejects.toBeInstanceOf(ReplacedNotSynced);
      const file = JSON.parse(await readFile(join(home, 'state/teams/t1/notes/server.json'), 'utf8')) as {
        written: number;
      };
      expect(file.written).toBe(2);
    });
  });

  it('survives a restart: a new store over the same folder reads the note byte-identical (A15)', async () => {
    const home = await realHome();
    const dir = join(home, 'state');
    const first = new TeamNotesStore({
      guard: outsideGitTree,
      dir,
      fs: nodeStateFs,
      clock: ticking(),
      logger: new RecordingLogger(),
    });
    const written = await first.write(SERVER);
    if (!written.ok) throw new Error('refused');
    const second = new TeamNotesStore({
      guard: outsideGitTree,
      dir,
      fs: nodeStateFs,
      clock: ticking(),
      logger: new RecordingLogger(),
    });
    const read = await second.read('t1', {
      scopes: ['server'],
      kinds: ['fact'],
      channel: 'lab',
      user: 'bob',
      limit: 20,
    });
    expect(JSON.stringify(read)).toBe(JSON.stringify([written.note]));
  });

  it('start-up cleanup: a .tmp under notes/ and one under user/main/ removed, each logged, the notes files untouched (A15b)', async () => {
    const fs = new MemoryStateFs();
    const { store, logger } = memoryStore(fs);
    await store.write(SERVER);
    await store.write(note());
    const kept = new Map(fs.files);
    fs.files.set('/s/teams/t1/notes/.server.json.123.abcd.tmp', Buffer.from('{'));
    fs.files.set(`/s/teams/t1/notes/user/main/.${key('main', 'alice')}.json.123.abcd.tmp`, Buffer.from('{'));
    await store.cleanupAtStart();
    expect(fs.files).toEqual(kept);
    expect(logger.entries.slice(2)).toEqual([
      {
        level: 'warn',
        event: 'state.orphan_removed',
        fields: { kind: 'team', identity: 't1', file: '.server.json.123.abcd.tmp' },
      },
      {
        level: 'warn',
        event: 'state.orphan_removed',
        fields: { kind: 'team', identity: 't1/user/main', file: `.${key('main', 'alice')}.json.123.abcd.tmp` },
      },
    ]);
  });

  it("git tree: wired to saved state's guard, every operation refuses StateInsideGitTree before touching a file (agent-persistence R2)", async () => {
    const fs = new MemoryStateFs();
    const asked: string[] = [];
    const logger = new RecordingLogger();
    const notes: TeamNotesStore = new TeamNotesStore({
      dir: '/s',
      fs,
      clock: ticking(),
      logger,
      guard: () => state.guard(),
    });
    const state: StateStore = new StateStore({
      dir: '/s',
      fs,
      logger,
      clock: ticking(),
      insideGitTree: (path) => {
        asked.push(path);
        return Promise.resolve(true);
      },
      notes,
    });
    const refused = new StateInsideGitTree('/s');
    const query = { scopes: ['server', 'user'] as const, kinds: ['fact'], channel: 'main', user: 'alice', limit: 20 };
    await expect(notes.write(SERVER)).rejects.toEqual(refused);
    await expect(notes.read('t1', query)).rejects.toEqual(refused);
    await expect(notes.list()).rejects.toEqual(refused);
    await expect(notes.listNotes('t1', {})).rejects.toEqual(refused);
    await expect(notes.remove({ team: 't1' })).rejects.toEqual(refused);
    await expect(notes.cleanupAtStart()).rejects.toEqual(refused);
    expect(asked).toEqual(['/s']);
    expect([...fs.files.keys()]).toEqual([]);
    expect(logger.entries).toEqual([]);
  });

  describe('listing what is on disk (R15, R17)', () => {
    it("list: a good file's notes; a corrupt user file, a stray channel entry and a stray folder unreadable with their bytes, savedAt unknown", async () => {
      const home = await realHome();
      const dir = join(home, 'state');
      const store = new TeamNotesStore({
        guard: outsideGitTree,
        dir,
        fs: nodeStateFs,
        clock: ticking(),
        logger: new RecordingLogger(),
      });
      await store.write(SERVER);
      const notesDir = join(dir, 'teams/t1/notes');
      await mkdir(join(notesDir, 'user/main'), { recursive: true });
      await writeFile(join(notesDir, `user/main/${key('main', 'bob')}.json`), '{');
      await mkdir(join(notesDir, 'junk/deeper'), { recursive: true });
      await writeFile(join(notesDir, 'junk/a'), 'abc');
      await writeFile(join(notesDir, 'junk/deeper/b'), 'defgh');
      await writeFile(join(notesDir, 'user/Bad'), 'xy');
      const server = (await stat(join(notesDir, 'server.json'))).size;
      expect(await store.list()).toEqual([
        {
          kind: 'team',
          identity: 't1/junk',
          asset: 'unreadable',
          bytes: 8,
          savedAt: 'unknown',
          full: false,
          tainted: false,
        },
        {
          kind: 'team',
          identity: 't1/server',
          asset: 'notes',
          bytes: server,
          savedAt: '2026-12-07T00:00:00.000Z',
          full: false,
          tainted: false,
        },
        {
          kind: 'team',
          identity: 't1/user/Bad',
          asset: 'unreadable',
          bytes: 2,
          savedAt: 'unknown',
          full: false,
          tainted: false,
        },
        {
          kind: 'team',
          identity: `t1/user/main/${key('main', 'bob')}`,
          asset: 'unreadable',
          bytes: 1,
          savedAt: 'unknown',
          full: false,
          tainted: false,
        },
      ]);
    });

    it('listNotes narrowed to a user with no file: no notes, no files, no bytes', async () => {
      const { store } = memoryStore();
      await store.write(SERVER);
      expect(await store.listNotes('t1', { channel: 'main', user: 'carol' })).toEqual({
        notes: [],
        files: 0,
        bytes: 0,
      });
    });

    it('start-up cleanup: a symbolic link under teams/ is StateStoreCorrupt naming it, and nothing is removed', async () => {
      const home = await realHome();
      const dir = join(home, 'state');
      const store = new TeamNotesStore({
        guard: outsideGitTree,
        dir,
        fs: nodeStateFs,
        clock: ticking(),
        logger: new RecordingLogger(),
      });
      await store.write(SERVER);
      const link = join(dir, 'teams/t1/notes/elsewhere');
      await symlink('/tmp', link);
      // After the link in the walk's order (elsewhere < user): the refusal comes before any removal.
      await mkdir(join(dir, 'teams/t1/notes/user/main'), { recursive: true });
      const tmp = join(dir, 'teams/t1/notes/user/main/.0123456789abcdef.json.9.abcd.tmp');
      await writeFile(tmp, '{');
      await expect(store.cleanupAtStart()).rejects.toEqual(
        new StateStoreCorrupt(link, 'a symbolic link: the store holds only directories and regular files'),
      );
      expect((await readdir(join(dir, 'teams/t1/notes'))).sort(byCodeUnit)).toEqual([
        'elsewhere',
        'server.json',
        'user',
      ]);
      expect(await readFile(tmp, 'utf8')).toBe('{');
    });
  });

  it('removal waits for a write: a held write, then a removal of the same file, runs after the rename, and no file is left (A19b)', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inReplace = new Promise<void>((resolve) => (entered = resolve));
    class HeldFs extends MemoryStateFs {
      override async replaceFile(path: string, content: string): Promise<void> {
        entered();
        await held;
        await super.replaceFile(path, content);
      }
    }
    const fs = new HeldFs();
    const { store } = memoryStore(fs);
    const writing = store.write(note());
    const removing = store.remove({ channel: 'main', user: 'alice' });
    // The write is inside its replace; one turn of the event loop lets the removal run as far as it can unheld.
    await inReplace;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fs.calls.filter((c) => c.startsWith('remove') || c.startsWith('replace'))).toEqual([]);
    release();
    const [written, removed] = await Promise.all([writing, removing]);
    expect(written.ok).toBe(true);
    const path = `/s/teams/t1/notes/user/main/${key('main', 'alice')}.json`;
    expect(fs.calls.filter((c) => c.startsWith('remove') || c.startsWith('replace'))).toEqual([
      `replace ${path}`,
      `remove ${path}`,
    ]);
    expect(removed.map((r) => [r.identity, r.notes])).toEqual([[`t1/user/main/${key('main', 'alice')}`, 1]]);
    expect(fs.files.has(path)).toBe(false);
  });
});
