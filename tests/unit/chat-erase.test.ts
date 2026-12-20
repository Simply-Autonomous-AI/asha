// Chat's per-person erase (docs/plans/chat.md; part 3 tasks, 1.7, T5b; R114, R126 O13): `erase-user --channel <c> --user <u>`
// deletes that person's file and its copy in flight from the persisted folder, opens no database, and prints the one line
// the daemon reads; every other file stays the same file, so the daemon's check of an erase (subsetProblem) holds.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { parseErased, subsetProblem } from '../../src/daemon/agents/index.js';
import type { TarEntry } from '../../src/daemon/state/index.js';
import { eraseUser, runEraseMode } from '../../images/chat/src/erase.js';
import { fileOf, openStore } from '../../images/chat/src/store.js';
import { OWNER_FILE_BYTES } from '../../images/chat/src/types.js';

const REPO = resolve(import.meta.dirname, '..', '..');
const ALICE = 'alice';
const BOB = 'bob';
const SHARED = `c${'1'.repeat(31)}`;

/** A persisted folder of its own. */
const folder = (): string => mkdtempSync(join(tmpdir(), 'chat-erase-'));

/** The folder as the daemon's check reads a generation: each file's name, size and sha256. */
function entries(root: string): TarEntry[] {
  return readdirSync(root)
    .toSorted(byCodeUnit)
    .map((name) => {
      const bytes = readFileSync(join(root, name));
      return {
        name,
        type: 'file' as const,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    });
}

/** Three people's files written by the real store, a partial of Alice's, and a file that is not a person's. */
async function threePeople(root: string): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'chat-erase-temp-'));
  const store = openStore({ folder: root, temp, limitOf: () => OWNER_FILE_BYTES, log: () => undefined });
  try {
    for (const user of [ALICE, BOB, SHARED]) {
      store.begin(user, 'c1', 'k1', 'conv', `${user} says hello`, new Date(0), { user: 'u1', reply: 'r1' });
      await store.flush(user);
    }
  } finally {
    store.close();
  }
  writeFileSync(join(root, `${fileOf(ALICE)}.partial`), 'a copy caught in flight');
  writeFileSync(join(root, `${fileOf(ALICE)}.partial-journal`), 'its journal');
  writeFileSync(join(root, 'notes.txt'), 'not a person');
}

/** The erase mode run on `argv`, with what it wrote. */
async function run(root: string, argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runEraseMode(argv, {
    root,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

describe('Chat erase-user', () => {
  it("erase-user prints the one line parseErased accepts, deletes only that person's .db, .partial and .partial-journal, and every other file has the same sha256 after", async () => {
    const root = folder();
    await threePeople(root);
    const before = entries(root);
    const bytes = [fileOf(ALICE), `${fileOf(ALICE)}.partial`, `${fileOf(ALICE)}.partial-journal`]
      .map((name) => statSync(join(root, name)).size)
      .reduce((sum, size) => sum + size, 0);
    expect(bytes).toBeGreaterThan(1024);
    const result = await run(root, ['erase-user', '--channel', 'chat', '--user', ALICE]);
    expect(result).toEqual({ code: 0, stdout: `{"erased":{"files":3,"bytes":${String(bytes)}}}\n`, stderr: '' });
    const reported = parseErased(result.stdout);
    expect(reported).toEqual({ files: 3, bytes });
    const after = entries(root);
    expect(after.map((e) => e.name)).toEqual([fileOf(BOB), fileOf(SHARED), 'notes.txt'].toSorted(byCodeUnit));
    expect(after).toEqual(before.filter((e) => !e.name.startsWith(fileOf(ALICE))));
    // The daemon's own check accepts it.
    expect(subsetProblem(before, after, reported ?? { files: -1, bytes: -1 })).toBeUndefined();
    // And the store reads Bob and Shared as before, and Alice as nobody.
    const temp = mkdtempSync(join(tmpdir(), 'chat-erase-temp-'));
    const store = openStore({ folder: root, temp, limitOf: () => OWNER_FILE_BYTES, log: () => undefined });
    try {
      expect(store.thread(BOB, 'c1').map((m) => m.id)).toEqual(['u1', 'r1']);
      expect(store.thread(SHARED, 'c1').map((m) => m.id)).toEqual(['u1', 'r1']);
      expect(store.usage(ALICE).bytes).toBe(0);
    } finally {
      store.close();
    }
  });

  it('erase-user erases a file with no partial beside it, and a partial alone', async () => {
    const root = folder();
    await threePeople(root);
    const bob = statSync(join(root, fileOf(BOB))).size;
    expect(await eraseUser(root, BOB)).toEqual({ files: 1, bytes: bob });
    writeFileSync(join(root, `${fileOf(SHARED)}.partial`), 'x'.repeat(10));
    const shared = statSync(join(root, fileOf(SHARED))).size;
    expect(await eraseUser(root, SHARED)).toEqual({ files: 2, bytes: shared + 10 });
    expect(readdirSync(root).toSorted(byCodeUnit)).toEqual(
      [fileOf(ALICE), `${fileOf(ALICE)}.partial`, `${fileOf(ALICE)}.partial-journal`, 'notes.txt'].toSorted(byCodeUnit),
    );
  });

  it('erase-user for a person with none prints 0 and 0', async () => {
    const root = folder();
    await threePeople(root);
    const before = entries(root);
    const result = await run(root, ['erase-user', '--channel', 'chat', '--user', 'nobody']);
    expect(result).toEqual({ code: 0, stdout: '{"erased":{"files":0,"bytes":0}}\n', stderr: '' });
    expect(parseErased(result.stdout)).toEqual({ files: 0, bytes: 0 });
    expect(entries(root)).toEqual(before);
    // A folder that is not there holds nobody.
    expect(await run(join(root, 'absent'), ['erase-user', '--channel', 'chat', '--user', ALICE])).toEqual({
      code: 0,
      stdout: '{"erased":{"files":0,"bytes":0}}\n',
      stderr: '',
    });
  });

  it('erase-user with bad arguments exits 2', async () => {
    const root = folder();
    await threePeople(root);
    const before = entries(root);
    for (const argv of [
      [],
      ['erase-user'],
      ['erase-user', '--channel', 'chat'],
      ['erase-user', '--user', ALICE, '--channel', 'chat'],
      ['erase-user', '--channel', 'Chat', '--user', ALICE],
      ['erase-user', '--channel', 'chat', '--user', '../x'],
      ['erase-user', '--channel', 'chat', '--user', ALICE, '--extra'],
      ['erase', '--channel', 'chat', '--user', ALICE],
    ]) {
      const result = await run(root, argv);
      expect([result.code, result.stdout], argv.join(' ')).toEqual([2, '']);
      expect(JSON.parse(result.stderr) as unknown).toEqual({
        level: 'error',
        event: 'chat.erase_failed',
        error: expect.any(String) as unknown,
      });
    }
    expect(entries(root)).toEqual(before);
  });

  it('a person whose name is a folder or a link fails with 1, names the file and not the user, and removes nothing', async () => {
    const root = folder();
    await threePeople(root);
    mkdirSync(join(root, fileOf('dave')));
    symlinkSync(join(root, 'notes.txt'), join(root, fileOf('erin')));
    const before = readdirSync(root).toSorted(byCodeUnit);
    for (const user of ['dave', 'erin']) {
      const result = await run(root, ['erase-user', '--channel', 'chat', '--user', user]);
      expect([result.code, result.stdout], user).toEqual([1, '']);
      expect(JSON.parse(result.stderr) as unknown).toEqual({
        level: 'error',
        event: 'chat.erase_failed',
        file: fileOf(user),
        error: `${fileOf(user)} is not a file`,
      });
      expect(result.stderr.includes(user)).toBe(false);
    }
    expect(readdirSync(root).toSorted(byCodeUnit)).toEqual(before);
  });

  it('main.ts runs the erase mode for erase-user and needs no environment', () => {
    const node = (argv: readonly string[]): { status: number | null; stdout: string; stderr: string } =>
      spawnSync(
        process.execPath,
        [
          '--experimental-transform-types',
          '--disable-warning=ExperimentalWarning',
          '--import',
          './tools/demos/register.mjs',
          'images/chat/src/main.ts',
          ...argv,
        ],
        { cwd: REPO, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '' } },
      );
    // /workspace is not there on the machine that runs the tests: nobody to erase.
    expect(node(['erase-user', '--channel', 'chat', '--user', ALICE])).toMatchObject({
      status: 0,
      stdout: '{"erased":{"files":0,"bytes":0}}\n',
      stderr: '',
    });
    expect(node(['erase-user', '--channel', 'chat'])).toMatchObject({ status: 2, stdout: '' });
  });
});
