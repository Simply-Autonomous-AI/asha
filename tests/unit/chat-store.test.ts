// Chat's store and live replies (docs/plans/chat.md; part 3 tasks, 1.6 and 1.7, T5b; R126 O2, O8): one database file a
// person in the persisted folder, a working copy of it in a temporary folder, each person's rows apart from every other's,
// the limits of a person's file and of the folder, the flush that writes a whole copy and renames it over the old one, and
// the map of the replies being written.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { ASSET_BOUNDS } from '../../src/daemon/state/store.js';
import { API_CALL_MAX_MS } from '../../src/shared/protocol.js';
import { Live } from '../../images/chat/src/live.js';
import {
  BadCursor,
  ChatDeleted,
  FolderFull,
  StoreDamaged,
  StoreFull,
  fileOf,
  openStore,
  type Begun,
  type Store,
  type StoreOptions,
} from '../../images/chat/src/store.js';
import {
  CUT_MARK,
  FOLDER_BYTES,
  LEEWAY_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_PAGE_BYTES,
  MAX_PEOPLE,
  MAX_TITLE_CHARS,
  OWNER_FILE_BYTES,
  REFIT_MESSAGE_BYTES,
  SHARED_FILE_BYTES,
  jsonBytes,
  textOf,
  type Message,
  type Part,
  type Read,
  type Search,
  type Source,
} from '../../images/chat/src/types.js';
import { limitOf, openWorld, world } from '../../images/chat/src/world.js';
import { usageEvent } from '../../images/chat/src/feed.js';

const REPO = resolve(import.meta.dirname, '..', '..');
const ALICE = 'alice';
const BOB = 'bob';
/** A shared person's daemon user: `c` and 31 hex characters (src/shared/shared-user.ts). */
const SHARED = `c${'0'.repeat(31)}`;
/** A user whose rows are planted by hand in another person's file: the store must never return or touch them. */
const MALLORY = 'mallory';
const T0 = Date.parse('2026-12-16T10:00:00.000Z');
/** The `n`th second after T0. */
const at = (n: number): Date => new Date(T0 + n * 1000);
/** Every message field T18 gives `finish`, empty. */
const NONE = { sources: [] as Source[], searches: [] as Search[], reads: [] as Read[] };
const text = (words: string): Part[] => [{ kind: 'text', text: words }];

interface LogLine {
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

/** A persisted folder and a temporary folder of their own, and what the store logged. */
interface Place {
  readonly folder: string;
  readonly temp: string;
  readonly logged: LogLine[];
}

function place(): Place {
  const root = mkdtempSync(join(tmpdir(), 'chat-store-'));
  const folder = join(root, 'workspace');
  const temp = join(root, 'temp');
  mkdirSync(folder);
  mkdirSync(temp);
  return { folder, temp, logged: [] };
}

const opened: Store[] = [];
afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

/** A store over `where`: the owner's limit for every person unless `options` says otherwise. */
function storeAt(where: Place, options: Partial<StoreOptions> = {}): Store {
  const store = openStore({
    folder: where.folder,
    temp: where.temp,
    limitOf: () => OWNER_FILE_BYTES,
    log: (event, fields) => where.logged.push({ event, fields }),
    ...options,
  });
  opened.push(store);
  return store;
}

/** A store closed by the test itself (a restart): it is no longer closed after the test. */
function closeNow(store: Store): void {
  store.close();
  opened.splice(opened.indexOf(store), 1);
}

/** `begin` with ids made from the key: the person's row `u-<key>`, the reply `r-<key>`. */
function begin(store: Store, user: string, chat: string, key: string, words: string, now = at(0)): Begun {
  return store.begin(user, chat, key, `conv-${key}`, words, now, { user: `u-${key}`, reply: `r-${key}` });
}

/** A begin that must give rows. */
function begun(result: Begun): Extract<Begun, { reply: Message }> {
  if (typeof result === 'string' || !('reply' in result)) throw new Error(`begin gave ${JSON.stringify(result)}`);
  return result;
}

/** One whole exchange: the person's words and a finished reply. */
function exchange(
  store: Store,
  user: string,
  chat: string,
  key: string,
  words: string,
  reply: string,
  now = at(0),
): void {
  begun(begin(store, user, chat, key, words, now));
  store.finish(user, chat, `r-${key}`, 'done', { parts: text(reply), ...NONE }, now);
}

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
const filesIn = (folder: string): string[] => readdirSync(folder).toSorted(byCodeUnit);

/** A person's file in the persisted folder. */
const fileFor = (where: Place, user: string): string => join(where.folder, fileOf(user));

/** Rows of a database file read directly, by a reader that is not the store. */
function rowsOf(path: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

/** Runs `sql` on a database file directly, as a person who reached the file would. */
function plant(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

/**
 * A file of `size` bytes that holds none on the disk: the store only stats a file it has not opened, so its bytes are never
 * read, and writing megabytes of them made a test wait on a busy disk.
 */
function plantSized(path: string, size: number): void {
  writeFileSync(path, '');
  truncateSync(path, size);
}

/** A file of `size` bytes named as a person's file whose user nobody knows: the store lists it and never opens it. */
function plantPerson(folder: string, index: number, size: number): void {
  plantSized(join(folder, `u-${index.toString(16).padStart(32, '0')}.db`), size);
}

/**
 * A backup that writes a snapshot of the database `chunk` bytes at a time (a page of the store's files by default) and calls
 * `between` after each, the last included: a yield at which a write, a flush or a copier may come.
 */
function pagedBackup(
  between: (path: string) => Promise<void> | void,
  chunk = 1024,
): NonNullable<StoreOptions['backup']> {
  return async (source, path) => {
    // The database as it is when the backup begins, taken whole by node:sqlite, then written out a chunk at a time.
    const snapshot = join(mkdtempSync(join(tmpdir(), 'chat-snapshot-')), 'snapshot.db');
    await sqliteBackup(source, snapshot);
    const bytes = readFileSync(snapshot);
    rmSync(snapshot);
    const handle = await openFile(path, 'w');
    try {
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        await handle.write(bytes, offset, Math.min(chunk, bytes.length - offset), offset);
        await between(path);
      }
    } finally {
      await handle.close();
    }
  };
}

/** Whether a database file opens and checks whole, and the ids of its messages. */
function wholeAt(path: string): { readonly ok: boolean; readonly ids: string[] } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const check = db.prepare('PRAGMA quick_check').all();
    const ids = db
      .prepare('SELECT id FROM messages ORDER BY chat, seq')
      .all()
      .map((row) => String(row['id']));
    return { ok: check.length === 1 && check[0]?.['quick_check'] === 'ok', ids };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------------

describe('Chat store: each person apart', () => {
  it("two people's chats are apart, and a planted row of another user in a file is never returned", async () => {
    const where = place();
    const first = storeAt(where);
    exchange(first, ALICE, 'c1', 'k1', 'alice asks about tides', 'alice hears of the moon');
    exchange(first, BOB, 'c1', 'k1', 'bob asks about bread', 'bob hears of yeast');
    await first.flush(ALICE);
    await first.flush(BOB);
    closeNow(first);
    // Each person's words are in their own file only.
    const aliceFile = readFileSync(fileFor(where, ALICE), 'latin1');
    const bobFile = readFileSync(fileFor(where, BOB), 'latin1');
    expect([aliceFile.includes('alice asks'), aliceFile.includes('bob asks')]).toEqual([true, false]);
    expect([bobFile.includes('bob asks'), bobFile.includes('alice asks')]).toEqual([true, false]);

    // Rows of another user planted in Alice's file: her chat id, a chat of their own, a tombstone, a key and an answering reply.
    plant(
      fileFor(where, ALICE),
      [
        `INSERT INTO chats VALUES ('${MALLORY}', 'c1', 'planted', 1, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 1);`,
        `INSERT INTO chats VALUES ('${MALLORY}', 'c9', 'planted nine', 1, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 0);`,
        `INSERT INTO messages VALUES ('${MALLORY}', 'c1', 7, 'm-7', 'user', '[{"kind":"text","text":"planted words"}]', 'done', '2027-01-01T00:00:00.000Z', 'k2', NULL, 0, '[]', '[]', '[]');`,
        `INSERT INTO messages VALUES ('${MALLORY}', 'c1', 8, 'm-8', 'assistant', '[]', 'answering', '2027-01-01T00:00:00.000Z', NULL, NULL, 0, '[]', '[]', '[]');`,
        `INSERT INTO messages VALUES ('${MALLORY}', 'c9', 1, 'm-9', 'assistant', '[]', 'answering', '2027-01-01T00:00:00.000Z', NULL, NULL, 0, '[]', '[]', '[]');`,
        `INSERT INTO deleted VALUES ('${MALLORY}', 'c2', '2027-01-01T00:00:00.000Z');`,
      ].join('\n'),
    );
    const planted = (): Record<string, unknown>[] => [
      ...rowsOf(fileFor(where, ALICE), `SELECT * FROM chats WHERE user = '${MALLORY}' ORDER BY id`),
      ...rowsOf(fileFor(where, ALICE), `SELECT * FROM messages WHERE user = '${MALLORY}' ORDER BY chat, seq`),
      ...rowsOf(fileFor(where, ALICE), `SELECT * FROM deleted WHERE user = '${MALLORY}'`),
    ];
    const before = planted();
    expect(before).toHaveLength(6);

    const store = storeAt(where);
    const list = store.sessions(ALICE, undefined, 50);
    expect(list.sessions.map((s) => [s.id, s.title, s.messages, s.answering, s.olderLeftOut])).toEqual([
      ['c1', 'alice asks about tides', 2, false, false],
    ]);
    expect(store.session(ALICE, 'c9')).toBeUndefined();
    expect(store.page(ALICE, 'c9', undefined, 50)).toBeUndefined();
    expect(store.thread(ALICE, 'c9')).toEqual([]);
    expect(store.thread(ALICE, 'c1').map((m) => [m.seq, m.id, textOf(m.parts)])).toEqual([
      [1, 'u-k1', 'alice asks about tides'],
      [2, 'r-k1', 'alice hears of the moon'],
    ]);
    expect(store.page(ALICE, 'c1', undefined, 50)?.messages.map((m) => m.id)).toEqual(['r-k1', 'u-k1']);
    // Another user's reply is not Alice's to change, though its chat id is hers.
    expect(() => {
      store.update(ALICE, 'c1', 'm-8', { parts: text('taken') });
    }).toThrow();
    expect(() => store.finish(ALICE, 'c1', 'm-8', 'done', { parts: text('taken'), ...NONE }, at(1))).toThrow();
    expect(() => store.restart(ALICE, 'c1', 'k2', 'r-new', at(1))).toThrow();
    // Their key is no duplicate of hers, their tombstone does not refuse her, and her numbering is her own.
    const next = begun(begin(store, ALICE, 'c1', 'k2', 'alice again', at(2)));
    expect([next.user.seq, next.reply.seq, next.session.messages]).toEqual([3, 4, 4]);
    store.finish(ALICE, 'c1', 'r-k2', 'done', { parts: text('again'), ...NONE }, at(2));
    expect(begun(begin(store, ALICE, 'c2', 'k3', 'alice in two', at(3))).user.seq).toBe(1);
    store.finish(ALICE, 'c2', 'r-k3', 'done', { parts: text('two'), ...NONE }, at(3));
    expect(store.rename(ALICE, 'c1', 'renamed by alice', at(4))?.title).toBe('renamed by alice');
    expect(store.remove(ALICE, 'c1', at(5))).toBe('removed');
    expect(store.remove(ALICE, 'c9', at(5))).toBe('absent');
    expect(store.sessions(ALICE, undefined, 50).sessions.map((s) => s.id)).toEqual(['c2']);
    // Bob's chat of the same id is untouched by all of it.
    expect(store.thread(BOB, 'c1').map((m) => textOf(m.parts))).toEqual(['bob asks about bread', 'bob hears of yeast']);
    await store.flush(ALICE);
    closeNow(store);
    // Nothing of the planted rows changed, though Alice's file was opened, written, renamed in and flushed.
    expect(planted()).toEqual(before);
  });
});

describe('Chat store: begin, restart, update, finish', () => {
  it('begin writes both rows or neither', async () => {
    const where = place();
    const first = storeAt(where);
    exchange(first, ALICE, 'c1', 'k1', 'first words', 'first reply');
    await first.flush(ALICE);
    closeNow(first);
    // A crash between the two writes, planted: the reply's insert fails after the person's row went in.
    plant(
      fileFor(where, ALICE),
      "CREATE TRIGGER planted BEFORE INSERT ON messages WHEN NEW.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'planted crash'); END;",
    );
    const store = storeAt(where);
    expect(() => begin(store, ALICE, 'c1', 'k2', 'second words', at(1))).toThrow('planted crash');
    expect(() => begin(store, ALICE, 'c2', 'k3', 'a new chat', at(1))).toThrow('planted crash');
    expect(store.thread(ALICE, 'c1').map((m) => m.id)).toEqual(['u-k1', 'r-k1']);
    expect(store.session(ALICE, 'c1')?.usedAt).toBe(at(0).toISOString());
    expect(store.session(ALICE, 'c2')).toBeUndefined();
    expect(store.thread(ALICE, 'c2')).toEqual([]);
  });

  it('a repeated key returns the duplicate', () => {
    const store = storeAt(place());
    const first = begun(begin(store, ALICE, 'c1', 'k1', 'once', at(0)));
    expect(first.user).toEqual({
      id: 'u-k1',
      seq: 1,
      role: 'user',
      parts: text('once'),
      state: 'done',
      at: at(0).toISOString(),
      sources: [],
      searches: [],
      reads: [],
      conversation: 'conv-k1',
    });
    expect(first.reply).toEqual({
      id: 'r-k1',
      seq: 2,
      role: 'assistant',
      parts: [],
      state: 'answering',
      at: at(0).toISOString(),
      sources: [],
      searches: [],
      reads: [],
      conversation: 'conv-k1',
    });
    // While it is answering, and after it is done: the reply row, no new row.
    expect(store.begin(ALICE, 'c1', 'k1', 'conv-k1', 'once', at(1), { user: 'u-x', reply: 'r-x' })).toEqual({
      duplicate: first.reply,
    });
    const done = store.finish(ALICE, 'c1', 'r-k1', 'done', { parts: text('the answer'), ...NONE }, at(2));
    expect(store.begin(ALICE, 'c1', 'k1', 'conv-k1', 'once', at(3), { user: 'u-y', reply: 'r-y' })).toEqual({
      duplicate: done.message,
    });
    expect(store.thread(ALICE, 'c1').map((m) => m.id)).toEqual(['u-k1', 'r-k1']);
    expect(store.session(ALICE, 'c1')?.usedAt).toBe(at(2).toISOString());
  });

  it('restart replaces an interrupted reply and keeps the user row', async () => {
    const where = place();
    const first = storeAt(where);
    const rows = begun(begin(first, ALICE, 'c1', 'k1', 'ask once', at(0)));
    first.update(ALICE, 'c1', 'r-k1', { parts: text('half an ans') });
    await first.flush(ALICE);
    closeNow(first);

    const store = storeAt(where);
    const again = store.begin(ALICE, 'c1', 'k1', 'conv-k1', 'ask once', at(5), { user: 'u-2', reply: 'r-2' });
    expect(again).toEqual({
      duplicate: { ...rows.reply, parts: text('half an ans'), state: 'failed', interrupted: true },
    });
    // A key never sent is not restarted.
    expect(() => store.restart(ALICE, 'c1', 'nokey', 'r-3', at(6))).toThrow();
    const fresh = store.restart(ALICE, 'c1', 'k1', 'r-3', at(6));
    expect(fresh).toEqual({
      id: 'r-3',
      seq: 2,
      role: 'assistant',
      parts: [],
      state: 'answering',
      at: at(6).toISOString(),
      sources: [],
      searches: [],
      reads: [],
      conversation: 'conv-k1',
    });
    expect(store.thread(ALICE, 'c1')).toEqual([rows.user, fresh]);
    expect(store.session(ALICE, 'c1')).toMatchObject({ messages: 2, answering: true, usedAt: at(6).toISOString() });
    // Restarted once, it is no longer interrupted: a second restart is refused.
    expect(() => store.restart(ALICE, 'c1', 'k1', 'r-4', at(7))).toThrow();
    store.finish(ALICE, 'c1', 'r-3', 'done', { parts: text('whole answer'), ...NONE }, at(8));
    expect(() => store.restart(ALICE, 'c1', 'k1', 'r-4', at(9))).toThrow();
  });

  it('open marks answering rows interrupted once', async () => {
    const where = place();
    const first = storeAt(where);
    begun(begin(first, ALICE, 'c1', 'k1', 'one', at(0)));
    exchange(first, ALICE, 'c1', 'k2', 'two', 'answered', at(1));
    await first.flush(ALICE);
    closeNow(first);

    const store = storeAt(where);
    expect(store.thread(ALICE, 'c1').map((m) => [m.id, m.state, m.interrupted])).toEqual([
      ['u-k1', 'done', undefined],
      ['r-k1', 'failed', true],
      ['u-k2', 'done', undefined],
      ['r-k2', 'done', undefined],
    ]);
    // A reply begun in this process stays answering whatever is read, written or flushed after it.
    begun(begin(store, ALICE, 'c1', 'k3', 'three', at(2)));
    store.sessions(ALICE, undefined, 50);
    store.usage(ALICE);
    await store.flush(ALICE);
    store.page(ALICE, 'c1', undefined, 50);
    exchange(store, ALICE, 'c2', 'k4', 'four', 'four answered', at(3));
    expect(store.thread(ALICE, 'c1').map((m) => [m.id, m.state])).toEqual([
      ['u-k1', 'done'],
      ['r-k1', 'failed'],
      ['u-k2', 'done'],
      ['r-k2', 'done'],
      ['u-k3', 'done'],
      ['r-k3', 'answering'],
    ]);
    expect(store.session(ALICE, 'c1')?.answering).toBe(true);
  });

  it('update changes only the answering reply, and only the fields given', () => {
    const store = storeAt(place());
    begun(begin(store, ALICE, 'c1', 'k1', 'ask', at(0)));
    const search: Search = { query: 'tides', at: at(1).toISOString(), ok: true, results: 5, sites: 3 };
    store.update(ALICE, 'c1', 'r-k1', { searches: [search] });
    store.update(ALICE, 'c1', 'r-k1', { parts: text('so far') });
    expect(store.thread(ALICE, 'c1')[1]).toMatchObject({
      parts: text('so far'),
      searches: [search],
      state: 'answering',
    });
    expect(() => {
      store.update(ALICE, 'c1', 'u-k1', { parts: text('not a reply') });
    }).toThrow();
    store.finish(ALICE, 'c1', 'r-k1', 'stopped', { parts: text('so far'), ...NONE }, at(2));
    expect(() => {
      store.update(ALICE, 'c1', 'r-k1', { parts: text('after the end') });
    }).toThrow();
    expect(() => store.finish(ALICE, 'c1', 'r-k1', 'done', { parts: [], ...NONE }, at(3))).toThrow();
  });

  it('finish re-fits parts when the message is over 60,000 bytes and the result is at most 60,000', () => {
    const store = storeAt(place());
    const sources: Source[] = Array.from({ length: 8 }, (_, i) => ({
      n: i + 1,
      title: 't'.repeat(200),
      url: `https://example.com/${'p'.repeat(1000)}${String(i)}`,
      excerpt: 'e'.repeat(280),
    }));
    const fields = { sources, searches: [], reads: [] };
    begun(begin(store, ALICE, 'c1', 'k1', 'ask', at(0)));
    // Parts over what fitParts gives a reply, as a caller that did not fit them would pass: the message is over 60,000.
    const parts = [
      { kind: 'text', text: 'a'.repeat(30_000) },
      { kind: 'text', text: 'b'.repeat(30_000) },
    ];
    const { message } = store.finish(ALICE, 'c1', 'r-k1', 'done', { parts, ...fields }, at(1));
    const size = jsonBytes(message);
    expect(size).toBeLessThanOrEqual(REFIT_MESSAGE_BYTES);
    expect(size).toBeGreaterThan(REFIT_MESSAGE_BYTES - 40);
    expect(message.parts).toHaveLength(2);
    expect(message.parts[0]).toEqual(parts[0]);
    expect(message.parts[1]?.text?.endsWith(CUT_MARK)).toBe(true);
    expect(message.sources).toEqual(sources);
    expect(store.thread(ALICE, 'c1')[1]).toEqual(message);

    // A message of exactly 60,000 bytes is kept as it is.
    begun(begin(store, ALICE, 'c1', 'k2', 'ask again', at(2)));
    const probe = { ...message, id: 'r-k2', seq: 4, at: at(3).toISOString(), parts: [{ kind: 'text', text: '' }] };
    const room = REFIT_MESSAGE_BYTES - jsonBytes(probe);
    const exact = [{ kind: 'text', text: 'c'.repeat(room) }];
    const kept = store.finish(ALICE, 'c1', 'r-k2', 'done', { parts: exact, ...fields }, at(3)).message;
    expect(jsonBytes(kept)).toBe(REFIT_MESSAGE_BYTES);
    expect(kept.parts).toEqual(exact);
    // One byte more is re-fitted.
    begun(begin(store, ALICE, 'c1', 'k3', 'and again', at(4)));
    const over = [{ kind: 'text', text: 'c'.repeat(room + 1) }];
    const cut = store.finish(ALICE, 'c1', 'r-k3', 'done', { parts: over, ...fields }, at(3)).message;
    expect(jsonBytes(cut)).toBeLessThanOrEqual(REFIT_MESSAGE_BYTES);
    expect(cut.parts[0]?.text?.endsWith(CUT_MARK)).toBe(true);
  });

  it('a deleted id is kept without text', async () => {
    const where = place();
    const store = storeAt(where);
    exchange(store, ALICE, 'c1', 'k1', 'words to forget', 'a reply to forget', at(0));
    expect(store.remove(ALICE, 'c1', at(1))).toBe('removed');
    expect(store.remove(ALICE, 'c1', at(2))).toBe('absent');
    expect(store.session(ALICE, 'c1')).toBeUndefined();
    expect(store.page(ALICE, 'c1', undefined, 50)).toBeUndefined();
    expect(store.thread(ALICE, 'c1')).toEqual([]);
    expect(store.rename(ALICE, 'c1', 'back again', at(3))).toBeUndefined();
    // The same key, or another, in the deleted chat: refused, and nothing is written.
    expect(begin(store, ALICE, 'c1', 'k1', 'words to forget', at(4))).toBe('deleted');
    expect(begin(store, ALICE, 'c1', 'k2', 'new words', at(4))).toBe('deleted');
    // Another person may use the same id.
    expect(begun(begin(store, BOB, 'c1', 'k1', 'bob is not refused', at(4))).user.seq).toBe(1);
    await store.flush(ALICE);
    expect(rowsOf(fileFor(where, ALICE), 'SELECT * FROM deleted')).toEqual([
      { user: ALICE, id: 'c1', at: at(1).toISOString() },
    ]);
    expect(rowsOf(fileFor(where, ALICE), 'SELECT COUNT(*) AS n FROM messages')).toEqual([{ n: 0 }]);
    expect(rowsOf(fileFor(where, ALICE), 'SELECT COUNT(*) AS n FROM chats')).toEqual([{ n: 0 }]);
  });

  it('a delete of an id with no chat yet keeps the id for a person who has a file, so a send that waits cannot make the chat; a person with no file gets none (T8 fix round 1, I5, R199)', async () => {
    const where = place();
    const store = storeAt(where);
    // A person with no file: nothing to list and nothing to keep, and no file is made.
    expect(store.remove(ALICE, 'c9', at(0))).toBe('absent');
    expect(begun(begin(store, ALICE, 'c9', 'k0', 'the first word of a chat nobody deleted', at(1))).user.seq).toBe(1);
    // A person with a file: the id of a chat that is not there yet is kept as one that was there.
    exchange(store, BOB, 'c1', 'k1', 'hello', 'hi', at(2));
    expect(store.remove(BOB, 'c9', at(3))).toBe('absent');
    expect(store.session(BOB, 'c9')).toBeUndefined();
    expect(begin(store, BOB, 'c9', 'k9', 'a send that waited in the queue', at(4))).toBe('deleted');
    expect(() => store.create(BOB, 'c9', undefined, at(4))).toThrow(ChatDeleted);
    expect(store.sessions(BOB, undefined, 50).sessions.map((each) => each.id)).toEqual(['c1']);
    // The same id again is still absent, and keeps its first tombstone.
    expect(store.remove(BOB, 'c9', at(5))).toBe('absent');
    await store.flush(BOB);
    expect(rowsOf(fileFor(where, BOB), 'SELECT id, at FROM deleted')).toEqual([{ id: 'c9', at: at(3).toISOString() }]);
    // Another person's id of the same name is her own.
    expect(begun(begin(store, ALICE, 'c1', 'k2', 'alice may use c1', at(6))).user.seq).toBe(1);
  });

  it("a delete of ids that never were keeps a person's newest 500, as one of chats that were, and works at the person's limit", async () => {
    const where = place();
    let limit = OWNER_FILE_BYTES;
    const store = storeAt(where, { limitOf: () => limit });
    exchange(store, ALICE, 'keep', 'k', 'kept', 'x', at(0));
    for (let i = 0; i < 501; i += 1) expect(store.remove(ALICE, `n${String(i)}`, at(i + 1))).toBe('absent');
    // The oldest is dropped, the newest are refused.
    expect(begun(begin(store, ALICE, 'n0', 'k0', 'an old id, used again', at(600))).user.seq).toBe(1);
    expect(begin(store, ALICE, 'n1', 'k1', 'still deleted', at(600))).toBe('deleted');
    expect(begin(store, ALICE, 'n500', 'k500', 'the newest', at(600))).toBe('deleted');
    // At the person's limit an id is still kept: no room is asked for.
    limit = store.usage(ALICE).bytes;
    expect(store.remove(ALICE, 'late', at(700))).toBe('absent');
    expect(begin(store, ALICE, 'late', 'kl', 'refused as deleted, not as full', at(701))).toBe('deleted');
    await store.flush(ALICE);
    expect(rowsOf(fileFor(where, ALICE), `SELECT COUNT(*) AS n FROM deleted WHERE user = '${ALICE}'`)).toEqual([
      { n: 500 },
    ]);
  });

  it("remove keeps a person's newest 500 deleted ids, drops older ones, and works at the person's limit", async () => {
    const where = place();
    const first = storeAt(where);
    exchange(first, ALICE, 'keep', 'k', 'kept', 'x', at(0));
    await first.flush(ALICE);
    closeNow(first);
    plant(
      fileFor(where, ALICE),
      [0, 1, 2]
        .map((i) => `INSERT INTO deleted VALUES ('${MALLORY}', 'm${String(i)}', '2999-01-01T00:00:00.000Z');`)
        .join('\n'),
    );
    let limit = OWNER_FILE_BYTES;
    const store = storeAt(where, { limitOf: () => limit });
    for (let i = 0; i < 501; i += 1) {
      store.create(ALICE, `d${String(i)}`, undefined, at(i));
      expect(store.remove(ALICE, `d${String(i)}`, at(i))).toBe('removed');
    }
    // The oldest is dropped: its id may be used again; the next is still refused.
    expect(begun(begin(store, ALICE, 'd0', 'k0', 'a new chat of an old id', at(600))).user.seq).toBe(1);
    expect(begin(store, ALICE, 'd1', 'k1', 'still deleted', at(600))).toBe('deleted');
    // At the person's limit a chat is still deleted.
    limit = store.usage(ALICE).bytes;
    expect(begin(store, ALICE, 'new', 'kn', 'refused', at(601))).toBe('full');
    expect(store.remove(ALICE, 'keep', at(602))).toBe('removed');
    await store.flush(ALICE);
    expect(rowsOf(fileFor(where, ALICE), `SELECT COUNT(*) AS n FROM deleted WHERE user = '${ALICE}'`)).toEqual([
      { n: 500 },
    ]);
    expect(
      rowsOf(
        fileFor(where, ALICE),
        `SELECT id FROM deleted WHERE user = '${ALICE}' ORDER BY at DESC, rowid DESC LIMIT 1`,
      ),
    ).toEqual([{ id: 'keep' }]);
    expect(rowsOf(fileFor(where, ALICE), `SELECT id FROM deleted WHERE user = '${MALLORY}' ORDER BY id`)).toEqual([
      { id: 'm0' },
      { id: 'm1' },
      { id: 'm2' },
    ]);
  });

  it('a rename after an untitled create wins over the first text', () => {
    const store = storeAt(place());
    store.create(ALICE, 'c1', undefined, at(0));
    expect(store.rename(ALICE, 'c1', 'named by hand', at(1))?.title).toBe('named by hand');
    expect(begun(begin(store, ALICE, 'c1', 'k1', 'the first text', at(2))).session.title).toBe('named by hand');
  });

  it('a rename wins over the title; a 200-letter word is cut at 60', () => {
    const store = storeAt(place());
    const word = 'w'.repeat(200);
    expect(begun(begin(store, ALICE, 'c1', 'k1', word, at(0))).session.title).toBe('w'.repeat(MAX_TITLE_CHARS));
    // Cut at a word: the last whole word within 60 characters, spaces and lines made one space.
    const words = `${'word '.repeat(11)}tail-of-it\nmore`;
    expect(begun(begin(store, ALICE, 'c2', 'k2', words, at(0))).session.title).toBe('word '.repeat(11).trimEnd());
    expect(begun(begin(store, ALICE, 'c3', 'k3', '  two\n\nlines  ', at(0))).session.title).toBe('two lines');
    // Astral characters count as one each.
    expect(begun(begin(store, ALICE, 'c4', 'k4', '😀'.repeat(70), at(0))).session.title).toBe('😀'.repeat(60));
    expect(begun(begin(store, ALICE, 'c5', 'k5', ' \n ', at(0))).session.title).toBe('New chat');
    store.finish(ALICE, 'c1', 'r-k1', 'done', { parts: text('ok'), ...NONE }, at(1));
    expect(store.rename(ALICE, 'c1', 'my own name', at(2))).toMatchObject({ id: 'c1', title: 'my own name' });
    exchange(store, ALICE, 'c1', 'k6', 'a later first-looking text', 'ok', at(3));
    expect(store.session(ALICE, 'c1')?.title).toBe('my own name');
    expect(store.rename(ALICE, 'c1', 'r'.repeat(70), at(4))?.title).toBe('r'.repeat(60));
    expect(store.rename(ALICE, 'nope', 'x', at(4))).toBeUndefined();
  });
});

describe('Chat store: create and leftOut (R164)', () => {
  it('create makes a chat, and a repeat answers it and changes nothing', () => {
    const where = place();
    const store = storeAt(where);
    const made = store.create(ALICE, 'c1', undefined, at(0));
    expect(made).toEqual({
      id: 'c1',
      title: 'New chat',
      createdAt: at(0).toISOString(),
      usedAt: at(0).toISOString(),
      messages: 0,
      answering: false,
      olderLeftOut: false,
    });
    expect(filesIn(where.temp)).toEqual([fileOf(ALICE)]);
    expect(store.create(ALICE, 'c1', 'another title', at(5))).toEqual(made);
    expect(store.session(ALICE, 'c1')).toEqual(made);
    // Its first text names it, as for any chat; a send goes on in it as in any.
    const rows = begun(begin(store, ALICE, 'c1', 'k1', 'the first words of it', at(6)));
    expect([rows.user.seq, rows.session.title, rows.session.createdAt]).toEqual([
      1,
      'the first words of it',
      at(0).toISOString(),
    ]);
    // A later text does not rename it.
    exchange(store, ALICE, 'c1', 'k2', 'other words', 'x', at(7));
    expect(store.session(ALICE, 'c1')?.title).toBe('the first words of it');
  });

  it('a title given to create wins over the first text, as a rename does', () => {
    const store = storeAt(place());
    expect(store.create(ALICE, 'c1', '  Trip  ', at(0)).title).toBe('Trip');
    expect(begun(begin(store, ALICE, 'c1', 'k1', 'what to pack', at(1))).session.title).toBe('Trip');
    expect(store.create(ALICE, 'c2', 'r'.repeat(70), at(0)).title).toBe('r'.repeat(60));
    expect(() => store.create(ALICE, 'c3', ' ', at(0))).toThrow(RangeError);
    expect(store.session(ALICE, 'c3')).toBeUndefined();
  });

  it('create of a deleted chat throws ChatDeleted and writes nothing', () => {
    const store = storeAt(place());
    exchange(store, ALICE, 'c1', 'k1', 'gone soon', 'x', at(0));
    expect(store.remove(ALICE, 'c1', at(1))).toBe('removed');
    const bytes = store.usage(ALICE).bytes;
    expect(() => store.create(ALICE, 'c1', 'back', at(2))).toThrow(ChatDeleted);
    expect(() => store.create(ALICE, 'c1', undefined, at(2))).toThrow(ChatDeleted);
    expect(store.session(ALICE, 'c1')).toBeUndefined();
    expect(store.usage(ALICE).bytes).toBe(bytes);
    // Another person's chat of that id is theirs to make.
    expect(store.create(BOB, 'c1', undefined, at(3)).id).toBe('c1');
  });

  it('create counts the room as any write: the person at their limit, the folder at its sum, a 251st person', () => {
    const crowded = place();
    for (let i = 0; i < MAX_PEOPLE - 1; i += 1) plantPerson(crowded.folder, i, 1);
    const people = storeAt(crowded);
    expect(people.create(ALICE, 'c1', undefined, at(0)).id).toBe('c1');
    expect(() => people.create(BOB, 'c1', undefined, at(0))).toThrow(FolderFull);
    expect(filesIn(crowded.temp)).toEqual([fileOf(ALICE)]);

    const summed = place();
    plantPerson(summed.folder, 1, FOLDER_BYTES);
    expect(() => storeAt(summed).create(ALICE, 'c1', undefined, at(0))).toThrow(FolderFull);
    expect(filesIn(summed.temp)).toEqual([]);

    let limit = OWNER_FILE_BYTES;
    const store = storeAt(place(), { limitOf: () => limit });
    const kept = store.create(ALICE, 'c1', undefined, at(0));
    limit = store.usage(ALICE).bytes;
    expect(() => store.create(ALICE, 'c2', undefined, at(1))).toThrow(StoreFull);
    expect(store.session(ALICE, 'c2')).toBeUndefined();
    // A repeat writes nothing, so it is answered at the limit.
    expect(store.create(ALICE, 'c1', undefined, at(1))).toEqual(kept);
    limit += 1;
    expect(store.create(ALICE, 'c2', undefined, at(1)).id).toBe('c2');
  });

  it('leftOut sets olderLeftOut, answers the session, and writes nothing when it is already so', async () => {
    const where = place();
    const first = storeAt(where);
    exchange(first, ALICE, 'c1', 'k1', 'a long chat', 'x', at(0));
    await first.flush(ALICE);
    closeNow(first);
    // Any write to a chat now fails loudly: a leftOut that changes nothing must not write.
    plant(
      fileFor(where, ALICE),
      "CREATE TRIGGER planted BEFORE UPDATE ON chats WHEN NEW.older_left_out = 0 BEGIN SELECT RAISE(ABORT, 'planted: written'); END;",
    );
    const store = storeAt(where);
    const before = store.session(ALICE, 'c1');
    expect(store.leftOut(ALICE, 'c1', false)).toEqual(before);
    expect(store.leftOut(ALICE, 'c1', true)).toEqual({ ...before, olderLeftOut: true });
    expect(store.session(ALICE, 'c1')?.olderLeftOut).toBe(true);
    expect(store.leftOut(ALICE, 'c1', true)).toEqual({ ...before, olderLeftOut: true });
    // Back to false is a write, and the planted trigger refuses it: it was tried.
    expect(() => store.leftOut(ALICE, 'c1', false)).toThrow('planted: written');
    expect(store.leftOut(ALICE, 'nope', true)).toBeUndefined();
    expect(store.leftOut(BOB, 'c1', true)).toBeUndefined();
    expect(filesIn(where.temp)).toEqual([fileOf(ALICE)]);
  });

  it("leftOut never sets another user's row of the same chat id", async () => {
    const where = place();
    const first = storeAt(where);
    exchange(first, ALICE, 'c1', 'k1', 'alice', 'x', at(0));
    await first.flush(ALICE);
    closeNow(first);
    plant(
      fileFor(where, ALICE),
      `INSERT INTO chats VALUES ('${MALLORY}', 'c1', 'planted', 1, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 0);`,
    );
    const store = storeAt(where);
    expect(store.leftOut(ALICE, 'c1', true)?.olderLeftOut).toBe(true);
    expect(store.create(ALICE, 'c1', 'not a repeat of hers', at(1)).title).toBe('alice');
    await store.flush(ALICE);
    expect(rowsOf(fileFor(where, ALICE), `SELECT older_left_out, title FROM chats WHERE user = '${MALLORY}'`)).toEqual([
      { older_left_out: 0, title: 'planted' },
    ]);
  });
});

describe('Chat store: reading', () => {
  it('a person with no file reads empty and creates no file', async () => {
    const where = place();
    const store = storeAt(where);
    expect(store.usage(ALICE)).toEqual({ bytes: 0, limit: OWNER_FILE_BYTES });
    expect(store.sessions(ALICE, undefined, 50)).toEqual({ sessions: [] });
    expect(store.session(ALICE, 'c1')).toBeUndefined();
    expect(store.page(ALICE, 'c1', undefined, 50)).toBeUndefined();
    expect(store.thread(ALICE, 'c1')).toEqual([]);
    expect(store.rename(ALICE, 'c1', 'title', at(0))).toBeUndefined();
    expect(store.remove(ALICE, 'c1', at(0))).toBe('absent');
    await store.flush(ALICE);
    expect([filesIn(where.folder), filesIn(where.temp)]).toEqual([[], []]);
    // The first begin makes the file; a flush puts it in the folder.
    begun(begin(store, ALICE, 'c1', 'k1', 'hello', at(0)));
    expect(filesIn(where.temp)).toEqual([fileOf(ALICE)]);
    await store.flush(ALICE);
    expect(filesIn(where.folder)).toEqual([fileOf(ALICE)]);
    expect(fileOf(ALICE)).toBe(`u-${createHash('sha256').update(ALICE).digest('hex').slice(0, 32)}.db`);
  });

  it('one 40 KB message is returned alone and the cursor moves', () => {
    const store = storeAt(place());
    begun(begin(store, ALICE, 'c1', 'k1', 'q'.repeat(10_000), at(0)));
    store.finish(ALICE, 'c1', 'r-k1', 'done', { parts: text('a'.repeat(40_000)), ...NONE }, at(1));
    const first = store.page(ALICE, 'c1', undefined, 50);
    expect(first?.messages.map((m) => m.id)).toEqual(['r-k1']);
    expect(first?.next).toBe(2);
    const second = store.page(ALICE, 'c1', first?.next, 50);
    expect(second).toEqual({ messages: [store.thread(ALICE, 'c1')[0]] });
    // Small messages fill a page up to its count; under MAX_PAGE_BYTES they are not cut.
    for (let i = 0; i < 30; i += 1)
      exchange(store, ALICE, 'c2', `s${String(i)}`, `q${String(i)}`, `a${String(i)}`, at(i));
    const small = store.page(ALICE, 'c2', undefined, 50);
    expect([small?.messages.length, small?.next, small?.messages[0]?.seq]).toEqual([50, 11, 60]);
    expect(store.page(ALICE, 'c2', 11, 50)?.messages.map((m) => m.seq)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(store.page(ALICE, 'c2', 11, 3)).toEqual({
      messages: store.thread(ALICE, 'c2').slice(7, 10).reverse(),
      next: 8,
    });
    // A page never holds more than MAX_PAGE_BYTES but for one message alone.
    for (let i = 0; i < 4; i += 1) exchange(store, ALICE, 'c3', `b${String(i)}`, 'q', 'z'.repeat(15_000), at(i));
    const big = store.page(ALICE, 'c3', undefined, 50);
    expect(jsonBytes(big?.messages)).toBeLessThanOrEqual(MAX_PAGE_BYTES);
    expect([big?.messages.map((m) => m.seq), big?.next]).toEqual([[8, 7, 6, 5, 4, 3], 3]);
    expect(() => store.page(ALICE, 'c3', undefined, 51)).toThrow(RangeError);
  });

  it('lists chats newest use first, by a cursor that moves past two chats of one time', () => {
    const store = storeAt(place());
    exchange(store, ALICE, 'a', 'k1', 'one', 'x', at(1));
    exchange(store, ALICE, 'b', 'k2', 'two', 'x', at(2));
    exchange(store, ALICE, 'c', 'k3', 'three', 'x', at(2));
    exchange(store, ALICE, 'd', 'k4', 'four', 'x', at(3));
    const first = store.sessions(ALICE, undefined, 2);
    expect(first.sessions.map((s) => s.id)).toEqual(['d', 'c']);
    expect(first.next).toBe(`${String(at(2).getTime())}.c`);
    const second = store.sessions(ALICE, first.next, 2);
    expect(second.sessions.map((s) => s.id)).toEqual(['b', 'a']);
    expect(second.next).toBeUndefined();
    expect(store.sessions(ALICE, undefined, 4).next).toBeUndefined();
    for (const bad of ['', 'x', '12', '1.a b', `${'9'.repeat(17)}.a`, '9999999999999999.a', '-1.a', '01.a'])
      expect(() => store.sessions(ALICE, bad, 2), bad).toThrow(BadCursor);
    expect(() => store.sessions(ALICE, undefined, 0)).toThrow(RangeError);
  });
});

describe('Chat store: the limits of a person and of the folder', () => {
  it('a 251st person gets folder_full and the 250th does not', () => {
    const where = place();
    for (let i = 0; i < MAX_PEOPLE - 2; i += 1) plantPerson(where.folder, i, 1);
    // A folder named as a person's file is no person, and takes no place.
    mkdirSync(join(where.folder, `u-${'f'.repeat(32)}.db`));
    const store = storeAt(where);
    begun(begin(store, ALICE, 'c1', 'k1', 'the 249th', at(0)));
    begun(begin(store, BOB, 'c1', 'k1', 'the 250th', at(0)));
    expect(begin(store, SHARED, 'c1', 'k1', 'the 251st', at(0))).toBe('folder_full');
    expect(store.usage(SHARED).bytes).toBe(0);
    expect(existsSync(join(where.temp, fileOf(SHARED)))).toBe(false);
    // A person already known is not refused for the count.
    expect('user' in begun(begin(store, ALICE, 'c2', 'k2', 'still room', at(1)))).toBe(true);
  });

  it('the sum at 7 MiB refuses a shared person', () => {
    const where = place();
    // Since R165 (a) an invited person stops 1 MiB short of the sum: one byte under the sum is the owner's alone.
    plantPerson(where.folder, 1, FOLDER_BYTES - 1);
    const below = storeAt(where, { limitOf });
    expect(begin(below, SHARED, 'c1', 'k1', 'one byte under', at(0))).toBe('folder_full');
    expect(begun(begin(below, ALICE, 'c1', 'k1', 'one byte under', at(0))).user.seq).toBe(1);
    closeNow(below);

    const full = place();
    plantPerson(full.folder, 1, FOLDER_BYTES);
    const store = storeAt(full, { limitOf });
    expect(begin(store, SHARED, 'c1', 'k1', 'at the sum', at(0))).toBe('folder_full');
    expect(filesIn(full.temp)).toEqual([]);
  });

  it('the sum at 7 MiB refuses a person already known, and one byte under it does not', async () => {
    const first = place();
    const made = storeAt(first);
    exchange(made, ALICE, 'c1', 'k1', 'alice', 'x', at(0));
    await made.flush(ALICE);
    closeNow(made);
    const alice = statSync(fileFor(first, ALICE)).size;
    // Alice's own limit is out of the way: only the folder's sum refuses her.
    const roomy = { limitOf: () => 2 * FOLDER_BYTES };
    const at7 = place();
    copyFileSync(fileFor(first, ALICE), fileFor(at7, ALICE));
    plantPerson(at7.folder, 1, FOLDER_BYTES - alice);
    const full = storeAt(at7, roomy);
    expect(full.usage(ALICE).bytes).toBe(alice);
    expect(begin(full, ALICE, 'c1', 'k2', 'at the sum', at(1))).toBe('folder_full');
    const under = place();
    copyFileSync(fileFor(first, ALICE), fileFor(under, ALICE));
    plantPerson(under.folder, 1, FOLDER_BYTES - alice - 1);
    expect(begun(begin(storeAt(under, roomy), ALICE, 'c1', 'k2', 'one byte under', at(1))).user.seq).toBe(3);
  });

  it("the people the owner invites never shut the owner out: 249 invited people, then the owner's first chat", () => {
    const where = place();
    const invited = (i: number): string => `c${i.toString(16).padStart(31, '0')}`;
    // 248 invited people with files; the 249th begins, the 250th invited is refused, the owner then takes the last place.
    for (let i = 0; i < MAX_PEOPLE - 2; i += 1) plantSized(join(where.folder, fileOf(invited(i))), 1);
    const store = storeAt(where, { limitOf });
    expect(begun(begin(store, invited(500), 'c1', 'k1', 'the 249th', at(0))).user.seq).toBe(1);
    expect(begin(store, invited(501), 'c1', 'k1', 'the 250th invited', at(0))).toBe('folder_full');
    expect(() => store.create(invited(501), 'c1', undefined, at(0))).toThrow(FolderFull);
    expect(begun(begin(store, ALICE, 'c1', 'k1', 'the owner', at(0))).user.seq).toBe(1);
    expect(begin(store, BOB, 'c1', 'k1', 'a 251st', at(0))).toBe('folder_full');
  });

  it("invited people at their limits, and then the owner's message", () => {
    const where = place();
    const invited = (i: number): string => `c${i.toString(16).padStart(31, '0')}`;
    // Twelve invited people at 512 KiB: 6 MiB, the folder's sum less 1 MiB exactly.
    for (let i = 0; i < 12; i += 1) plantSized(join(where.folder, fileOf(invited(i))), SHARED_FILE_BYTES);
    const store = storeAt(where, { limitOf });
    expect(begun(begin(store, invited(12), 'c1', 'k1', 'at the reserve, not over it', at(0))).user.seq).toBe(1);
    expect(begin(store, invited(13), 'c1', 'k1', 'over the reserve', at(0))).toBe('folder_full');
    expect(begin(store, invited(12), 'c1', 'k2', 'over the reserve too', at(1))).toBe('folder_full');
    expect(() => store.create(invited(12), 'c2', undefined, at(1))).toThrow(FolderFull);
    expect(begun(begin(store, ALICE, 'c1', 'k1', 'the owner writes', at(2))).user.seq).toBe(1);
  });

  it("an invited person's bound is the folder's sum less 1 MiB, one byte on each side", () => {
    for (const [planted, invited] of [
      [FOLDER_BYTES - 1_048_576, 'begun'],
      [FOLDER_BYTES - 1_048_576 + 1, 'folder_full'],
    ] as const) {
      const where = place();
      plantPerson(where.folder, 1, planted);
      const store = storeAt(where, { limitOf });
      const result = begin(store, SHARED, 'c1', 'k1', 'invited', at(0));
      expect(typeof result === 'string' ? result : 'begun', String(planted)).toBe(invited);
      expect(begun(begin(store, ALICE, 'c1', 'k1', 'the owner', at(0))).user.seq).toBe(1);
    }
  });

  it('the sum counts the larger of the working copy and the copy last flushed', async () => {
    const where = place();
    let fail = false;
    const store = storeAt(where, {
      backup: (source, path) =>
        fail ? Promise.reject(new Error('planted: no room to save')) : sqliteBackup(source, path),
    });
    // A reply is cut at 60,000 bytes: four of them make a file of some 200 KB.
    const bigs = ['big0', 'big1', 'big2', 'big3'];
    for (const chat of bigs) exchange(store, ALICE, chat, `k-${chat}`, 'q', 'x'.repeat(50_000), at(0));
    exchange(store, ALICE, 'small', 'k2', 'q', 'y', at(0));
    await store.flush(ALICE);
    const flushed = statSync(fileFor(where, ALICE)).size;
    for (const chat of bigs) expect(store.remove(ALICE, chat, at(1))).toBe('removed');
    const working = store.usage(ALICE).bytes;
    expect(working).toBeLessThan(flushed - 150_000);
    fail = true;
    await expect(store.flush(ALICE)).rejects.toThrow('planted: no room to save');
    closeNow(store);
    // A restart reads the old, larger file; then the same: remove, a save that fails, and the old size still counts.
    plantPerson(where.folder, 1, FOLDER_BYTES - flushed);
    fail = false;
    let blocked = false;
    const next = storeAt(where, {
      backup: async (source, path) => {
        if (fail) throw new Error('planted: no room to save');
        await sqliteBackup(source, path);
        // A rename that fails: a folder that is not empty stands where the file was.
        if (blocked) {
          rmSync(fileFor(where, ALICE));
          mkdirSync(join(fileFor(where, ALICE), 'in-the-way'), { recursive: true });
        }
      },
    });
    expect(begin(next, BOB, 'c1', 'k1', 'the sum is at the bound', at(2))).toBe('folder_full');
    for (const chat of bigs) expect(next.remove(ALICE, chat, at(3))).toBe('removed');
    fail = true;
    await expect(next.flush(ALICE)).rejects.toThrow('planted: no room to save');
    expect(statSync(fileFor(where, ALICE)).size).toBe(flushed);
    expect(begin(next, BOB, 'c1', 'k1', 'the old file is still there', at(4))).toBe('folder_full');
    fail = false;
    blocked = true;
    await expect(next.flush(ALICE)).rejects.toThrow();
    expect(begin(next, BOB, 'c1', 'k1', 'a copy not renamed changes no size', at(4))).toBe('folder_full');
    blocked = false;
    rmSync(fileFor(where, ALICE), { recursive: true });
    await next.flush(ALICE);
    expect(begun(begin(next, BOB, 'c1', 'k1', 'the smaller file is saved', at(5))).user.seq).toBe(1);
  });

  it('a user that is not a user ID is refused before any file is made or read', async () => {
    const where = place();
    const store = storeAt(where);
    for (const user of ['Alice', 'a b', '../x', '', '1abc', 'a'.repeat(33), 'café']) {
      expect(() => store.usage(user), user).toThrow(RangeError);
      expect(() => begin(store, user, 'c1', 'k1', 'hello', at(0)), user).toThrow(RangeError);
      expect(() => store.create(user, 'c1', undefined, at(0)), user).toThrow(RangeError);
      await expect(store.flush(user), user).rejects.toThrow(RangeError);
    }
    expect([filesIn(where.folder), filesIn(where.temp)]).toEqual([[], []]);
    expect(fileOf('a'.repeat(32))).toMatch(/^u-[0-9a-f]{32}\.db$/u);
  });

  it("begin refuses at the person's limit; a begun reply finishes 128 KiB past it", async () => {
    const where = place();
    let limit = OWNER_FILE_BYTES;
    const store = storeAt(where, { limitOf: () => limit });
    exchange(store, ALICE, 'c1', 'k1', 'first', 'x'.repeat(20_000), at(0));
    const bytes = store.usage(ALICE).bytes;
    limit = bytes + 1;
    expect(store.usage(ALICE)).toEqual({ bytes, limit: bytes + 1 });
    begun(begin(store, ALICE, 'c1', 'k2', 'one byte under the limit', at(1)));
    // Its file is now over the limit by more than the leeway; the reply begun still finishes and is saved.
    limit = store.usage(ALICE).bytes - LEEWAY_BYTES;
    store.update(ALICE, 'c1', 'r-k2', { parts: text('y'.repeat(30_000)) });
    const { message } = store.finish(ALICE, 'c1', 'r-k2', 'done', { parts: text('y'.repeat(32_000)), ...NONE }, at(2));
    expect(message.state).toBe('done');
    await store.flush(ALICE);
    expect(store.usage(ALICE).bytes).toBeGreaterThan(limit + LEEWAY_BYTES);
    limit = store.usage(ALICE).bytes;
    expect(begin(store, ALICE, 'c1', 'k3', 'at the limit', at(3))).toBe('full');
    expect(begin(store, ALICE, 'c2', 'k4', 'a new chat at the limit', at(3))).toBe('full');
    // A duplicate is still answered at the limit: it writes nothing.
    expect(begin(store, ALICE, 'c1', 'k2', 'one byte under the limit', at(4))).toEqual({ duplicate: message });
    expect(store.thread(ALICE, 'c1')).toHaveLength(4);
    // Removing a chat frees its pages, and the person may write again.
    expect(store.remove(ALICE, 'c1', at(5))).toBe('removed');
    expect(store.usage(ALICE).bytes).toBeLessThan(limit);
    begun(begin(store, ALICE, 'c2', 'k5', 'room again', at(6)));
  });

  it('a shared person is held to 524,288 bytes and the owner to 7,340,032', () => {
    expect([limitOf(SHARED), limitOf(ALICE), limitOf(`c${'0'.repeat(30)}`)]).toEqual([
      SHARED_FILE_BYTES,
      OWNER_FILE_BYTES,
      OWNER_FILE_BYTES,
    ]);
  });
});

describe('Chat store: the files', () => {
  it('node --experimental-strip-types --import ./tools/demos/register.mjs -e "import(\'./images/chat/src/world.ts\')" exits 0 and loads no node:sqlite', () => {
    const probe = [
      "import('./images/chat/src/world.ts').then((loaded) => {",
      "  const sqlite = process.moduleLoadList.filter((name) => name.includes('sqlite'));",
      '  process.stdout.write(JSON.stringify({ world: typeof loaded.world, sqlite }));',
      '});',
    ].join('\n');
    const run = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        '--import',
        './tools/demos/register.mjs',
        '-e',
        probe,
      ],
      { cwd: REPO, encoding: 'utf8' },
    );
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ world: 'function', sqlite: [] });
  });

  it('world() refuses before openWorld, which opens one store and one map of live replies over the folder it is given, once (R172)', async () => {
    expect(() => world()).toThrow("Chat's store is not open: runChat opens it before the agent serves");
    const where = place();
    const planted = storeAt(where);
    exchange(planted, ALICE, 'c1', 'k1', 'words of the folder', 'a reply');
    await planted.flush(ALICE);
    closeNow(planted);
    const first = openWorld(where.folder);
    expect(world()).toBe(first);
    expect(first.live).toBeInstanceOf(Live);
    expect(first.store.sessions(ALICE, undefined, 50).sessions.map((session) => session.id)).toEqual(['c1']);
    expect(first.store.usage(SHARED)).toEqual({ bytes: 0, limit: SHARED_FILE_BYTES });
    expect(() => openWorld(where.folder)).toThrow("Chat's store is open already: it is opened once, by runChat");
    expect(world()).toBe(first);
    first.store.close();
  });

  it('after remove the flushed copy holds none of the removed text in its bytes and the file is smaller', async () => {
    const where = place();
    const store = storeAt(where);
    exchange(store, ALICE, 'keep', 'k0', 'kept words', 'kept reply', at(0));
    const secret = 'zebra-quokka-secret';
    for (let i = 0; i < 20; i += 1)
      exchange(
        store,
        ALICE,
        'gone',
        `k${String(i + 1)}`,
        `${secret} ${String(i)}`,
        `${secret} `.repeat(400),
        at(i + 1),
      );
    await store.flush(ALICE);
    const file = fileFor(where, ALICE);
    const before = statSync(file).size;
    expect(readFileSync(file, 'latin1').includes(secret)).toBe(true);
    expect(store.remove(ALICE, 'gone', at(30))).toBe('removed');
    await store.flush(ALICE);
    const bytes = readFileSync(file);
    expect(bytes.length).toBeLessThan(before / 4);
    expect(bytes.includes(Buffer.from(secret))).toBe(false);
    expect(bytes.includes(Buffer.from('zebra'))).toBe(false);
    expect(bytes.includes(Buffer.from('kept words'))).toBe(true);
    // Nor does the working copy.
    expect(readFileSync(join(where.temp, fileOf(ALICE))).includes(Buffer.from('zebra'))).toBe(false);
  });

  it('two flushes at once leave one whole database and one .partial at most', async () => {
    const where = place();
    const seen: string[][] = [];
    const store = storeAt(where, {
      backup: pagedBackup(() => {
        seen.push(filesIn(where.folder));
      }),
    });
    exchange(store, ALICE, 'c1', 'k1', 'alice', 'a'.repeat(8_000), at(0));
    exchange(store, BOB, 'c1', 'k1', 'bob', 'b'.repeat(8_000), at(0));
    await Promise.all([store.flush(ALICE), store.flush(BOB), store.flush(ALICE), store.flush(BOB)]);
    expect(seen.length).toBeGreaterThan(20);
    expect(Math.max(...seen.map((names) => names.filter((n) => n.endsWith('.partial')).length))).toBe(1);
    expect(filesIn(where.folder)).toEqual([fileOf(ALICE), fileOf(BOB)].toSorted(byCodeUnit));
    expect(wholeAt(fileFor(where, ALICE))).toEqual({ ok: true, ids: ['u-k1', 'r-k1'] });
    expect(wholeAt(fileFor(where, BOB))).toEqual({ ok: true, ids: ['u-k1', 'r-k1'] });
  });

  it('a write made during a backup is in the file when the flush that followed it resolves', async () => {
    const where = place();
    let during: (() => void) | undefined;
    const store = storeAt(where, {
      backup: pagedBackup(async () => {
        const write = during;
        during = undefined;
        write?.();
        await new Promise((resolve) => setImmediate(resolve));
      }),
    });
    exchange(store, ALICE, 'c1', 'k1', 'before', 'x'.repeat(5_000), at(0));
    let later: Promise<void> | undefined;
    during = (): void => {
      exchange(store, ALICE, 'c1', 'k2', 'during the backup', 'written while a backup ran', at(1));
      later = store.flush(ALICE);
    };
    const first = store.flush(ALICE);
    await first;
    expect(later).toBeDefined();
    // The backup running when the write was made did not hold it.
    expect(wholeAt(fileFor(where, ALICE)).ids).toEqual(['u-k1', 'r-k1']);
    await later;
    expect(wholeAt(fileFor(where, ALICE)).ids).toEqual(['u-k1', 'r-k1', 'u-k2', 'r-k2']);
  });

  it('calls made during a backup share the next one', async () => {
    const where = place();
    let backups = 0;
    let during: (() => Promise<void>[]) | undefined;
    let shared: Promise<void>[] = [];
    const paged = pagedBackup(() => {
      const call = during;
      during = undefined;
      if (call !== undefined) shared = call();
    });
    const store = storeAt(where, {
      backup: async (source, path) => {
        backups += 1;
        await paged(source, path);
      },
    });
    exchange(store, ALICE, 'c1', 'k1', 'before', 'x', at(0));
    during = () => [store.flush(ALICE), store.flush(ALICE), store.flush(ALICE)];
    const first = store.flush(ALICE);
    await first;
    expect(shared).toHaveLength(3);
    expect(shared[0]).toBe(shared[1]);
    expect(shared[1]).toBe(shared[2]);
    expect(shared[0]).not.toBe(first);
    await Promise.all(shared);
    expect(backups).toBe(2);
  });

  it('a failed backup leaves the old file whole and flush rejects', async () => {
    const where = place();
    let fail = false;
    const store = storeAt(where, {
      backup: pagedBackup((path) => {
        if (!fail || statSync(path).size < 3 * 1024) return;
        // The copy's journal is in the folder when the copy fails: it goes with the copy.
        writeFileSync(`${path}-journal`, 'the journal of the failed copy');
        throw new Error('planted: the disk is full');
      }),
    });
    exchange(store, ALICE, 'c1', 'k1', 'saved once', 'x'.repeat(6_000), at(0));
    await store.flush(ALICE);
    const before = sha256(fileFor(where, ALICE));
    exchange(store, ALICE, 'c1', 'k2', 'not saved', 'y'.repeat(6_000), at(1));
    fail = true;
    await expect(store.flush(ALICE)).rejects.toThrow('planted: the disk is full');
    expect(filesIn(where.folder)).toEqual([fileOf(ALICE)]);
    expect(sha256(fileFor(where, ALICE))).toBe(before);
    expect(wholeAt(fileFor(where, ALICE))).toEqual({ ok: true, ids: ['u-k1', 'r-k1'] });
    // The next flush writes it.
    fail = false;
    await store.flush(ALICE);
    expect(wholeAt(fileFor(where, ALICE)).ids).toEqual(['u-k1', 'r-k1', 'u-k2', 'r-k2']);
  });

  it('a copier at each await of backup finds a file that opens', async () => {
    const where = place();
    const copies = join(where.temp, '..', 'copies');
    mkdirSync(copies);
    const found: { ok: boolean; ids: string[] }[] = [];
    let copying = false;
    const store = storeAt(where, {
      backup: pagedBackup(() => {
        if (!copying) return;
        // What a checkpoint copying the folder at this moment takes of the person's file.
        const copy = join(copies, `${String(found.length)}.db`);
        copyFileSync(fileFor(where, ALICE), copy);
        found.push(wholeAt(copy));
      }),
    });
    exchange(store, ALICE, 'c1', 'k1', 'first', 'x'.repeat(10_000), at(0));
    await store.flush(ALICE);
    copying = true;
    exchange(store, ALICE, 'c1', 'k2', 'second', 'y'.repeat(10_000), at(1));
    await store.flush(ALICE);
    exchange(store, ALICE, 'c1', 'k3', 'third', 'z'.repeat(10_000), at(2));
    expect(store.remove(ALICE, 'c1', at(3))).toBe('removed');
    await store.flush(ALICE);
    expect(found.length).toBeGreaterThan(20);
    expect(found.every((f) => f.ok)).toBe(true);
    expect(new Set(found.map((f) => f.ids.join(',')))).toEqual(new Set(['u-k1,r-k1', 'u-k1,r-k1,u-k2,r-k2']));
  });

  it('every database opened is closed on a failed open and by close()', async () => {
    const where = place();
    const handles: DatabaseSync[] = [];
    const tracked = {
      open: (path: string): DatabaseSync => {
        const db = new DatabaseSync(path);
        handles.push(db);
        return db;
      },
    };
    const first = storeAt(where, tracked);
    exchange(first, ALICE, 'c1', 'k1', 'alice', 'x', at(0));
    exchange(first, BOB, 'c1', 'k1', 'bob', 'x', at(0));
    exchange(first, SHARED, 'c1', 'k1', 'shared', 'x'.repeat(20_000), at(0));
    await first.flush(ALICE);
    await first.flush(BOB);
    await first.flush(SHARED);
    expect(handles.map((h) => h.isOpen)).toEqual([true, true, true]);
    closeNow(first);
    expect(handles.map((h) => h.isOpen)).toEqual([false, false, false]);
    expect(() => first.usage(ALICE)).toThrow('the store is closed');
    expect(filesIn(where.temp)).toEqual([]);

    // Three ways a file fails to open: not a database, a schema not this one, a check that fails.
    writeFileSync(fileFor(where, ALICE), 'not a database at all, '.repeat(100));
    plant(fileFor(where, BOB), 'UPDATE meta SET schema = 99;');
    const shared = readFileSync(fileFor(where, SHARED));
    writeFileSync(
      fileFor(where, SHARED),
      Buffer.concat([shared.subarray(0, 4096), Buffer.alloc(shared.length - 4096, 0x5a)]),
    );
    const store = storeAt(where, tracked);
    expect(() => store.usage(ALICE)).toThrow(StoreDamaged);
    expect(() => store.usage(BOB)).toThrow(StoreDamaged);
    expect(() => store.usage(SHARED)).toThrow(StoreDamaged);
    expect(handles.slice(3).map((h) => h.isOpen)).toEqual([false, false, false]);
    expect(filesIn(where.temp)).toEqual([]);
    exchange(store, 'dave', 'c1', 'k1', 'dave', 'x', at(0));
    expect(handles.map((h) => h.isOpen)).toEqual([false, false, false, false, false, false, true]);
    closeNow(store);
    expect(handles.every((h) => !h.isOpen)).toBe(true);
  });

  it('a fault only quick_check reports makes the file damaged', async () => {
    const where = place();
    const first = storeAt(where);
    exchange(first, ALICE, 'c1', 'k1', 'alice', 'x', at(0));
    expect(first.remove(ALICE, 'c1', at(1))).toBe('removed');
    await first.flush(ALICE);
    closeNow(first);
    // The page of the deleted ids' index, which opening never reads, gets a page type no b-tree has.
    const [index] = rowsOf(
      fileFor(where, ALICE),
      "SELECT rootpage FROM sqlite_schema WHERE name = 'sqlite_autoindex_deleted_1'",
    );
    const page = Number(index?.['rootpage']);
    expect(page).toBeGreaterThan(2);
    const bytes = readFileSync(fileFor(where, ALICE));
    bytes[(page - 1) * 1024] = 0xff;
    writeFileSync(fileFor(where, ALICE), bytes);
    expect(rowsOf(fileFor(where, ALICE), 'SELECT schema FROM meta')).toEqual([{ schema: 1 }]);
    const store = storeAt(where);
    expect(() => store.usage(ALICE)).toThrow(StoreDamaged);
    expect(where.logged.find((l) => l.event === 'chat.store_damaged')?.fields['error']).toBe(
      'quick_check found faults',
    );
  });

  it('a damaged file throws StoreDamaged for its person only', async () => {
    const where = place();
    const first = storeAt(where);
    exchange(first, ALICE, 'c1', 'k1', 'alice', 'x', at(0));
    exchange(first, BOB, 'c1', 'k1', 'bob', 'x', at(0));
    await first.flush(ALICE);
    await first.flush(BOB);
    closeNow(first);
    // Half of Alice's file is lost.
    const file = fileFor(where, ALICE);
    const bytes = readFileSync(file);
    writeFileSync(file, Buffer.concat([bytes.subarray(0, 1024), Buffer.alloc(bytes.length - 1024, 0x5a)]));
    const damaged = sha256(file);
    const store = storeAt(where);
    const calls: (() => unknown)[] = [
      () => store.usage(ALICE),
      () => store.sessions(ALICE, undefined, 50),
      () => store.session(ALICE, 'c1'),
      () => store.page(ALICE, 'c1', undefined, 50),
      () => store.thread(ALICE, 'c1'),
      () => begin(store, ALICE, 'c1', 'k2', 'more', at(1)),
      () => store.restart(ALICE, 'c1', 'k1', 'r-2', at(1)),
      () => {
        store.update(ALICE, 'c1', 'r-k1', { parts: [] });
      },
      () => store.finish(ALICE, 'c1', 'r-k1', 'done', { parts: [], ...NONE }, at(1)),
      () => store.rename(ALICE, 'c1', 'x', at(1)),
      () => store.remove(ALICE, 'c1', at(1)),
    ];
    for (const call of calls) expect(call).toThrow(StoreDamaged);
    await expect(store.flush(ALICE)).rejects.toThrow(StoreDamaged);
    expect(where.logged.filter((l) => l.event === 'chat.store_damaged')).toEqual([
      { event: 'chat.store_damaged', fields: { file: fileOf(ALICE), error: expect.any(String) as unknown } },
    ]);
    // Bob is served; Alice's file is kept as it was.
    expect(store.thread(BOB, 'c1').map((m) => m.id)).toEqual(['u-k1', 'r-k1']);
    exchange(store, BOB, 'c1', 'k2', 'bob again', 'y', at(2));
    await store.flush(BOB);
    expect(sha256(file)).toBe(damaged);
    expect(JSON.stringify(where.logged).includes(ALICE)).toBe(false);
  });

  it('start-up deletes stale partials, opens nothing, and leaves an unknown name', async () => {
    const where = place();
    const first = storeAt(where);
    exchange(first, ALICE, 'c1', 'k1', 'alice', 'x', at(0));
    await first.flush(ALICE);
    closeNow(first);
    writeFileSync(join(where.folder, `${fileOf(ALICE)}.partial`), 'half a copy');
    writeFileSync(join(where.folder, `${fileOf(BOB)}.partial`), 'half of a first copy');
    writeFileSync(join(where.folder, `${fileOf(ALICE)}.partial-journal`), 'the journal of a copy in flight');
    writeFileSync(join(where.folder, 'notes.txt'), 'not ours');
    writeFileSync(join(where.folder, 'u-0123.db'), 'a short name');
    mkdirSync(join(where.folder, 'a-folder'));
    const handles: string[] = [];
    const store = storeAt(where, {
      open: (path) => {
        handles.push(path);
        return new DatabaseSync(path);
      },
    });
    expect(filesIn(where.folder)).toEqual([fileOf(ALICE), 'a-folder', 'notes.txt', 'u-0123.db'].toSorted(byCodeUnit));
    expect(handles).toEqual([]);
    expect(filesIn(where.temp)).toEqual([]);
    expect(where.logged.map((l) => [l.event, l.fields['name']])).toEqual(
      [
        ['chat.store_partial_removed', `${fileOf(ALICE)}.partial`],
        ['chat.store_partial_removed', `${fileOf(BOB)}.partial`],
        ['chat.store_partial_removed', `${fileOf(ALICE)}.partial-journal`],
        ['chat.store_unknown_name', 'a-folder'],
        ['chat.store_unknown_name', 'notes.txt'],
        ['chat.store_unknown_name', 'u-0123.db'],
      ].toSorted((a, b) => byCodeUnit(String(a[1]), String(b[1]))),
    );
    // Alice is known by her file, and opened on her first use; Bob, whose only file was a partial, is nobody.
    expect(store.thread(ALICE, 'c1').map((m) => m.id)).toEqual(['u-k1', 'r-k1']);
    expect(store.usage(BOB).bytes).toBe(0);
    expect(handles).toEqual([join(where.temp, fileOf(ALICE))]);
  });
});

describe('Chat store: a full store, against the time of a route', () => {
  /** An owner's file filled to the bound with chats of about 4 KB an exchange, the 249 others planted, flushed. */
  const full = { where: place(), chats: 0, build: 0 };
  beforeAll(async () => {
    const started = performance.now();
    const store = openStore({
      folder: full.where.folder,
      temp: full.where.temp,
      limitOf: () => OWNER_FILE_BYTES,
      log: () => undefined,
    });
    const reply = 'r'.repeat(3_500);
    for (;;) {
      const chat = `c${String(full.chats)}`;
      const result = begin(
        store,
        ALICE,
        chat,
        `k${String(full.chats)}`,
        `question ${String(full.chats)} ${'q'.repeat(300)}`,
      );
      if (typeof result === 'string') break;
      store.finish(ALICE, chat, `r-k${String(full.chats)}`, 'done', { parts: text(reply), ...NONE }, at(full.chats));
      full.chats += 1;
    }
    await store.flush(ALICE);
    store.close();
    full.build = performance.now() - started;
  }, 60_000);

  it('a full store answers each call well inside the time a route has', async () => {
    const timings: Record<string, number> = {};
    const timed = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
      const started = performance.now();
      const result = await run();
      timings[name] = Math.round(performance.now() - started);
      return result;
    };
    const store = storeAt(full.where);
    const usage = await timed('first use (copy, open, quick_check)', () => store.usage(ALICE));
    expect(usage.bytes).toBeGreaterThanOrEqual(OWNER_FILE_BYTES);
    expect(usage.bytes).toBeLessThan(OWNER_FILE_BYTES + LEEWAY_BYTES);
    const list = await timed('sessions, first page of 50', () => store.sessions(ALICE, undefined, 50));
    expect(list.sessions).toHaveLength(50);
    await timed('sessions, a page from the end', () => store.sessions(ALICE, `${String(at(60).getTime())}.c60`, 50));
    await timed('session', () => store.session(ALICE, 'c7'));
    await timed('page', () => store.page(ALICE, 'c7', undefined, 50));
    await timed('thread', () => store.thread(ALICE, 'c7'));
    expect(await timed('begin, refused full', () => begin(store, ALICE, 'new', 'kn', 'refused'))).toBe('full');
    expect(await timed('remove', () => store.remove(ALICE, 'c3', at(9_000)))).toBe('removed');
    expect([store.remove(ALICE, 'c4', at(9_000)), store.remove(ALICE, 'c5', at(9_000))]).toEqual([
      'removed',
      'removed',
    ]);
    await timed('flush (backup of the whole file)', () => store.flush(ALICE));
    await timed('begin, after the remove', () => begun(begin(store, ALICE, 'new', 'kn', 'room again')));
    await timed('finish, a 58 KB message', () =>
      store.finish(ALICE, 'new', 'r-kn', 'done', { parts: text('m'.repeat(32_000)), ...NONE }, at(9_001)),
    );
    await timed('flush again', () => store.flush(ALICE));
    await timed('rename', () => store.rename(ALICE, 'c9', 'renamed', at(9_002)));
    for (const [name, ms] of Object.entries(timings)) expect(ms, name).toBeLessThan(API_CALL_MAX_MS);
  });

  it('the folder at its worst is 252 files and under 16 MiB', async () => {
    const where = place();
    // 249 other people of 1,024 bytes; the owner fills the rest, each reply begun while the sum is under the bound.
    const planted = (MAX_PEOPLE - 1) * 1024;
    for (let i = 0; i < MAX_PEOPLE - 1; i += 1) plantPerson(where.folder, i, 1024);
    let worst = { files: 0, bytes: 0, folders: 0 };
    let measuring = false;
    const measure = (): void => {
      const stats = filesIn(where.folder).map((name) => lstatSync(join(where.folder, name)));
      worst = {
        files: Math.max(worst.files, stats.filter((s) => s.isFile()).length),
        bytes: Math.max(
          worst.bytes,
          stats.reduce((sum, s) => sum + s.size, 0),
        ),
        folders: Math.max(worst.folders, stats.filter((s) => s.isDirectory()).length),
      };
    };
    // The last flush is node:sqlite's own backup, measured after each of its steps: the copy in flight is its partial and
    // that partial's journal, which is there from the first step to the last (one transaction), so a step of 1,024 pages
    // sees it as one of 64 did, with a sixteenth of the folder's reads.
    const store = storeAt(where, {
      backup: async (source, path) => {
        if (!measuring) return sqliteBackup(source, path);
        await sqliteBackup(source, path, { rate: 1024, progress: measure });
        // Its progress is not called after the last step: the whole copy is measured here, before its rename.
        measure();
      },
    });
    // The largest message a reply can be (T5a's): parts of 32,768 bytes and every other field at its limit, in quotes.
    const sources: Source[] = Array.from({ length: 8 }, (_, i) => ({
      n: i + 1,
      title: '"'.repeat(200),
      url: `https://example.com/${'p'.repeat(1000)}${String(i)}`,
      excerpt: '"'.repeat(280),
      cameFrom: `https://example.com/${'f'.repeat(180)}`,
    }));
    const searches: Search[] = Array.from({ length: 5 }, () => ({
      query: '"'.repeat(200),
      at: at(0).toISOString(),
      ok: true,
      results: 999_999_999,
      sites: 999_999_999,
    }));
    const reads: Read[] = Array.from({ length: 3 }, () => ({
      urls: Array.from({ length: 5 }, () => `https://example.com/${'u'.repeat(236)}`),
      at: at(0).toISOString(),
      ok: false,
      chars: 999_999_999,
      failed: 5,
      cameFrom: `https://example.com/${'f'.repeat(180)}`,
    }));
    const big = { parts: [{ kind: 'text', text: 'b'.repeat(32_750) }], sources, searches, reads };
    let round = 0;
    /** The most one round (a send and its reply) has added to the file, and the rounds whose file was flushed. */
    let largest = 0;
    const flushedIn: number[] = [];
    for (;;) {
      const chat = `c${String(round)}`;
      const before = store.usage(ALICE).bytes;
      const result = begin(store, ALICE, chat, `k${String(round)}`, 'q'.repeat(30_000));
      if (typeof result === 'string') {
        expect(result).toBe('folder_full');
        break;
      }
      // In the last round, the copy in the folder is the file before the reply, which then takes it past the bound. A
      // flush is a whole copy of some 7 MB, so it is made only within one round of the bound, where the last round is.
      if (store.usage(ALICE).bytes + planted >= FOLDER_BYTES - largest) {
        await store.flush(ALICE);
        flushedIn.push(round);
      }
      store.finish(ALICE, chat, `r-k${String(round)}`, 'done', big, at(round));
      largest = Math.max(largest, store.usage(ALICE).bytes - before);
      round += 1;
    }
    // The last round's file was flushed: the folder holds the largest file under the bound, as when every round flushed.
    expect(flushedIn.at(-1)).toBe(round - 1);
    expect(jsonBytes(store.thread(ALICE, 'c0')[1])).toBeGreaterThan(MAX_MESSAGE_BYTES - 2_000);
    expect(begin(store, BOB, 'b', 'kb', 'a 251st person')).toBe('folder_full');
    const old = statSync(fileFor(where, ALICE)).size;
    measuring = true;
    await store.flush(ALICE);
    const now = statSync(fileFor(where, ALICE)).size;
    expect(old + planted).toBeLessThan(FOLDER_BYTES);
    expect(now + planted).toBeGreaterThan(FOLDER_BYTES);
    // At its worst the folder held the old file whole beside the new copy and its journal: 252 files.
    expect(worst.files).toBe(MAX_PEOPLE + 2);
    expect(worst.folders).toBe(0);
    expect(worst.bytes).toBe(planted + old + now);
    expect(worst.files).toBeLessThanOrEqual(ASSET_BOUNDS.workspace.maxFiles);
    expect(worst.bytes).toBeLessThanOrEqual((FOLDER_BYTES + LEEWAY_BYTES) * 2);
    expect((FOLDER_BYTES + LEEWAY_BYTES) * 2).toBe(14_942_208);
    expect(ASSET_BOUNDS.workspace.maxBytes).toBe(16 * 1024 * 1024);
    expect(worst.bytes).toBeLessThan(ASSET_BOUNDS.workspace.maxBytes);
  });
});

describe("Chat store: a part's call (R191)", () => {
  it('keeps the call of a text part through update and finish, and refuses one on another kind or of a length outside 1 to 64', () => {
    const store = storeAt(place());
    begin(store, ALICE, 'c1', 'k1', 'hello', at(0));
    const call = '00f067aa0ba902b7';
    store.update(ALICE, 'c1', 'r-k1', { parts: [{ kind: 'text', text: 'Hel', call }] });
    expect(store.thread(ALICE, 'c1')[1]?.parts).toEqual([{ kind: 'text', text: 'Hel', call }]);
    for (const parts of [
      [{ kind: 'widget', call }],
      [{ kind: 'text', text: 'x', call: '' }],
      [{ kind: 'text', text: 'x', call: 'c'.repeat(65) }],
    ]) {
      expect(() => {
        store.update(ALICE, 'c1', 'r-k1', { parts });
      }, JSON.stringify(parts)).toThrow(RangeError);
      expect(() => store.finish(ALICE, 'c1', 'r-k1', 'done', { parts, ...NONE }, at(1)), JSON.stringify(parts)).toThrow(
        RangeError,
      );
    }
    expect(store.thread(ALICE, 'c1')[1]?.parts).toEqual([{ kind: 'text', text: 'Hel', call }]);
    const { message } = store.finish(
      ALICE,
      'c1',
      'r-k1',
      'done',
      { parts: [{ kind: 'text', text: 'Hello', call }], ...NONE },
      at(2),
    );
    expect(message.parts).toEqual([{ kind: 'text', text: 'Hello', call }]);
    expect(store.thread(ALICE, 'c1')[1]?.parts).toEqual([{ kind: 'text', text: 'Hello', call }]);
  });
});

describe('Chat usage event (R171)', () => {
  it('tells of usage when six sevenths of the limit is crossed, in either direction, at the edge', () => {
    // 6 × 7,340,032 / 7 = 6,291,456 exactly: at it is near the limit, a byte under it is not.
    const under = { bytes: 6_291_455, limit: OWNER_FILE_BYTES };
    const at6 = { bytes: 6_291_456, limit: OWNER_FILE_BYTES };
    const over = { bytes: 7_000_000, limit: OWNER_FILE_BYTES };
    expect(usageEvent(under, at6)).toEqual({ t: 'usage', usage: at6 });
    expect(usageEvent(at6, under)).toEqual({ t: 'usage', usage: under });
    expect(usageEvent(at6, over)).toBeUndefined();
    expect(usageEvent(over, at6)).toBeUndefined();
    expect(usageEvent({ bytes: 0, limit: OWNER_FILE_BYTES }, under)).toBeUndefined();
    expect(usageEvent(under, under)).toBeUndefined();
    // A limit not a multiple of 7: 6 × 524,288 / 7 = 449,389.7, so 449,389 is under and 449,390 is near.
    const sharedUnder = { bytes: 449_389, limit: SHARED_FILE_BYTES };
    const sharedAt = { bytes: 449_390, limit: SHARED_FILE_BYTES };
    expect(usageEvent(sharedUnder, sharedAt)).toEqual({ t: 'usage', usage: sharedAt });
    expect(usageEvent(sharedAt, sharedUnder)).toEqual({ t: 'usage', usage: sharedUnder });
    expect(usageEvent(sharedUnder, sharedUnder)).toBeUndefined();
  });
});

describe('Chat live replies', () => {
  it('maps a reply by person and chat, and a stop reaches only the reply it names', () => {
    const live = new Live();
    const first = new AbortController();
    const other = new AbortController();
    live.add(ALICE, 'c1', 'r1', first);
    live.add(BOB, 'c1', 'r9', other);
    expect([live.answering(ALICE, 'c1'), live.answering(BOB, 'c1'), live.answering(ALICE, 'c2')]).toEqual([
      'r1',
      'r9',
      undefined,
    ]);
    // A stop for another reply id, or another chat, stops nothing.
    expect(live.stop(ALICE, 'c1', 'r0')).toBe(false);
    expect(live.stop(ALICE, 'c2')).toBe(false);
    expect(first.signal.aborted).toBe(false);
    expect(live.stop(ALICE, 'c1', 'r1')).toBe(true);
    expect([first.signal.aborted, other.signal.aborted]).toEqual([true, false]);
    // The stopped reply is still live until its writer removes it; a stop of an earlier reply then reaches no later one.
    expect(live.answering(ALICE, 'c1')).toBe('r1');
    live.remove(ALICE, 'c1', 'r1');
    expect(live.answering(ALICE, 'c1')).toBeUndefined();
    const next = new AbortController();
    live.add(ALICE, 'c1', 'r2', next);
    expect(live.stop(ALICE, 'c1', 'r1')).toBe(false);
    expect(next.signal.aborted).toBe(false);
    // A remove of a reply id that is not live changes nothing.
    live.remove(ALICE, 'c1', 'r1');
    live.remove(BOB, 'c1', 'r2');
    expect([live.answering(ALICE, 'c1'), live.answering(BOB, 'c1')]).toEqual(['r2', 'r9']);
    expect(live.stop(ALICE, 'c1')).toBe(true);
    expect(next.signal.aborted).toBe(true);
    expect(live.stop(BOB, 'c1')).toBe(true);
  });

  it('refuses a second live reply in one chat of one person', () => {
    const live = new Live();
    live.add(ALICE, 'c1', 'r1', new AbortController());
    expect(() => {
      live.add(ALICE, 'c1', 'r2', new AbortController());
    }).toThrow();
    live.add(ALICE, 'c2', 'r3', new AbortController());
    live.add(BOB, 'c1', 'r4', new AbortController());
    expect(live.answering(ALICE, 'c2')).toBe('r3');
  });
});
