// The module secret store (docs/plans/archive/extension-modules.md R7, R32, R35): src/daemon/secrets/index.ts's every value
// for redaction and the content scan, and its refusal of a file that is not one it wrote (review of 2026-10-02, B-26).

import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FileSecretStore, SecretStoreCorrupt } from '../../src/daemon/secrets/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';

async function store() {
  const home = await mkdtemp(join(tmpdir(), 'asha-secrets-'));
  const dir = join(home, 'secrets');
  const secrets = new FileSecretStore({
    home,
    dir,
    logger: new RecordingLogger(),
    pid: process.pid,
    isAlive: () => false,
    insideGitTree: () => Promise.resolve(false),
  });
  return { dir, secrets };
}

describe('FileSecretStore.allValues', () => {
  it("is empty with no secrets directory, and every module file's every value once one is written, other files left out", async () => {
    const s = await store();
    expect(await s.secrets.allValues()).toEqual([]);
    await s.secrets.set('fixture_search', 'SEARCH_KEY', 'v-search');
    await s.secrets.set('fixture_search', 'OTHER_KEY', 'v-other');
    await s.secrets.set('bedrock', 'AWS_BEARER_TOKEN_BEDROCK', 'v-bedrock');
    await writeFile(join(s.dir, 'notes.txt'), 'not a module file');
    await writeFile(join(s.dir, 'Not_A_Module.json'), '{"X":"y"}');
    expect([...(await s.secrets.allValues())].sort(byCodeUnit)).toEqual(['v-bedrock', 'v-other', 'v-search']);
  });

  it('throws SecretStoreCorrupt, naming the file, for a module file that is not JSON, not an object, or holds a non-string', async () => {
    for (const [text, detail] of [
      ['{not json', 'it is not JSON'],
      ['["a"]', 'it is not a JSON object'],
      ['{"SEARCH_KEY": 1}', 'an entry is not a secret name with a string value'],
      ['{"lower": "x"}', 'an entry is not a secret name with a string value'],
    ] as const) {
      const s = await store();
      await mkdir(s.dir, { recursive: true });
      await writeFile(join(s.dir, 'fixture_search.json'), text);
      const error = await s.secrets.allValues().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SecretStoreCorrupt);
      expect((error as Error).message).toBe(
        `${join(s.dir, 'fixture_search.json')}: ${detail}; remove it and set the module's secrets again with asha --set-secret`,
      );
      await expect(s.secrets.get('fixture_search')).rejects.toBeInstanceOf(SecretStoreCorrupt);
    }
  });
});

describe('FileSecretStore.set and its guards (the s2 review R1-COVERAGE-014)', () => {
  it('refuses a name that is not a secret name and an empty value, storing nothing', async () => {
    const s = await store();
    await expect(s.secrets.set('fixture_search', 'lower', 'x')).rejects.toThrow(/is not a secret name/);
    await expect(s.secrets.set('fixture_search', 'OK_NAME', '')).rejects.toThrow('an empty secret is not stored');
    expect(await s.secrets.allValues()).toEqual([]);
  });

  it('refuses a module id that is not one, naming the pattern', async () => {
    const s = await store();
    await expect(s.secrets.get('Not_A_Module')).rejects.toThrow('not a module id');
    await expect(s.secrets.set('Bad-Id', 'OK_NAME', 'x')).rejects.toThrow('not a module id');
    await expect(s.secrets.deleteModule('UPPER')).rejects.toThrow('not a module id');
  });

  it('overwrites one name and keeps the others; names are the sorted keys', async () => {
    const s = await store();
    await s.secrets.set('fixture_search', 'B_KEY', 'vb');
    await s.secrets.set('fixture_search', 'A_KEY', 'va');
    await s.secrets.set('fixture_search', 'A_KEY', 'va2');
    expect(await s.secrets.get('fixture_search')).toEqual({ A_KEY: 'va2', B_KEY: 'vb' });
    expect(await s.secrets.names('fixture_search')).toEqual(['A_KEY', 'B_KEY']);
  });

  it('deleteModule removes the file; allValues ignores a directory left inside', async () => {
    const s = await store();
    await s.secrets.set('fixture_search', 'A_KEY', 'va');
    await s.secrets.deleteModule('fixture_search');
    expect(await s.secrets.get('fixture_search')).toEqual({});
    expect(await s.secrets.allValues()).toEqual([]);
    // A directory named like a module file is a loud error, not a silent skip: reading it is EISDIR.
    await mkdir(join(s.dir, 'fixture_other.json'), { recursive: true });
    await expect(s.secrets.allValues()).rejects.toThrow();
  });

  it('refuses a store inside a git tree for any write, and a secrets dir that is not a directory', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-secrets-'));
    const dir = join(home, 'secrets');
    const secrets = new FileSecretStore({
      home,
      dir,
      logger: new RecordingLogger(),
      pid: process.pid,
      isAlive: () => false,
      insideGitTree: () => Promise.resolve(true),
    });
    await expect(secrets.set('fixture_search', 'A_KEY', 'va')).rejects.toThrow(/git/);
    const s2 = await store();
    await mkdir(s2.dir, { recursive: true });
    await chmod(s2.dir, 0o755);
    // An existing wider directory is tightened to 0700 by the next write.
    await expect(s2.secrets.set('fixture_search', 'A_KEY', 'va')).resolves.toBeUndefined();
    // The write's pid lock is released and its file removed; the tightened dir keeps only the module's file.
    expect(await readdir(s2.dir)).toEqual(['fixture_search.json']);
    expect((await lstat(s2.dir)).mode & 0o777).toBe(0o700);
    await rm(join(s2.dir, 'fixture_search.json'));
  });
});
