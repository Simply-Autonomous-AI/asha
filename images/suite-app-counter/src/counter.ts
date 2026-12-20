// TEST-ONLY IMAGE — never shipped (docs/plans/chat.md, step 12). What Counter keeps: each person's counters and the
// count of the messages they sent, in one JSON file of the agent's persisted /workspace, written beside its place and
// renamed into it (R52: what a checkpoint copies is whole at every moment). Nothing here is Node-specific beyond fs and
// path, and no handler's state lives anywhere else, so a restart that restores /workspace restores every counter.
//
// Loaded by `node --experimental-strip-types` through src/api.ts (tools/apps/api-check.mts): no parameter property, no
// enum, types imported with `import type`.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ApiError } from '../../../src/agent-sdk/api.js';

/** One counter, as the API answers it. */
export interface Counter {
  readonly id: string;
  readonly name: string;
  readonly count: number;
}

/** The shape of the file: each person's next id, message count and counters, in the order they were made. */
interface Person {
  next: number;
  messages: number;
  counters: Counter[];
}

interface SavedState {
  readonly people: Readonly<Record<string, Person>>;
}

/**
 * Most counters one person may have, and the most a counter may count to: bounds a test can reach. A change waits for
 * its checkpoint (saveState), so a test reaches the first with few calls.
 */
export const MAX_COUNTERS = 5;
export const MAX_COUNT = 1_000_000;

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

const FILE = 'counters.json';

function isPerson(value: unknown): value is Person {
  if (typeof value !== 'object' || value === null) return false;
  const person = value as Partial<Record<keyof Person, unknown>>;
  return typeof person.next === 'number' && typeof person.messages === 'number' && Array.isArray(person.counters);
}

// A run of white space: accepts "a  b" and " a", whose runs it splits at; rejects "ab", which it leaves whole.
// Tester: https://regex101.com/?flavor=javascript&regex=%5Cs%2B&testString=a%20%20b
const WHITE_SPACE = /\s+/u;

/** The words of a text, as a person counts them: runs of anything but white space. */
function wordsOf(text: string): number {
  return text.split(WHITE_SPACE).filter((word) => word !== '').length;
}

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a counter that was found is gone');
  return value;
}

function indexOf(person: Person, id: string): number {
  const index = person.counters.findIndex((each) => each.id === id);
  if (index === -1) throw new ApiError('unknown_counter', 'no such counter', NOT_FOUND);
  return index;
}

export class Counters {
  private readonly folder: string;
  private people: Map<string, Person> | undefined;
  /** Settles when the write before it has: every write waits for it, so the file is always some whole state, in order. */
  private writing: Promise<void> = Promise.resolve();

  constructor(folder: string) {
    this.folder = folder;
  }

  /** The person's counters, in the order they were made. */
  async list(user: string): Promise<readonly Counter[]> {
    return (await this.person(user, false)).counters;
  }

  async get(user: string, id: string): Promise<Counter> {
    const person = await this.person(user, false);
    return present(person.counters[indexOf(person, id)]);
  }

  async create(user: string, name: string): Promise<Counter> {
    const person = await this.person(user, true);
    if (person.counters.length >= MAX_COUNTERS)
      throw new ApiError('too_many_counters', `a person keeps at most ${String(MAX_COUNTERS)} counters`, CONFLICT);
    if (person.counters.some((each) => each.name === name))
      throw new ApiError('name_taken', 'a counter of that name exists', CONFLICT);
    person.next += 1;
    const counter: Counter = { id: `c${String(person.next)}`, name, count: 0 };
    person.counters.push(counter);
    await this.write();
    return counter;
  }

  /** Renames a counter, adds to its count (a negative number takes away), or both. */
  async change(user: string, id: string, change: { readonly name?: string; readonly add?: number }): Promise<Counter> {
    if (change.name === undefined && change.add === undefined)
      throw new ApiError('empty_change', 'a change names a name, an add, or both', BAD_REQUEST);
    const person = await this.person(user, true);
    const index = indexOf(person, id);
    const current = present(person.counters[index]);
    const name = change.name ?? current.name;
    const count = current.count + (change.add ?? 0);
    if (count < 0) throw new ApiError('below_zero', 'a counter cannot count below zero', CONFLICT);
    if (count > MAX_COUNT)
      throw new ApiError('above_limit', `a counter counts to ${String(MAX_COUNT)} at most`, CONFLICT);
    if (person.counters.some((each) => each.id !== id && each.name === name))
      throw new ApiError('name_taken', 'a counter of that name exists', CONFLICT);
    const changed: Counter = { id, name, count };
    person.counters[index] = changed;
    await this.write();
    return changed;
  }

  async remove(user: string, id: string): Promise<void> {
    const person = await this.person(user, true);
    person.counters.splice(indexOf(person, id), 1);
    await this.write();
  }

  /** Counts a message the person sent and gives the reply to it: exact, so a test reads it as it is. */
  async heard(user: string, text: string): Promise<string> {
    const person = await this.person(user, true);
    person.messages += 1;
    await this.write();
    return `Message ${String(person.messages)}: ${String(wordsOf(text))} words, ${String(text.length)} characters; ${String(person.counters.length)} counters.`;
  }

  /** The person's record: made for a write, and an empty one that is kept nowhere for a read. */
  private async person(user: string, forWrite: boolean): Promise<Person> {
    const people = await this.load();
    const held = people.get(user);
    if (held !== undefined) return held;
    const made: Person = { next: 0, messages: 0, counters: [] };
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

let held: Counters | undefined;

/** The agent's one store, on its persisted folder: opened at first use, so importing this file does nothing. */
export function counters(): Counters {
  held ??= new Counters(workspaceFolder(process.env));
  return held;
}
