// TEST-ONLY IMAGE — never shipped (docs/plans/chat.md, step 12). What Notes keeps: each person's notes, by key, and the
// count of the messages they sent, in one JSON file of the agent's persisted /workspace, written beside its place and
// renamed into it (R52: what a checkpoint copies is whole at every moment). A second application on the framework, its
// state, its refusals and its routes its own: it shares no file with Counter (images/suite-app-counter), and so is a COPY
// of Counter's store where the two do the same (the write beside its place, the folder, the reading): a fix to one does not
// reach the other, and sharing would need a file in src/agent-sdk/, which R59 forbids for this step.
//
// Loaded by `node --experimental-strip-types` through src/api.ts (tools/apps/api-check.mts): no parameter property, no
// enum, types imported with `import type`.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ApiError } from '../../../src/agent-sdk/api.js';

/** One note, as the API answers it: `tag` is there when the person gave one. */
export interface Note {
  readonly key: string;
  readonly text: string;
  readonly tag?: string;
  /** 1 when the note is first saved, one more at each save after. */
  readonly revision: number;
}

/** What a save carries: the text, a tag if any, and the revision the person saw if they name one. */
export interface Save {
  readonly text: string;
  readonly tag?: string;
  readonly revision?: number;
}

interface Person {
  messages: number;
  notes: Note[];
}

interface SavedState {
  readonly people: Readonly<Record<string, Person>>;
}

/** Most notes one person may have: a bound a test can reach. A save waits for its checkpoint, so a test reaches it with few calls. */
export const MAX_NOTES = 5;

const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const CONFLICT = 409;

/** The one place a container keeps what it keeps; a test that runs this image as a process of its own names another. */
const CONTAINER_WORKSPACE = '/workspace';
/**
 * The environment variable a test that runs this image as a child process, where `/workspace` is not its own, gives its
 * persisted folder in. A container sets none, and keeps `/workspace`.
 */
const WORKSPACE_VARIABLE = 'SUITE_APP_WORKSPACE';

export function workspaceFolder(env: NodeJS.ProcessEnv): string {
  const named = env[WORKSPACE_VARIABLE];
  return named === undefined || named === '' ? CONTAINER_WORKSPACE : named;
}

const FILE = 'notes.json';

// A note's key: 1 to 32 lower-case letters, digits and `-`: accepts "shopping-2" and "a"; rejects "Shopping", "a b" and "".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5Ba-z0-9-%5D%7B1%2C32%7D%24&testString=shopping-2
const KEY = /^[a-z0-9-]{1,32}$/u;

// A run of white space: accepts "a  b" and " a", whose runs it splits at; rejects "ab", which it leaves whole.
// Tester: https://regex101.com/?flavor=javascript&regex=%5Cs%2B&testString=a%20%20b
const WHITE_SPACE = /\s+/u;

function isPerson(value: unknown): value is Person {
  if (typeof value !== 'object' || value === null) return false;
  const person = value as Partial<Record<keyof Person, unknown>>;
  return typeof person.messages === 'number' && Array.isArray(person.notes);
}

/** The words of a text, as a person counts them: runs of anything but white space. */
function wordsOf(text: string): number {
  return text.split(WHITE_SPACE).filter((word) => word !== '').length;
}

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a note that was found is gone');
  return value;
}

/** By code unit, which is how a test reads an order: the same on every machine, whatever its locale. */
function byText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function checkKey(key: string): void {
  if (!KEY.test(key)) throw new ApiError('bad_key', 'a key is 1 to 32 lower-case letters, digits and -', BAD_REQUEST);
}

export class Notes {
  private readonly folder: string;
  private people: Map<string, Person> | undefined;
  /** Settles when the write before it has: every write waits for it, so the file is always some whole state, in order. */
  private writing: Promise<void> = Promise.resolve();

  constructor(folder: string) {
    this.folder = folder;
  }

  /** The person's notes by key, those of one tag when `tag` is given, the first `limit` when it is. */
  async list(user: string, filter: { readonly tag?: string; readonly limit?: number }): Promise<readonly Note[]> {
    const all = (await this.person(user, false)).notes
      .filter((each) => filter.tag === undefined || each.tag === filter.tag)
      .toSorted((a, b) => byText(a.key, b.key));
    return filter.limit === undefined ? all : all.slice(0, filter.limit);
  }

  async get(user: string, key: string): Promise<Note> {
    checkKey(key);
    const found = (await this.person(user, false)).notes.find((each) => each.key === key);
    if (found === undefined) throw new ApiError('unknown_note', 'no such note', NOT_FOUND);
    return found;
  }

  /** A note read through its tag: the note when it carries that tag, and no such note when it carries another or none. */
  async tagged(user: string, tag: string, key: string): Promise<Note> {
    const found = await this.get(user, key);
    if (found.tag !== tag) throw new ApiError('unknown_note', 'no such note', NOT_FOUND);
    return found;
  }

  /**
   * Saves a note under `key`: a new one at revision 1, an existing one at its next. A save that names a revision is
   * refused when it is not the note's own now (a note that is not there is at revision 0).
   */
  async save(user: string, key: string, save: Save): Promise<{ readonly note: Note; readonly created: boolean }> {
    checkKey(key);
    const person = await this.person(user, true);
    const index = person.notes.findIndex((each) => each.key === key);
    const current = index === -1 ? undefined : present(person.notes[index]);
    if (save.revision !== undefined && save.revision !== (current?.revision ?? 0))
      throw new ApiError('stale_revision', 'the note is not at the revision that was saved over', CONFLICT);
    if (current === undefined && person.notes.length >= MAX_NOTES)
      throw new ApiError('too_many_notes', `a person keeps at most ${String(MAX_NOTES)} notes`, CONFLICT);
    const note: Note = {
      key,
      text: save.text,
      ...(save.tag === undefined ? {} : { tag: save.tag }),
      revision: (current?.revision ?? 0) + 1,
    };
    if (index === -1) person.notes.push(note);
    else person.notes[index] = note;
    await this.write();
    return { note, created: current === undefined };
  }

  async remove(user: string, key: string): Promise<void> {
    checkKey(key);
    const person = await this.person(user, true);
    const index = person.notes.findIndex((each) => each.key === key);
    if (index === -1) throw new ApiError('unknown_note', 'no such note', NOT_FOUND);
    person.notes.splice(index, 1);
    await this.write();
  }

  /** The tags the person's notes carry, each with how many of their notes have it, by tag. */
  async tags(user: string): Promise<readonly { readonly tag: string; readonly count: number }[]> {
    const counts = new Map<string, number>();
    for (const note of (await this.person(user, false)).notes)
      if (note.tag !== undefined) counts.set(note.tag, (counts.get(note.tag) ?? 0) + 1);
    return [...counts].map(([tag, count]) => ({ tag, count })).toSorted((a, b) => byText(a.tag, b.tag));
  }

  /** Counts a message the person sent and gives the reply to it: exact, so a test reads it as it is. */
  async heard(user: string, text: string): Promise<string> {
    const person = await this.person(user, true);
    person.messages += 1;
    await this.write();
    return `Noted message ${String(person.messages)}: ${String(wordsOf(text))} words; ${String(person.notes.length)} notes on file.`;
  }

  /** The person's record: made for a write, and an empty one that is kept nowhere for a read. */
  private async person(user: string, forWrite: boolean): Promise<Person> {
    const people = await this.load();
    const held = people.get(user);
    if (held !== undefined) return held;
    const made: Person = { messages: 0, notes: [] };
    if (forWrite) people.set(user, made);
    return made;
  }

  private async load(): Promise<Map<string, Person>> {
    if (this.people !== undefined) return this.people;
    let text: string | undefined;
    try {
      text = await readFile(join(this.folder, FILE), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const saved = text === undefined ? { people: {} } : (JSON.parse(text) as SavedState);
    const people = new Map(
      Object.entries(saved.people).map(([user, person]): [string, Person] => {
        if (!isPerson(person)) throw new TypeError(`${FILE} holds a person that is none`);
        return [user, person];
      }),
    );
    // Two loads at once both read the same file; the first to finish is the one kept.
    this.people ??= people;
    return this.people;
  }

  /** Writes what is held now, after every write before it. */
  private async write(): Promise<void> {
    const before = this.writing;
    let release: () => void = () => undefined;
    this.writing = new Promise<void>((resolve) => {
      release = resolve;
    });
    await before;
    try {
      const people = present(this.people);
      const saved: SavedState = { people: Object.fromEntries(people) };
      await mkdir(this.folder, { recursive: true });
      const beside = join(this.folder, `${FILE}.writing`);
      await writeFile(beside, JSON.stringify(saved));
      await rename(beside, join(this.folder, FILE));
    } finally {
      release();
    }
  }
}

let held: Notes | undefined;

/** The agent's one store, on its persisted folder: opened at first use, so importing this file does nothing. */
export function notes(): Notes {
  held ??= new Notes(workspaceFolder(process.env));
  return held;
}
