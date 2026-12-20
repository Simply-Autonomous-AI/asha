// Chat's store (docs/plans/chat.md; part 3 tasks, 1.6 and 1.7, T5b; R114 N1, R126 O2, O8): one SQLite database file a
// person, `<folder>/u-<first 32 hex of sha256(user)>.db`, so that erasing a person removes files and leaves every other
// file the same file (the daemon's check of an erase, `subsetProblem`, src/daemon/agents/index.ts). A person's file is
// copied to a working copy in a temporary folder on their first use and kept open; `flush` writes a whole copy of it to
// `<name>.partial` and renames that over `<name>`, so the file the daemon's checkpoint copies is whole at every moment.
//
// Every row carries its user and every statement names it: a row of another user planted in a person's file is never
// read, changed or counted. The limits are 1.3's: a person's file (`limitOf`), the folder's sum, the people; a reply once
// begun is finished whatever the size.
//
// Loaded by `node --experimental-strip-types` (api.ts reaches it through the routes): `import type`, no enum, no
// parameter property, and `node:sqlite` is taken only inside the function that opens a database or backs one up.

import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';

import { byCodeUnit } from '../../../src/shared/order.js';
import { NAME_PATTERN } from '../../../src/shared/protocol.js';
import { isSharedUser } from '../../../src/shared/shared-user.js';

import {
  FOLDER_BYTES,
  MAX_PAGE_BYTES,
  MAX_PAGE_ITEMS,
  MAX_PEOPLE,
  MAX_TITLE_CHARS,
  REFIT_MESSAGE_BYTES,
} from './types.js';
import { callFits, fitParts, jsonBytes } from './types.js';
import type { Message, MessageState, Part, Read, Search, Session, Source, Usage } from './types.js';

/** What `begin` gives: the two rows and the chat, the reply row of a key already sent, or a refusal. */
export type Begun =
  { user: Message; reply: Message; session: Session } | { duplicate: Message } | 'deleted' | 'full' | 'folder_full';

/** The fields a reply gathers while it is written. */
type ReplyFields = Pick<Message, 'parts' | 'sources' | 'searches' | 'reads'>;

/** The store (plan 1.6): T8's routes, T18's loop and T21's world build against exactly this. */
export interface Store {
  /** The person's working file: 0 bytes and no file for a person with none. */
  usage(user: string): Usage;
  /** A page of the person's chats, newest use first; `next` is the cursor of the last when more remain. */
  sessions(user: string, before: string | undefined, limit: number): { sessions: Session[]; next?: string };
  session(user: string, id: string): Session | undefined;
  /** A page of a chat's messages, newest first, at most MAX_PAGE_BYTES of them but always one; undefined for no chat. */
  page(
    user: string,
    chat: string,
    before: number | undefined,
    limit: number,
  ): { messages: Message[]; next?: number } | undefined;
  /** Every row of a chat, oldest first: T9's window is the only cutting. */
  thread(user: string, chat: string): Message[];
  /** One synchronous transaction: the person's row and an `answering` reply, or what refuses them. */
  begin(
    user: string,
    chat: string,
    key: string,
    conversation: string,
    text: string,
    now: Date,
    ids: { user: string; reply: string },
  ): Begun;
  /** Deletes an interrupted reply, inserts a new `answering` one in its place, keeps the person's row. */
  restart(user: string, chat: string, key: string, replyId: string, now: Date): Message;
  update(user: string, chat: string, replyId: string, patch: Partial<ReplyFields>): void;
  finish(
    user: string,
    chat: string,
    replyId: string,
    state: 'done' | 'stopped' | 'failed',
    fields: ReplyFields,
    now: Date,
  ): { message: Message; session: Session };
  rename(user: string, chat: string, title: string, now: Date): Session | undefined;
  /**
   * Makes a chat, or answers the one there is, changing nothing of it (R164). A title given is the person's, as a rename's;
   * without one the chat's first text names it. Throws ChatDeleted for a deleted id, StoreFull or FolderFull as begin
   * refuses, and RangeError for a title of no characters.
   */
  create(user: string, id: string, title: string | undefined, now: Date): Session;
  /** Sets whether older messages were left out of the chat's last answer (R164): the session as it then is; undefined for no chat. */
  leftOut(user: string, chat: string, value: boolean): Session | undefined;
  /**
   * A tombstone: the id is kept, so a later send to it is refused; its text is not. The id is kept also when there is no
   * chat (`absent`), for a person who has a file (R199); a person with no file gets none.
   */
  remove(user: string, chat: string, now: Date): 'removed' | 'absent';
  /** Resolves when a backup begun after the call is written and renamed over the person's file (plan 1.7). */
  flush(user: string): Promise<void>;
  /** Closes every database and deletes the working copies; every call after it throws. */
  close(): void;
}

/** What a store is opened with: the persisted folder, the temporary one, each person's limit, and where it logs. */
export interface StoreOptions {
  readonly folder: string;
  readonly temp: string;
  readonly limitOf: (user: string) => number;
  /** One line a call: never a user, only a file's name, which is a hash of one. */
  readonly log: (event: string, fields: Readonly<Record<string, unknown>>) => void;
  /** Opens a database file: node:sqlite's own by default; a test counts the handles. */
  readonly open?: (path: string) => DatabaseSync;
  /** Writes a whole copy of `source` to `path`: node:sqlite's `backup` by default; a test yields between its pages. */
  readonly backup?: (source: DatabaseSync, path: string) => Promise<unknown>;
}

/** Any call on a person whose file will not open (plan 1.7): every route answers `store_damaged` for that person alone. */
export class StoreDamaged extends Error {
  override readonly name = 'StoreDamaged';
  /** The file's name, which names no user. */
  readonly file: string;
  constructor(file: string, cause: unknown) {
    super(`${file} cannot be opened`, { cause });
    this.file = file;
  }
}

/** `create` of a chat that was deleted (R164): the route answers `chat_deleted`. */
export class ChatDeleted extends Error {
  override readonly name = 'ChatDeleted';
}

/** `create` when the person's file is at their limit: the route answers `store_full`. */
export class StoreFull extends Error {
  override readonly name = 'StoreFull';
}

/** `create` when the folder is at its sum or a 251st person asks: the route answers `folder_full`. */
export class FolderFull extends Error {
  override readonly name = 'FolderFull';
}

/** A list's cursor that no list gave: the route answers `bad_cursor`. */
export class BadCursor extends Error {
  override readonly name = 'BadCursor';
}

/** The schema this store writes and reads; a file of another is damaged to it. */
const SCHEMA = 1;
/** A page of 1 KiB: a person's empty file is 10 KiB, so the 250 people fit the folder's sum (4 KiB pages: 40 KiB each, 9.8 MiB). */
const PAGE_BYTES = 1024;
/** The working copy's page cache, in KiB (plan 1.7: 256 KiB); a negative `cache_size` is KiB. */
const CACHE_KIB = 256;
/** The words a chat is called when its first text has none. */
const UNTITLED = 'New chat';

/** The hex of the user's sha256 a person's file name carries. */
const HASH_HEX = 32;

/** What the folder keeps for the owner alone (R165 a): a person the owner invited is refused a write over the sum less this. */
const OWNER_RESERVE_BYTES = 1_048_576;

/** The deleted ids a person's file keeps (R165 b): the newest; an older id may be used again. */
const KEPT_DELETED = 500;

const NOT_A_USER = 'the user is not a user ID';

/**
 * A person's file name: `u-` and the first 32 hex of the sha256 of the user, `.db`. Shared by `erase-user`. A user that is
 * not a user ID (NAME_PATTERN, the pattern `erase-user` checks) is a defect of the caller: RangeError.
 */
export function fileOf(user: string): string {
  if (!NAME_PATTERN.test(user)) throw new RangeError(NOT_A_USER);
  return `u-${createHash('sha256').update(user).digest('hex').slice(0, HASH_HEX)}.db`;
}

/**
 * A person's file found in the folder. Matches "u-0123456789abcdef0123456789abcdef.db"; rejects "u-0123.db", upper-case hex
 * and "u-0123456789abcdef0123456789abcdef.db.partial".
 * https://regex101.com/?flavor=javascript&regex=%5Eu-%5B0-9a-f%5D%7B32%7D%5C.db%24&testString=u-0123456789abcdef0123456789abcdef.db%0Au-0123.db
 */
const PERSON_FILE = /^u-[0-9a-f]{32}\.db$/u;

/**
 * A copy in flight: a person's file name and `.partial`, or that copy's journal, `.partial-journal`. Matches
 * "u-0123456789abcdef0123456789abcdef.db.partial" and "u-0123456789abcdef0123456789abcdef.db.partial-journal"; rejects
 * "notes.partial", "u-0123.db.partial" and "u-0123456789abcdef0123456789abcdef.db.partial-wal".
 * https://regex101.com/?flavor=javascript&regex=%5Eu-%5B0-9a-f%5D%7B32%7D%5C.db%5C.partial(-journal)%3F%24&testString=u-0123456789abcdef0123456789abcdef.db.partial%0Au-0123456789abcdef0123456789abcdef.db.partial-journal%0Anotes.partial
 */
const PARTIAL_FILE = /^u-[0-9a-f]{32}\.db\.partial(-journal)?$/u;

/**
 * A list's cursor: the chat's `usedAt` in ms since the epoch, a dot, its id (T2's `readList`). Matches
 * "1797328800000.c1-ab_9", rejects "01.a", "1.a b" and 17 digits.
 * https://regex101.com/?flavor=javascript&regex=%5E(0%7C%5B1-9%5D%5Cd%7B0%2C15%7D)%5C.(%5BA-Za-z0-9_-%5D%7B1%2C64%7D)%24&testString=1797328800000.c1-ab_9%0A01.a
 */
const CURSOR = /^(0|[1-9]\d{0,15})\.([A-Za-z0-9_-]{1,64})$/u;

const CREATE = `
  CREATE TABLE meta (schema INTEGER NOT NULL);
  CREATE TABLE chats (
    user TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, title_set INTEGER NOT NULL, created_at TEXT NOT NULL,
    used_at TEXT NOT NULL, older_left_out INTEGER NOT NULL, PRIMARY KEY (user, id));
  CREATE TABLE messages (
    user TEXT NOT NULL, chat TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, role TEXT NOT NULL, parts TEXT NOT NULL,
    state TEXT NOT NULL, at TEXT NOT NULL, key TEXT, conversation TEXT, interrupted INTEGER NOT NULL, sources TEXT NOT NULL,
    searches TEXT NOT NULL, reads TEXT NOT NULL, PRIMARY KEY (user, chat, seq), UNIQUE (user, chat, key));
  CREATE TABLE deleted (user TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (user, id));
  INSERT INTO meta (schema) VALUES (${String(SCHEMA)});`;

/** A chat with what a Session counts, every count naming the chat's user. */
const SESSION_COLUMNS = `c.id, c.title, c.created_at, c.used_at, c.older_left_out,
  (SELECT COUNT(*) FROM messages m WHERE m.user = c.user AND m.chat = c.id) AS messages,
  EXISTS (SELECT 1 FROM messages m WHERE m.user = c.user AND m.chat = c.id AND m.state = 'answering') AS answering`;
const MESSAGE_COLUMNS = 'seq, id, role, parts, state, at, conversation, interrupted, sources, searches, reads';

type Row = Record<string, SQLOutputValue>;

function stringOf(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new TypeError(`column ${column} is not text`);
  return value;
}

function numberOf(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number') throw new TypeError(`column ${column} is not a number`);
  return value;
}

function sessionOf(row: Row): Session {
  return {
    id: stringOf(row, 'id'),
    title: stringOf(row, 'title'),
    createdAt: stringOf(row, 'created_at'),
    usedAt: stringOf(row, 'used_at'),
    messages: numberOf(row, 'messages'),
    answering: numberOf(row, 'answering') === 1,
    olderLeftOut: numberOf(row, 'older_left_out') === 1,
  };
}

function messageOf(row: Row): Message {
  const role = stringOf(row, 'role');
  if (role !== 'user' && role !== 'assistant') throw new TypeError(`a message's role is ${role}`);
  const conversation = row['conversation'];
  return {
    id: stringOf(row, 'id'),
    seq: numberOf(row, 'seq'),
    role,
    parts: JSON.parse(stringOf(row, 'parts')) as Part[],
    state: stringOf(row, 'state') as MessageState,
    at: stringOf(row, 'at'),
    sources: JSON.parse(stringOf(row, 'sources')) as Source[],
    searches: JSON.parse(stringOf(row, 'searches')) as Search[],
    reads: JSON.parse(stringOf(row, 'reads')) as Read[],
    ...(typeof conversation === 'string' ? { conversation } : {}),
    ...(numberOf(row, 'interrupted') === 1 ? { interrupted: true as const } : {}),
  };
}

/**
 * A run of spaces, tabs and line ends. Matches " " and "\n\n\t"; rejects "a".
 * https://regex101.com/?flavor=javascript&regex=%5Cs%2B&flags=gu&testString=two%0A%0Alines%20%20here
 */
const SPACES = /\s+/gu;

/**
 * A chat's title (plan T5b): the first 60 characters of the person's first text, every run of spaces and lines one space,
 * cut at the last whole word; a word longer than that is cut at 60. A text with no words gives "New chat".
 */
function titleOf(text: string): string {
  const words = Array.from(text.replace(SPACES, ' ').trim());
  if (words.length === 0) return UNTITLED;
  if (words.length <= MAX_TITLE_CHARS) return words.join('');
  const head = words.slice(0, MAX_TITLE_CHARS).join('');
  if (words[MAX_TITLE_CHARS] === ' ') return head;
  const space = head.lastIndexOf(' ');
  return space > 0 ? head.slice(0, space) : head;
}

/** A title the person gave (a rename, a create): trimmed and cut to 60 characters; none left is a RangeError. */
function givenTitle(title: string): string {
  const named = Array.from(title.trim()).slice(0, MAX_TITLE_CHARS).join('');
  if (named === '') throw new RangeError('a title has 1 to 60 characters');
  return named;
}

/** Runs `work` in one transaction of `db`: all of it is written, or, when it throws, none of it. */
function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** A reply's parts as R191 has their calls, or a RangeError: a call on a part not of kind `text`, or outside 1 to 64 characters. */
function callsFit(parts: readonly Part[]): void {
  if (!parts.every(callFits))
    throw new RangeError("a part's call is on a part that is not text, or is not 1 to 64 characters");
}

/** The bytes of a database: its pages. A flushed copy has the same pages. */
function bytesOf(db: DatabaseSync): number {
  const count = db.prepare('PRAGMA page_count').get();
  const size = db.prepare('PRAGMA page_size').get();
  if (count === undefined || size === undefined) throw new TypeError('a database gave no page count');
  return numberOf(count, 'page_count') * numberOf(size, 'page_size');
}

/** One person known to the store: by their file's name, since a file found at start names no user. */
interface Person {
  readonly name: string;
  /** The working copy, once opened. */
  db: DatabaseSync | undefined;
  /** Set when the file would not open: every call for the person throws it. */
  damaged: StoreDamaged | undefined;
  /** The size of the person's file in the folder: found at start, then the size of each copy renamed over it. */
  flushed: number;
  /** A backup asked for and not yet begun: every flush until it begins shares it. */
  next: Promise<void> | undefined;
}

/** node:sqlite's own opener; the module is taken here, when a database is opened, never when this file loads. */
function sqliteOpen(path: string): DatabaseSync {
  const sqlite = process.getBuiltinModule('node:sqlite');
  return new sqlite.DatabaseSync(path);
}

/** node:sqlite's own backup, taken when a backup runs. */
function sqliteBackup(source: DatabaseSync, path: string): Promise<void> {
  const sqlite = process.getBuiltinModule('node:sqlite');
  return sqlite.backup(source, path);
}

class FileStore implements Store {
  readonly #folder: string;
  readonly #temp: string;
  readonly #limitOf: (user: string) => number;
  readonly #log: StoreOptions['log'];
  readonly #open: (path: string) => DatabaseSync;
  readonly #backup: (source: DatabaseSync, path: string) => Promise<unknown>;
  readonly #people = new Map<string, Person>();
  /** The backups, one at a time across all people, so that at most one `.partial` is in the folder. */
  #backups: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: StoreOptions) {
    this.#folder = options.folder;
    this.#temp = options.temp;
    this.#limitOf = options.limitOf;
    this.#log = options.log;
    this.#open = options.open ?? sqliteOpen;
    this.#backup = options.backup ?? sqliteBackup;
    this.#list();
  }

  /** The folder at start (plan 1.7), listed once: people by their files, stale copies in flight deleted, nothing opened. */
  #list(): void {
    let names: string[];
    try {
      names = readdirSync(this.#folder).toSorted(byCodeUnit);
    } catch (error) {
      // A container with no persisted folder yet has nobody in it; any other failure is the start's.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const name of names) {
      const path = join(this.#folder, name);
      if (PARTIAL_FILE.test(name)) {
        rmSync(path);
        this.#log('chat.store_partial_removed', { name });
      } else if (PERSON_FILE.test(name) && statSync(path).isFile()) {
        this.#people.set(name, {
          name,
          db: undefined,
          damaged: undefined,
          flushed: statSync(path).size,
          next: undefined,
        });
      } else {
        this.#log('chat.store_unknown_name', { name });
      }
    }
  }

  /** Opens a database file with the working copy's settings; the handle is closed if they cannot be set. */
  #openFile(path: string): DatabaseSync {
    const db = this.#open(path);
    try {
      // The journal is in memory and nothing is synced: the working copy is temporary, and what lasts is the flushed copy.
      // A transaction that throws is still rolled back whole; a process that dies takes its working copy with it.
      db.exec(
        `PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA secure_delete = ON; PRAGMA cache_size = -${String(CACHE_KIB)};`,
      );
    } catch (error) {
      db.close();
      throw error;
    }
    return db;
  }

  /**
   * The person's working copy, opened on their first use: copied from the folder, checked whole, its answering rows
   * marked interrupted (a reply this process never began cannot still be written). Undefined for a person with no file.
   */
  #db(user: string): DatabaseSync | undefined {
    if (this.#closed) throw new Error('the store is closed');
    const person = this.#people.get(fileOf(user));
    if (person === undefined) return undefined;
    if (person.damaged !== undefined) throw person.damaged;
    if (person.db !== undefined) return person.db;
    const path = join(this.#temp, person.name);
    let db: DatabaseSync | undefined;
    try {
      copyFileSync(join(this.#folder, person.name), path);
      db = this.#openFile(path);
      const check = db.prepare('PRAGMA quick_check').all();
      if (check.length !== 1 || check[0]?.['quick_check'] !== 'ok') throw new Error('quick_check found faults');
      const schema = db.prepare('SELECT schema FROM meta').all();
      if (schema.length !== 1 || schema[0]?.['schema'] !== SCHEMA) throw new Error('the file is not of this schema');
      const marked = db
        .prepare("UPDATE messages SET state = 'failed', interrupted = 1 WHERE user = ? AND state = 'answering'")
        .run(user);
      if (marked.changes > 0)
        this.#log('chat.store_interrupted', { file: person.name, replies: Number(marked.changes) });
    } catch (error) {
      db?.close();
      rmSync(path, { force: true });
      person.damaged = new StoreDamaged(person.name, error);
      this.#log('chat.store_damaged', {
        file: person.name,
        error: error instanceof Error ? error.message : String(error),
      });
      throw person.damaged;
    }
    person.db = db;
    return db;
  }

  /** A new person's file: the settings that must precede the first table, then the tables. */
  #create(user: string): DatabaseSync {
    const name = fileOf(user);
    const path = join(this.#temp, name);
    rmSync(path, { force: true });
    const db = this.#openFile(path);
    try {
      db.exec(`PRAGMA page_size = ${String(PAGE_BYTES)}; PRAGMA auto_vacuum = FULL;`);
      inTransaction(db, () => {
        db.exec(CREATE);
      });
    } catch (error) {
      db.close();
      rmSync(path, { force: true });
      throw error;
    }
    this.#people.set(name, { name, db, damaged: undefined, flushed: 0, next: undefined });
    return db;
  }

  /**
   * The folder's sum: for each person the larger of their working copy and their file in the folder, which stays as it was
   * until a copy is renamed over it (a remove frees nothing in the folder before its flush).
   */
  #sum(): number {
    return [...this.#people.values()].reduce(
      (sum, person) => sum + Math.max(person.flushed, person.db === undefined ? 0 : bytesOf(person.db)),
      0,
    );
  }

  #session(db: DatabaseSync, user: string, chat: string): Session | undefined {
    const row = db.prepare(`SELECT ${SESSION_COLUMNS} FROM chats c WHERE c.user = ? AND c.id = ?`).get(user, chat);
    return row === undefined ? undefined : sessionOf(row);
  }

  #message(
    db: DatabaseSync,
    user: string,
    chat: string,
    where: string,
    ...values: SQLInputValue[]
  ): Message | undefined {
    const row = db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE user = ? AND chat = ? AND ${where}`)
      .get(user, chat, ...values);
    return row === undefined ? undefined : messageOf(row);
  }

  /** The reply being written, or a throw: a reply id that is not an answering reply of this person's chat is a defect. */
  #answering(db: DatabaseSync, user: string, chat: string, replyId: string): Message {
    const reply = this.#message(db, user, chat, "id = ? AND role = 'assistant' AND state = 'answering'", replyId);
    if (reply === undefined) throw new Error(`${replyId} is no reply being written in that chat`);
    return reply;
  }

  #insert(db: DatabaseSync, user: string, chat: string, message: Message, key: string | null): void {
    db.prepare(
      `INSERT INTO messages (user, chat, seq, id, role, parts, state, at, key, conversation, interrupted, sources, searches, reads)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      user,
      chat,
      message.seq,
      message.id,
      message.role,
      JSON.stringify(message.parts),
      message.state,
      message.at,
      key,
      message.conversation ?? null,
      JSON.stringify(message.sources),
      JSON.stringify(message.searches),
      JSON.stringify(message.reads),
    );
  }

  #used(db: DatabaseSync, user: string, chat: string, now: Date): void {
    db.prepare('UPDATE chats SET used_at = ? WHERE user = ? AND id = ?').run(now.toISOString(), user, chat);
  }

  /**
   * What refuses a write that adds to a person's file: for a new person (no `db`) the 251st person or the folder at its sum;
   * for a known one their file at its limit, then the folder at its sum. A person the owner invited (the shared user that
   * picks a shared person's limit) never takes the last place, and stops once the sum is over the owner's reserve (R165 a).
   */
  #room(db: DatabaseSync | undefined, user: string): 'full' | 'folder_full' | undefined {
    const invited = isSharedUser(user);
    const places = invited ? MAX_PEOPLE - 1 : MAX_PEOPLE;
    let refused: 'full' | 'folder_full' | undefined;
    if (db === undefined) refused = this.#people.size >= places ? 'folder_full' : undefined;
    else if (bytesOf(db) >= this.#limitOf(user)) refused = 'full';
    const sum = this.#sum();
    const over = invited ? sum > FOLDER_BYTES - OWNER_RESERVE_BYTES : sum >= FOLDER_BYTES;
    return refused ?? (over ? 'folder_full' : undefined);
  }

  /**
   * What answers a known person's begin before anything is written: a deleted chat, the reply row of a key already sent
   * (a duplicate is answered at any size, since it writes nothing), the person's file at its limit, the folder at its sum.
   */
  #refusedKnown(db: DatabaseSync, user: string, chat: string, key: string): Begun | undefined {
    const deleted = db.prepare('SELECT 1 FROM deleted WHERE user = ? AND id = ?').get(user, chat) !== undefined;
    const sent = deleted ? undefined : this.#message(db, user, chat, 'key = ?', key);
    const reply =
      sent === undefined ? undefined : this.#message(db, user, chat, "seq = ? AND role = 'assistant'", sent.seq + 1);
    if (sent !== undefined && reply === undefined) throw new Error(`the reply to ${key} is missing`);
    let refused: Begun | undefined;
    if (deleted) refused = 'deleted';
    else if (reply !== undefined) refused = { duplicate: reply };
    else refused = this.#room(db, user);
    return refused;
  }

  usage(user: string): Usage {
    const db = this.#db(user);
    return { bytes: db === undefined ? 0 : bytesOf(db), limit: this.#limitOf(user) };
  }

  sessions(user: string, before: string | undefined, limit: number): { sessions: Session[]; next?: string } {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_ITEMS)
      throw new RangeError(`a limit of ${String(limit)}`);
    let after: { at: string; id: string } | undefined;
    if (before !== undefined) {
      const match = CURSOR.exec(before);
      const at = match === null ? Number.NaN : Number(match[1]);
      const id = match?.[2];
      if (id === undefined || !Number.isFinite(new Date(at).getTime())) throw new BadCursor(`${before} is no cursor`);
      after = { at: new Date(at).toISOString(), id };
    }
    const db = this.#db(user);
    if (db === undefined) return { sessions: [] };
    const rows = db
      .prepare(
        `SELECT ${SESSION_COLUMNS} FROM chats c WHERE c.user = ?
           AND (? IS NULL OR c.used_at < ? OR (c.used_at = ? AND c.id < ?))
         ORDER BY c.used_at DESC, c.id DESC LIMIT ?`,
      )
      .all(user, after?.at ?? null, after?.at ?? null, after?.at ?? null, after?.id ?? null, limit + 1);
    const sessions = rows.slice(0, limit).map(sessionOf);
    const last = sessions.at(-1);
    return rows.length > limit && last !== undefined
      ? { sessions, next: `${String(Date.parse(last.usedAt))}.${last.id}` }
      : { sessions };
  }

  session(user: string, id: string): Session | undefined {
    const db = this.#db(user);
    return db === undefined ? undefined : this.#session(db, user, id);
  }

  page(
    user: string,
    chat: string,
    before: number | undefined,
    limit: number,
  ): { messages: Message[]; next?: number } | undefined {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_ITEMS)
      throw new RangeError(`a limit of ${String(limit)}`);
    const db = this.#db(user);
    if (db === undefined || this.#session(db, user, chat) === undefined) return undefined;
    const rows = db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE user = ? AND chat = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
      )
      .all(user, chat, before ?? Number.MAX_SAFE_INTEGER, limit + 1)
      .map(messageOf);
    // The newest first, while their JSON (the array's brackets and a comma between) is within the page's bytes; one always.
    const messages: Message[] = [];
    let bytes = 2;
    for (const message of rows.slice(0, limit)) {
      const size = jsonBytes(message) + (messages.length > 0 ? 1 : 0);
      if (messages.length > 0 && bytes + size > MAX_PAGE_BYTES) break;
      messages.push(message);
      bytes += size;
    }
    const last = messages.at(-1);
    return rows.length > messages.length && last !== undefined ? { messages, next: last.seq } : { messages };
  }

  thread(user: string, chat: string): Message[] {
    const db = this.#db(user);
    if (db === undefined) return [];
    return db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE user = ? AND chat = ? ORDER BY seq`)
      .all(user, chat)
      .map(messageOf);
  }

  begin(
    user: string,
    chat: string,
    key: string,
    conversation: string,
    text: string,
    now: Date,
    ids: { user: string; reply: string },
  ): Begun {
    const known = this.#db(user);
    const refused = known === undefined ? this.#room(undefined, user) : this.#refusedKnown(known, user, chat, key);
    // A person's first begin, not refused, creates their file.
    return refused ?? this.#rows(known ?? this.#create(user), { user, chat, key, conversation, text, now, ids });
  }

  /** begin's writes, in one transaction: the chat made or used, the person's row and the reply's. */
  #rows(
    db: DatabaseSync,
    asking: {
      readonly user: string;
      readonly chat: string;
      readonly key: string;
      readonly conversation: string;
      readonly text: string;
      readonly now: Date;
      readonly ids: { user: string; reply: string };
    },
  ): Begun {
    const { user, chat, key, conversation, text, now, ids } = asking;
    return inTransaction(db, () => {
      const at = now.toISOString();
      const top = db.prepare('SELECT MAX(seq) AS seq FROM messages WHERE user = ? AND chat = ?').get(user, chat);
      const seq = typeof top?.['seq'] === 'number' ? top['seq'] : 0;
      const made = this.#session(db, user, chat);
      if (made === undefined) {
        db.prepare(
          'INSERT INTO chats (user, id, title, title_set, created_at, used_at, older_left_out) VALUES (?, ?, ?, 0, ?, ?, 0)',
        ).run(user, chat, titleOf(text), at, at);
      } else {
        this.#used(db, user, chat, now);
        // A chat `create` made with no title of the person's is named by its first text, as any chat is.
        if (made.messages === 0)
          db.prepare('UPDATE chats SET title = ? WHERE user = ? AND id = ? AND title_set = 0').run(
            titleOf(text),
            user,
            chat,
          );
      }
      const empty = { sources: [], searches: [], reads: [], conversation, at };
      const asked: Message = {
        id: ids.user,
        seq: seq + 1,
        role: 'user',
        parts: [{ kind: 'text', text }],
        state: 'done',
        ...empty,
      };
      const reply: Message = {
        id: ids.reply,
        seq: seq + 2,
        role: 'assistant',
        parts: [],
        state: 'answering',
        ...empty,
      };
      this.#insert(db, user, chat, asked, key);
      this.#insert(db, user, chat, reply, null);
      const session = this.#session(db, user, chat);
      if (session === undefined) throw new Error('a chat just written is not there');
      return { user: asked, reply, session };
    });
  }

  restart(user: string, chat: string, key: string, replyId: string, now: Date): Message {
    const db = this.#db(user);
    if (db === undefined) throw new Error('a person with no file has no reply to restart');
    return inTransaction(db, () => {
      const asked = this.#message(db, user, chat, 'key = ?', key);
      if (asked === undefined) throw new Error(`${key} was never sent in that chat`);
      const old = this.#message(db, user, chat, "seq = ? AND role = 'assistant'", asked.seq + 1);
      if (old?.interrupted !== true) throw new Error(`the reply to ${key} was not interrupted`);
      db.prepare('DELETE FROM messages WHERE user = ? AND chat = ? AND seq = ?').run(user, chat, old.seq);
      const reply: Message = {
        id: replyId,
        seq: old.seq,
        role: 'assistant',
        parts: [],
        state: 'answering',
        at: now.toISOString(),
        sources: [],
        searches: [],
        reads: [],
        ...(asked.conversation === undefined ? {} : { conversation: asked.conversation }),
      };
      this.#insert(db, user, chat, reply, null);
      this.#used(db, user, chat, now);
      return reply;
    });
  }

  update(user: string, chat: string, replyId: string, patch: Partial<ReplyFields>): void {
    callsFit(patch.parts ?? []);
    const db = this.#db(user);
    if (db === undefined) throw new Error('a person with no file has no reply being written');
    inTransaction(db, () => {
      this.#answering(db, user, chat, replyId);
      const json = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));
      db.prepare(
        `UPDATE messages SET parts = COALESCE(?, parts), sources = COALESCE(?, sources), searches = COALESCE(?, searches),
           reads = COALESCE(?, reads) WHERE user = ? AND chat = ? AND id = ?`,
      ).run(json(patch.parts), json(patch.sources), json(patch.searches), json(patch.reads), user, chat, replyId);
    });
  }

  finish(
    user: string,
    chat: string,
    replyId: string,
    state: 'done' | 'stopped' | 'failed',
    fields: ReplyFields,
    now: Date,
  ): { message: Message; session: Session } {
    callsFit(fields.parts);
    const db = this.#db(user);
    if (db === undefined) throw new Error('a person with no file has no reply being written');
    return inTransaction(db, () => {
      const reply = this.#answering(db, user, chat, replyId);
      const whole: Message = { ...reply, ...fields, state, at: now.toISOString() };
      // Over 60,000 bytes (R126 O2), the parts are fitted to what the other fields leave: the message is then at most that.
      const others = jsonBytes({ ...whole, parts: [] }) - jsonBytes([]);
      const message =
        jsonBytes(whole) > REFIT_MESSAGE_BYTES
          ? { ...whole, parts: fitParts(whole.parts, REFIT_MESSAGE_BYTES - others) }
          : whole;
      db.prepare(
        `UPDATE messages SET parts = ?, sources = ?, searches = ?, reads = ?, state = ?, at = ?
         WHERE user = ? AND chat = ? AND id = ?`,
      ).run(
        JSON.stringify(message.parts),
        JSON.stringify(message.sources),
        JSON.stringify(message.searches),
        JSON.stringify(message.reads),
        state,
        message.at,
        user,
        chat,
        replyId,
      );
      this.#used(db, user, chat, now);
      const session = this.#session(db, user, chat);
      if (session === undefined) throw new Error('a chat with a reply being written is not there');
      return { message, session };
    });
  }

  rename(user: string, chat: string, title: string, now: Date): Session | undefined {
    const named = givenTitle(title);
    const db = this.#db(user);
    if (db === undefined) return undefined;
    return inTransaction(db, () => {
      const changed = db
        .prepare('UPDATE chats SET title = ?, title_set = 1, used_at = ? WHERE user = ? AND id = ?')
        .run(named, now.toISOString(), user, chat);
      return changed.changes === 0 ? undefined : this.#session(db, user, chat);
    });
  }

  create(user: string, id: string, title: string | undefined, now: Date): Session {
    const named = title === undefined ? undefined : givenTitle(title);
    const known = this.#db(user);
    if (known !== undefined) {
      if (known.prepare('SELECT 1 FROM deleted WHERE user = ? AND id = ?').get(user, id) !== undefined)
        throw new ChatDeleted(`${id} was deleted`);
      // A repeat writes nothing, so it is answered whatever the room.
      const there = this.#session(known, user, id);
      if (there !== undefined) return there;
    }
    const room = this.#room(known, user);
    if (room === 'full') throw new StoreFull("the person's chats are at their limit");
    if (room === 'folder_full') throw new FolderFull('the folder has no room for this');
    const db = known ?? this.#create(user);
    return inTransaction(db, () => {
      const at = now.toISOString();
      db.prepare(
        'INSERT INTO chats (user, id, title, title_set, created_at, used_at, older_left_out) VALUES (?, ?, ?, ?, ?, ?, 0)',
      ).run(user, id, named ?? UNTITLED, named === undefined ? 0 : 1, at, at);
      const session = this.#session(db, user, id);
      if (session === undefined) throw new Error('a chat just written is not there');
      return session;
    });
  }

  leftOut(user: string, chat: string, value: boolean): Session | undefined {
    const db = this.#db(user);
    const session = db === undefined ? undefined : this.#session(db, user, chat);
    if (db === undefined || session === undefined || session.olderLeftOut === value) return session;
    return inTransaction(db, () => {
      db.prepare('UPDATE chats SET older_left_out = ? WHERE user = ? AND id = ?').run(value ? 1 : 0, user, chat);
      return this.#session(db, user, chat);
    });
  }

  remove(user: string, chat: string, now: Date): 'removed' | 'absent' {
    const db = this.#db(user);
    // A person with no file has no chat to remove and none to list: they get no file, and no tombstone. A delivery already
    // queued for them is delivered once as it was (docs/architecture/transcripts.md), so a first chat deleted before its first
    // reply began can come back with its queued message: a known limit (docs/architecture/modules-chat.md), not built for.
    if (db === undefined) return 'absent';
    return inTransaction(db, () => {
      const there = this.#session(db, user, chat) !== undefined;
      if (there) {
        // secure_delete writes zeros over what is freed, and auto_vacuum gives the pages back: no byte of the text is left.
        db.prepare('DELETE FROM messages WHERE user = ? AND chat = ?').run(user, chat);
        db.prepare('DELETE FROM chats WHERE user = ? AND id = ?').run(user, chat);
      }
      // The id is kept whether or not the chat was there yet: a send that waits in the queue for a chat deleted before its
      // first reply began would otherwise make it again (R199). It asks no room: a person at their limit can still delete.
      db.prepare('INSERT INTO deleted (user, id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(
        user,
        chat,
        now.toISOString(),
      );
      // The newest ids are kept and older ones dropped, so a person's deleted ids never fill their file.
      db.prepare(
        `DELETE FROM deleted WHERE user = ? AND id NOT IN
           (SELECT id FROM deleted WHERE user = ? ORDER BY at DESC, id DESC LIMIT ${String(KEPT_DELETED)})`,
      ).run(user, user);
      return there ? 'removed' : 'absent';
    });
  }

  flush(user: string): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('the store is closed'));
    if (!NAME_PATTERN.test(user)) return Promise.reject(new RangeError(NOT_A_USER));
    const person = this.#people.get(fileOf(user));
    // A person with no file has nothing to write; one not opened has written nothing since their file was found.
    if (person === undefined) return Promise.resolve();
    if (person.damaged !== undefined) return Promise.reject(person.damaged);
    if (person.db === undefined) return Promise.resolve();
    person.next ??= this.#queue(person);
    return person.next;
  }

  /** The person's next backup, after every backup queued before it: the calls made until it begins share it. */
  #queue(person: Person): Promise<void> {
    const backup = this.#backups.then(async () => {
      person.next = undefined;
      await this.#write(person);
    });
    // The queue goes on after a failed backup; the failure is its callers', who hold `backup` itself.
    this.#backups = backup.catch(() => undefined);
    return backup;
  }

  /**
   * A whole copy to `<name>.partial`, renamed over `<name>`, whose size is then the person's in the folder; on any failure
   * the partial and its journal go and the old file stays.
   */
  async #write(person: Person): Promise<void> {
    const db = person.db;
    if (db === undefined || this.#closed) throw new Error('the store is closed');
    const partial = join(this.#folder, `${person.name}.partial`);
    try {
      await this.#backup(db, partial);
      const size = statSync(partial).size;
      await rename(partial, join(this.#folder, person.name));
      person.flushed = size;
    } catch (error) {
      for (const left of [partial, `${partial}-journal`]) {
        try {
          await rm(left, { force: true });
        } catch (removing) {
          this.#log('chat.store_partial_left', {
            name: left.slice(this.#folder.length + 1),
            error: removing instanceof Error ? removing.message : String(removing),
          });
        }
      }
      throw error;
    }
  }

  close(): void {
    this.#closed = true;
    const failures: unknown[] = [];
    for (const person of this.#people.values()) {
      if (person.db === undefined) continue;
      try {
        person.db.close();
        person.db = undefined;
        rmSync(join(this.#temp, person.name), { force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'a database of the store did not close');
  }
}

/** Opens the store over `options.folder` (plan 1.7): lists it once, deletes stale partials, and opens no database. */
export function openStore(options: StoreOptions): Store {
  return new FileStore(options);
}
