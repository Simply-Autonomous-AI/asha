// Notes' store (images/suite-app-notes/src/notes.ts; docs/plans/chat.md, step 12): each person's notes, kept by key, and the
// messages they sent, in one file of the agent's persisted /workspace; and the one wait a person may hold for the next
// change of their notes (src/waits.ts, R112). The routes that use them are the integration test's
// (tests/integration/apps-api.test.ts), over a real daemon and a real process; here every rule of the store and of the
// waits themselves, on a folder of its own.

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ApiError } from '../../src/agent-sdk/api.js';
import { MAX_NOTES, Notes, workspaceFolder } from '../../images/suite-app-notes/src/notes.js';
import { Waits } from '../../images/suite-app-notes/src/waits.js';

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'asha-notes-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** The code and status of the refusal `work` ends in. */
async function refused(work: Promise<unknown>): Promise<[string, number]> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ApiError) return [error.code, error.status];
    throw error;
  }
  throw new Error('the work was not refused');
}

describe('workspaceFolder', () => {
  it("is /workspace, the container's own, unless a test names another", () => {
    expect([
      workspaceFolder({}),
      workspaceFolder({ SUITE_APP_WORKSPACE: '' }),
      workspaceFolder({ SUITE_APP_WORKSPACE: '/tmp/work' }),
    ]).toEqual(['/workspace', '/workspace', '/tmp/work']);
  });
});

describe('Notes', () => {
  it('saves a note under its key at revision 1, saves it again at the next, and lists a person’s notes by key', async () => {
    const notes = new Notes(folder);
    expect(await notes.list('ann', {})).toEqual([]);
    expect(await notes.save('ann', 'beta', { text: 'second' })).toEqual({
      note: { key: 'beta', text: 'second', revision: 1 },
      created: true,
    });
    expect(await notes.save('ann', 'alpha', { text: 'first', tag: 'work' })).toEqual({
      note: { key: 'alpha', text: 'first', tag: 'work', revision: 1 },
      created: true,
    });
    expect(await notes.save('ann', 'beta', { text: 'second, again', tag: 'home' })).toEqual({
      note: { key: 'beta', text: 'second, again', tag: 'home', revision: 2 },
      created: false,
    });
    expect(await notes.list('ann', {})).toEqual([
      { key: 'alpha', text: 'first', tag: 'work', revision: 1 },
      { key: 'beta', text: 'second, again', tag: 'home', revision: 2 },
    ]);
    expect(await notes.get('ann', 'alpha')).toEqual({ key: 'alpha', text: 'first', tag: 'work', revision: 1 });
  });

  it('lists the notes of one tag, the first few of them, and counts the tags', async () => {
    const notes = new Notes(folder);
    await notes.save('ann', 'a', { text: 'one', tag: 'work' });
    await notes.save('ann', 'b', { text: 'two', tag: 'home' });
    await notes.save('ann', 'c', { text: 'three', tag: 'work' });
    await notes.save('ann', 'd', { text: 'four' });
    expect((await notes.list('ann', { tag: 'work' })).map((each) => each.key)).toEqual(['a', 'c']);
    expect((await notes.list('ann', { tag: 'none' })).map((each) => each.key)).toEqual([]);
    expect((await notes.list('ann', { limit: 3 })).map((each) => each.key)).toEqual(['a', 'b', 'c']);
    expect((await notes.list('ann', { tag: 'work', limit: 1 })).map((each) => each.key)).toEqual(['a']);
    expect(await notes.tags('ann')).toEqual([
      { tag: 'home', count: 1 },
      { tag: 'work', count: 2 },
    ]);
    await notes.save('ann', 'a', { text: 'one', tag: 'home' });
    await notes.remove('ann', 'c');
    expect(await notes.tags('ann')).toEqual([{ tag: 'home', count: 2 }]);
    expect(await notes.tags('bea')).toEqual([]);
  });

  it('refuses each thing it refuses with its own code and status, and changes nothing', async () => {
    const notes = new Notes(folder);
    await notes.save('ann', 'alpha', { text: 'first' });
    expect(await refused(notes.get('ann', 'zeta'))).toEqual(['unknown_note', 404]);
    expect(await refused(notes.remove('ann', 'zeta'))).toEqual(['unknown_note', 404]);
    expect(await refused(notes.get('ann', 'Not A Key'))).toEqual(['bad_key', 400]);
    expect(await refused(notes.save('ann', '', { text: 'x' }))).toEqual(['bad_key', 400]);
    expect(await refused(notes.save('ann', 'UPPER', { text: 'x' }))).toEqual(['bad_key', 400]);
    expect(await refused(notes.save('ann', 'a'.repeat(33), { text: 'x' }))).toEqual(['bad_key', 400]);
    expect(await refused(notes.save('ann', 'alpha', { text: 'x', revision: 0 }))).toEqual(['stale_revision', 409]);
    expect(await refused(notes.save('ann', 'alpha', { text: 'x', revision: 2 }))).toEqual(['stale_revision', 409]);
    expect(await refused(notes.save('ann', 'new', { text: 'x', revision: 1 }))).toEqual(['stale_revision', 409]);
    expect(await notes.list('ann', {})).toEqual([{ key: 'alpha', text: 'first', revision: 1 }]);
    // The revision a note has is the one a save may name, a note that is not there is at revision 0.
    expect((await notes.save('ann', 'alpha', { text: 'second', revision: 1 })).note.revision).toBe(2);
    expect((await notes.save('ann', 'fresh', { text: 'x', revision: 0 })).created).toBe(true);
  });

  it('keeps a person to at most MAX_NOTES notes, saving over one is no new note, and a key is free again once removed', async () => {
    const notes = new Notes(folder);
    await Promise.all(Array.from({ length: MAX_NOTES }, (_, i) => notes.save('ann', `n-${String(i)}`, { text: 'x' })));
    expect(await refused(notes.save('ann', 'one-more', { text: 'x' }))).toEqual(['too_many_notes', 409]);
    expect((await notes.save('ann', 'n-0', { text: 'y' })).created).toBe(false);
    await notes.remove('ann', 'n-1');
    expect((await notes.save('ann', 'one-more', { text: 'x' })).created).toBe(true);
    await notes.remove('ann', 'one-more');
    expect((await notes.save('ann', 'n-1', { text: 'back' })).note.revision).toBe(1);
  });

  it('removes a note, and a note saved again after it starts over at revision 1', async () => {
    const notes = new Notes(folder);
    await notes.save('ann', 'alpha', { text: 'first' });
    await notes.save('ann', 'alpha', { text: 'second' });
    await notes.remove('ann', 'alpha');
    expect(await notes.list('ann', {})).toEqual([]);
    expect((await notes.save('ann', 'alpha', { text: 'third' })).note.revision).toBe(1);
  });

  it('keeps two people apart: their notes, their tags and their count of messages', async () => {
    const notes = new Notes(folder);
    await notes.save('ann', 'alpha', { text: 'ann’s', tag: 'work' });
    expect(await notes.list('bea', {})).toEqual([]);
    expect((await notes.save('bea', 'alpha', { text: 'bea’s' })).note).toEqual({
      key: 'alpha',
      text: 'bea’s',
      revision: 1,
    });
    expect(await notes.get('ann', 'alpha')).toMatchObject({ text: 'ann’s' });
    expect(await refused(notes.get('cal', 'alpha'))).toEqual(['unknown_note', 404]);
    expect(await notes.tags('bea')).toEqual([]);
    expect(await notes.heard('ann', 'one')).toContain('message 1');
    expect(await notes.heard('ann', 'two')).toContain('message 2');
    expect(await notes.heard('bea', 'one')).toContain('message 1');
  });

  it('answers a message with its words and how many notes the person has, exactly', async () => {
    const notes = new Notes(folder);
    expect(await notes.heard('ann', 'note these  words\nplease')).toBe('Noted message 1: 4 words; 0 notes on file.');
    await notes.save('ann', 'alpha', { text: 'x' });
    expect(await notes.heard('ann', '')).toBe('Noted message 2: 0 words; 1 notes on file.');
  });

  it('keeps what it holds in one file that a new store on the folder reads, and leaves no half-written file beside it', async () => {
    const notes = new Notes(folder);
    await notes.save('ann', 'alpha', { text: 'first', tag: 'work' });
    await notes.heard('ann', 'hello');
    expect(await readdir(folder)).toEqual(['notes.json']);
    expect(JSON.parse(await readFile(join(folder, 'notes.json'), 'utf8'))).toEqual({
      people: { ann: { messages: 1, notes: [{ key: 'alpha', text: 'first', tag: 'work', revision: 1 }] } },
    });
    const again = new Notes(folder);
    expect(await again.list('ann', {})).toEqual([{ key: 'alpha', text: 'first', tag: 'work', revision: 1 }]);
    expect((await again.save('ann', 'alpha', { text: 'more' })).note.revision).toBe(2);
    expect(await again.heard('ann', 'hello')).toContain('message 2');
  });

  it('writes whole, in the order it was asked to, however many saves are made at once', async () => {
    const notes = new Notes(folder);
    await notes.save('ann', 'alpha', { text: 'first' });
    await Promise.all(Array.from({ length: 20 }, (_, i) => notes.save('ann', 'alpha', { text: `text ${String(i)}` })));
    expect(JSON.parse(await readFile(join(folder, 'notes.json'), 'utf8'))).toMatchObject({
      people: { ann: { notes: [{ key: 'alpha', text: 'text 19', revision: 21 }] } },
    });
    expect(await readdir(folder)).toEqual(['notes.json']);
  });

  it('fails loudly on a file that is not its own, and starts empty on a folder that holds none', async () => {
    await writeFile(join(folder, 'notes.json'), JSON.stringify({ people: { ann: { notes: 'none' } } }));
    await expect(new Notes(folder).list('ann', {})).rejects.toThrow('notes.json holds a person that is none');
    await rm(join(folder, 'notes.json'));
    // A read makes nothing; a first save makes the folder.
    const fresh = new Notes(join(folder, 'work'));
    expect(await fresh.list('ann', {})).toEqual([]);
    await expect(readdir(join(folder, 'work'))).rejects.toThrow();
    await fresh.save('ann', 'alpha', { text: 'x' });
    expect(await readdir(join(folder, 'work'))).toEqual(['notes.json']);
  });
});

describe('Notes: a note read through its tag', () => {
  it('is the note when it carries that tag, and unknown_note when it carries another, none, or is not there', async () => {
    const notes = new Notes(folder);
    await notes.save('ann', 'alpha', { text: 'first', tag: 'work' });
    await notes.save('ann', 'beta', { text: 'second' });
    expect(await notes.tagged('ann', 'work', 'alpha')).toEqual({
      key: 'alpha',
      text: 'first',
      tag: 'work',
      revision: 1,
    });
    expect(await refused(notes.tagged('ann', 'home', 'alpha'))).toEqual(['unknown_note', 404]);
    expect(await refused(notes.tagged('ann', 'work', 'beta'))).toEqual(['unknown_note', 404]);
    expect(await refused(notes.tagged('ann', 'work', 'zeta'))).toEqual(['unknown_note', 404]);
    expect(await refused(notes.tagged('ann', 'work', 'Alpha'))).toEqual(['bad_key', 400]);
    expect(await refused(notes.tagged('bea', 'work', 'alpha'))).toEqual(['unknown_note', 404]);
  });
});

describe('Notes: the one wait a person may have', () => {
  const change = { op: 'saved', key: 'alpha' } as const;

  it('is answered with the next change told to the person, and counted answered', async () => {
    const waits = new Waits();
    const held = waits.hold('ann', new AbortController().signal);
    expect(waits.counts('ann')).toEqual({ waiting: true, started: 1, answered: 0, cancelled: 0 });
    waits.tell('ann', change);
    expect(await held).toEqual(change);
    expect(waits.counts('ann')).toEqual({ waiting: false, started: 1, answered: 1, cancelled: 0 });
  });

  it('refuses a second wait of the same person, marked retryable, and leaves the first to be answered', async () => {
    const waits = new Waits();
    const first = waits.hold('ann', new AbortController().signal);
    const second = waits.hold('ann', new AbortController().signal);
    await expect(second).rejects.toMatchObject({ code: 'already_waiting', status: 409, retryable: true });
    expect(waits.counts('ann')).toEqual({ waiting: true, started: 1, answered: 0, cancelled: 0 });
    waits.tell('ann', change);
    expect(await first).toEqual(change);
    // The wait that ended frees the person's place.
    const third = waits.hold('ann', new AbortController().signal);
    waits.tell('ann', { op: 'removed', key: 'alpha' });
    expect(await third).toEqual({ op: 'removed', key: 'alpha' });
  });

  it("ends when its caller goes away, with the signal's own reason, counted cancelled, and frees the person's place", async () => {
    const waits = new Waits();
    const caller = new AbortController();
    const held = waits.hold('ann', caller.signal);
    caller.abort();
    await expect(held).rejects.toBe(caller.signal.reason);
    expect(waits.counts('ann')).toEqual({ waiting: false, started: 1, answered: 0, cancelled: 1 });
    waits.tell('ann', change);
    expect(waits.counts('ann')).toEqual({ waiting: false, started: 1, answered: 0, cancelled: 1 });
    const next = waits.hold('ann', new AbortController().signal);
    waits.tell('ann', change);
    expect(await next).toEqual(change);
  });

  it('ends at once for a caller that is already gone, and holds each person apart', async () => {
    const waits = new Waits();
    const gone = new AbortController();
    gone.abort();
    await expect(waits.hold('ann', gone.signal)).rejects.toBe(gone.signal.reason);
    expect(waits.counts('ann')).toEqual({ waiting: false, started: 1, answered: 0, cancelled: 1 });
    const ann = waits.hold('ann', new AbortController().signal);
    const bea = waits.hold('bea', new AbortController().signal);
    waits.tell('bea', { op: 'saved', key: 'beta' });
    expect(await bea).toEqual({ op: 'saved', key: 'beta' });
    expect(waits.counts('ann').waiting).toBe(true);
    waits.tell('ann', change);
    expect(await ann).toEqual(change);
    expect(waits.counts('nobody')).toEqual({ waiting: false, started: 0, answered: 0, cancelled: 0 });
  });
});
