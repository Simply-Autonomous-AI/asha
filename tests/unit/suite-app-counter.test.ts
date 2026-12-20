// Counter's store (images/suite-app-counter/src/counter.ts; docs/plans/chat.md, step 12): each person's counters and the
// messages they sent, kept in one file of the agent's persisted /workspace. The routes that use it are the integration
// test's (tests/integration/apps-api.test.ts), over a real daemon and a real process; here every rule of the store itself,
// on a folder of its own.

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ApiError } from '../../src/agent-sdk/api.js';
import { present } from '../../src/shared/assert-present.js';
import { Counters, MAX_COUNT, MAX_COUNTERS, workspaceFolder } from '../../images/suite-app-counter/src/counter.js';

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'asha-counter-'));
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

describe('Counters', () => {
  it('makes counters at zero with ids c1, c2, ... that are never made again, lists them in the order they were made, and reads one', async () => {
    const counters = new Counters(folder);
    expect(await counters.list('ann')).toEqual([]);
    expect(await counters.create('ann', 'alpha')).toEqual({ id: 'c1', name: 'alpha', count: 0 });
    expect(await counters.create('ann', 'beta')).toEqual({ id: 'c2', name: 'beta', count: 0 });
    await counters.remove('ann', 'c2');
    expect(await counters.create('ann', 'gamma')).toEqual({ id: 'c3', name: 'gamma', count: 0 });
    expect(await counters.list('ann')).toEqual([
      { id: 'c1', name: 'alpha', count: 0 },
      { id: 'c3', name: 'gamma', count: 0 },
    ]);
    expect(await counters.get('ann', 'c3')).toEqual({ id: 'c3', name: 'gamma', count: 0 });
  });

  it('adds to a counter, takes away from it, and renames it, each alone or together', async () => {
    const counters = new Counters(folder);
    await counters.create('ann', 'alpha');
    expect(await counters.change('ann', 'c1', { add: 5 })).toEqual({ id: 'c1', name: 'alpha', count: 5 });
    expect(await counters.change('ann', 'c1', { add: -2 })).toEqual({ id: 'c1', name: 'alpha', count: 3 });
    expect(await counters.change('ann', 'c1', { name: 'omega' })).toEqual({ id: 'c1', name: 'omega', count: 3 });
    expect(await counters.change('ann', 'c1', { name: 'omega', add: 1 })).toEqual({
      id: 'c1',
      name: 'omega',
      count: 4,
    });
    expect(await counters.change('ann', 'c1', { add: 0 })).toEqual({ id: 'c1', name: 'omega', count: 4 });
  });

  it('refuses each thing it refuses with its own code and status, and changes nothing', async () => {
    const counters = new Counters(folder);
    await counters.create('ann', 'alpha');
    await counters.create('ann', 'beta');
    expect(await refused(counters.get('ann', 'c9'))).toEqual(['unknown_counter', 404]);
    expect(await refused(counters.change('ann', 'c9', { add: 1 }))).toEqual(['unknown_counter', 404]);
    expect(await refused(counters.remove('ann', 'c9'))).toEqual(['unknown_counter', 404]);
    expect(await refused(counters.create('ann', 'alpha'))).toEqual(['name_taken', 409]);
    expect(await refused(counters.change('ann', 'c2', { name: 'alpha' }))).toEqual(['name_taken', 409]);
    expect(await refused(counters.change('ann', 'c1', {}))).toEqual(['empty_change', 400]);
    expect(await refused(counters.change('ann', 'c1', { add: -1 }))).toEqual(['below_zero', 409]);
    await counters.change('ann', 'c1', { add: MAX_COUNT });
    expect(await refused(counters.change('ann', 'c1', { add: 1 }))).toEqual(['above_limit', 409]);
    expect(await counters.list('ann')).toEqual([
      { id: 'c1', name: 'alpha', count: MAX_COUNT },
      { id: 'c2', name: 'beta', count: 0 },
    ]);
    // A counter keeps its own name when it is changed to it.
    expect(await counters.change('ann', 'c2', { name: 'beta', add: 1 })).toEqual({ id: 'c2', name: 'beta', count: 1 });
  });

  it('keeps a person to at most MAX_COUNTERS counters, and a name is free again once its counter is gone', async () => {
    const counters = new Counters(folder);
    await Promise.all(Array.from({ length: MAX_COUNTERS }, (_, i) => counters.create('ann', `c-${String(i)}`)));
    expect(await refused(counters.create('ann', 'one-more'))).toEqual(['too_many_counters', 409]);
    // Which id a counter has is the order its create was settled in, which a burst does not fix: it is removed by its name.
    const first = present(
      (await counters.list('ann')).find((each) => each.name === 'c-0'),
      'the counter c-0',
    );
    await counters.remove('ann', first.id);
    expect(await counters.create('ann', 'c-0')).toMatchObject({ name: 'c-0' });
  });

  it('keeps two people apart: their counters, their ids and their count of messages', async () => {
    const counters = new Counters(folder);
    await counters.create('ann', 'alpha');
    expect(await counters.list('bea')).toEqual([]);
    expect(await counters.create('bea', 'alpha')).toEqual({ id: 'c1', name: 'alpha', count: 0 });
    await counters.change('ann', 'c1', { add: 7 });
    expect(await counters.get('bea', 'c1')).toEqual({ id: 'c1', name: 'alpha', count: 0 });
    expect(await refused(counters.get('cal', 'c1'))).toEqual(['unknown_counter', 404]);
    expect(await counters.heard('ann', 'one')).toContain('Message 1:');
    expect(await counters.heard('ann', 'two')).toContain('Message 2:');
    expect(await counters.heard('bea', 'one')).toContain('Message 1:');
  });

  it('answers a message with its words, its characters and how many counters the person has, exactly', async () => {
    const counters = new Counters(folder);
    expect(await counters.heard('ann', 'count these  words\nplease')).toBe(
      'Message 1: 4 words, 25 characters; 0 counters.',
    );
    await counters.create('ann', 'alpha');
    expect(await counters.heard('ann', '')).toBe('Message 2: 0 words, 0 characters; 1 counters.');
  });

  it('keeps what it holds in one file that a new store on the folder reads, and leaves no half-written file beside it', async () => {
    const counters = new Counters(folder);
    await counters.create('ann', 'alpha');
    await counters.change('ann', 'c1', { add: 2 });
    await counters.heard('ann', 'hello');
    expect(await readdir(folder)).toEqual(['counters.json']);
    expect(JSON.parse(await readFile(join(folder, 'counters.json'), 'utf8'))).toEqual({
      people: { ann: { next: 1, messages: 1, counters: [{ id: 'c1', name: 'alpha', count: 2 }] } },
    });
    const again = new Counters(folder);
    expect(await again.list('ann')).toEqual([{ id: 'c1', name: 'alpha', count: 2 }]);
    expect(await again.create('ann', 'beta')).toMatchObject({ id: 'c2' });
    expect(await again.heard('ann', 'hello')).toContain('Message 2:');
  });

  it('writes whole, in the order it was asked to, however many changes are made at once', async () => {
    const counters = new Counters(folder);
    await counters.create('ann', 'alpha');
    await Promise.all(Array.from({ length: 20 }, () => counters.change('ann', 'c1', { add: 1 })));
    expect(JSON.parse(await readFile(join(folder, 'counters.json'), 'utf8'))).toMatchObject({
      people: { ann: { counters: [{ id: 'c1', count: 20 }] } },
    });
    expect(await readdir(folder)).toEqual(['counters.json']);
  });

  it('fails loudly on a file that is not its own, and starts empty on a folder that holds none', async () => {
    await writeFile(join(folder, 'counters.json'), JSON.stringify({ people: { ann: { counters: 'none' } } }));
    await expect(new Counters(folder).list('ann')).rejects.toThrow('counters.json holds a person that is none');
    await rm(join(folder, 'counters.json'));
    expect(await new Counters(join(folder, 'not-made-yet')).list('ann')).toEqual([]);
    // A read makes nothing; a first change makes the folder.
    const fresh = new Counters(join(folder, 'work'));
    expect(await fresh.list('ann')).toEqual([]);
    await expect(readdir(join(folder, 'work'))).rejects.toThrow();
    await fresh.create('ann', 'alpha');
    expect(await readdir(join(folder, 'work'))).toEqual(['counters.json']);
  });
});
