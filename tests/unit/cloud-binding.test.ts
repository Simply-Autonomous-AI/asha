// The binding store (docs/plans/archive/cloud-connect-binding.md; the web plan's R19, R24): the binding file present exactly
// while bound, its secrets in the store under `cloud`; a corrupt or half-made binding never read as unbound; a renewal
// or a removal for a binding that has since changed (a --login or --logout beside a running daemon) changes nothing.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BindingCorrupt, BindingStore, type Binding } from '../../src/daemon/cloud/binding.js';
import { allowLoopbackCloud } from '../../src/daemon/cloud/client.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { LockHeld } from '../../src/daemon/process/index.js';
import { FileSecretStore } from '../../src/daemon/secrets/index.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { RecordingLogger } from '../helpers/fakes.js';

const BINDING: Binding = {
  cloud: 'https://api-beta.simplyautonomous.ai',
  hostId: 'AAAAAAAAAAAAAAAAAAAAAA',
  name: 'lab-mac',
  userName: 'testuser2',
  tokenExpiresAt: '2026-12-26T12:00:00.000Z',
  boundAt: '2026-11-26T12:00:00.000Z',
};

async function store() {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-binding-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const logger = new RecordingLogger();
  return {
    home,
    paths,
    logger,
    store: bindingStore(
      paths,
      logger,
      1,
      () => false,
      () => Promise.resolve(false),
    ),
  };
}

const TOKEN = 'host.token.value';

/** A store whose locks a live process 999 holds until `release` is called; each retry's wait is counted. */
async function heldStore(lock: 'cloud' | 'secrets') {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-lock-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const logger = new RecordingLogger();
  const alive = new Set<number>();
  const isAlive = (pid: number) => alive.has(pid);
  const waits: number[] = [];
  let releaseAfter = Infinity;
  const lockFile = lock === 'cloud' ? join(paths.cloudDir, 'cloud.lock') : join(paths.secretsDir, 'secrets.lock');
  const store = new BindingStore({
    dir: paths.cloudDir,
    file: paths.cloudBindingFile,
    secrets: new FileSecretStore({
      home,
      dir: paths.secretsDir,
      logger,
      pid: 1,
      isAlive,
      insideGitTree: () => Promise.resolve(false),
    }),
    pid: 1,
    isAlive,
    logger,
    wait: async (ms) => {
      waits.push(ms);
      if (waits.length >= releaseAfter) await rm(lockFile, { force: true });
    },
  });
  await store.save(BINDING, newHostKey().privateKey, TOKEN);
  const hold = async () => {
    alive.add(999);
    await writeFile(lockFile, '999');
  };
  return {
    paths,
    store,
    waits,
    hold,
    releaseAfter: (n: number) => {
      releaseAfter = n;
    },
  };
}

describe('the binding store', () => {
  it('reads back what it saved, and nothing once removed', async () => {
    const s = await store();
    const key = newHostKey();
    expect(await s.store.read()).toBeUndefined();
    await s.store.save(BINDING, key.privateKey, TOKEN);
    const host = await s.store.read();
    expect([host?.binding, host?.token, host?.key.publicKey]).toEqual([BINDING, TOKEN, key.publicKey]);
    await s.store.remove();
    expect(await s.store.read()).toBeUndefined();
  });

  // The names the client accepts at the poll are read back: a name saved after approval must not leave an unreadable binding.
  it.each([
    ['an emoji with its variation selector', 'sam❤\uFE0F'],
    ['128 characters', 'u'.repeat(128)],
  ])('reads back a user name of %s', async (_what, userName) => {
    const s = await store();
    await s.store.save({ ...BINDING, userName }, newHostKey().privateKey, TOKEN);
    expect((await s.store.read())?.binding.userName).toBe(userName);
  });

  it('a binding file whose secrets are gone is corrupt, not unbound', async () => {
    const s = await store();
    await mkdir(s.paths.cloudDir, { recursive: true });
    await writeFile(s.paths.cloudBindingFile, JSON.stringify(BINDING));
    await expect(s.store.read()).rejects.toThrow(BindingCorrupt);
    await expect(s.store.read()).rejects.toThrow("the secret store holds no key or no token for it (module 'cloud')");
  });

  it.each([
    ['not JSON', 'it is not a JSON object'],
    [
      JSON.stringify({ ...BINDING, extra: 'x' }),
      'it does not hold exactly boundAt, cloud, hostId, name, tokenExpiresAt, userName, each a string',
    ],
    [
      JSON.stringify({ ...BINDING, hostId: 7 }),
      'it does not hold exactly boundAt, cloud, hostId, name, tokenExpiresAt, userName, each a string',
    ],
  ])('a binding file holding %s is corrupt', async (text, detail) => {
    const s = await store();
    await mkdir(s.paths.cloudDir, { recursive: true });
    await writeFile(s.paths.cloudBindingFile, text);
    await expect(s.store.readBinding()).rejects.toThrow(
      `${s.paths.cloudBindingFile}: ${detail}; run asha --logout to remove the binding, then asha --login to bind again`,
    );
  });

  it('renews and removes only the binding it was told of', async () => {
    const s = await store();
    await s.store.save(BINDING, newHostKey().privateKey, TOKEN);
    expect(await s.store.renew('BBBBBBBBBBBBBBBBBBBBBB', 'host.token.other', '2027-01-01T00:00:00.000Z')).toBe(false);
    expect(await s.store.removeIf('BBBBBBBBBBBBBBBBBBBBBB')).toBe(false);
    expect((await s.store.read())?.token).toBe(TOKEN);
    expect(await s.store.renew(BINDING.hostId, 'host.token.second', '2027-01-01T00:00:00.000Z')).toBe(true);
    const host = await s.store.read();
    expect([host?.token, host?.binding.tokenExpiresAt]).toEqual(['host.token.second', '2027-01-01T00:00:00.000Z']);
    expect(await s.store.removeIf(BINDING.hostId)).toBe(true);
    expect(await s.store.read()).toBeUndefined();
  });

  it.each([
    ['an http cloud', { cloud: 'http://example.com' }],
    ['a loopback cloud outside a test’s switch', { cloud: 'http://127.0.0.1:8123' }],
    ['a token expiry that is not a time', { tokenExpiresAt: 'soon' }],
    ['a token expiry with an escape after it', { tokenExpiresAt: '2026-12-26T12:00:00.000Z\u001b[2J' }],
    ['a token expiry Date.parse reads past an escape', { tokenExpiresAt: 'Dec 26 2026 (\u001b[2J)' }],
    ['a token expiry that is a date alone', { tokenExpiresAt: '2026-12-26' }],
    ['a user name with an escape', { userName: 'testuser2\u001b]0;owned\u0007' }],
    ['a user name of 129 characters', { userName: 'u'.repeat(129) }],
    ['a host id of 65 characters', { hostId: 'A'.repeat(65) }],
    ['an empty name', { name: '' }],
  ])('a binding file with %s is corrupt (findings 3, 6, 9)', async (_what, change) => {
    const s = await store();
    await mkdir(s.paths.cloudDir, { recursive: true });
    await writeFile(s.paths.cloudBindingFile, JSON.stringify({ ...BINDING, ...change }));
    await expect(s.store.readBinding()).rejects.toThrow(
      'a field is not of its form (an https cloud address, ISO 8601 times, names without control characters)',
    );
  });

  it('a loopback cloud is read while a test’s switch is on', async () => {
    const s = await store();
    await mkdir(s.paths.cloudDir, { recursive: true });
    await writeFile(s.paths.cloudBindingFile, JSON.stringify({ ...BINDING, cloud: 'http://127.0.0.1:8123' }));
    allowLoopbackCloud(true);
    try {
      expect((await s.store.readBinding())?.cloud).toBe('http://127.0.0.1:8123');
    } finally {
      allowLoopbackCloud(false);
    }
  });

  it('a stored key that is not an Ed25519 key is corrupt, its bytes unsaid', async () => {
    const s = await store();
    await s.store.save(BINDING, newHostKey().privateKey, TOKEN);
    await writeFile(
      join(s.paths.secretsDir, 'cloud.json'),
      // Base64url of bytes that are not a PKCS #8 key, made here so no key-like literal is in the tree.
      JSON.stringify({ HOST_KEY: Buffer.from('not a key').toString('base64url'), HOST_TOKEN: TOKEN }),
    );
    const read = s.store.read();
    await expect(read).rejects.toThrow(BindingCorrupt);
    await expect(s.store.read()).rejects.toThrow(
      `${s.paths.cloudBindingFile}: the stored key is not an Ed25519 private key;`,
    );
  });

  it.each(['tok\nen.0123456789', 'short'])(
    'a stored token %j no request could carry is corrupt (finding 2)',
    async (token) => {
      const s = await store();
      const key = newHostKey();
      await s.store.save(BINDING, key.privateKey, TOKEN);
      const secrets = JSON.parse(await readFile(join(s.paths.secretsDir, 'cloud.json'), 'utf8')) as Record<
        string,
        string
      >;
      await writeFile(join(s.paths.secretsDir, 'cloud.json'), JSON.stringify({ ...secrets, HOST_TOKEN: token }));
      await expect(s.store.read()).rejects.toThrow("the stored token is not of the contract's form (module 'cloud')");
    },
  );

  it('refuses to store or renew a token no request could carry (finding 2)', async () => {
    const s = await store();
    await expect(s.store.save(BINDING, newHostKey().privateKey, 'tok\nen.0123456789')).rejects.toThrow(
      "the host token is not of the contract's form: not stored",
    );
    await expect(s.store.readBinding()).resolves.toBeUndefined();
    await s.store.save(BINDING, newHostKey().privateKey, TOKEN);
    await expect(s.store.renew(BINDING.hostId, 'x\u0000y.0123456789abc', '2027-01-01T00:00:00Z')).rejects.toThrow(
      "the renewed token is not of the contract's form: not stored",
    );
    expect((await s.store.read())?.token).toBe(TOKEN);
  });

  it('a status file that is not a check-in status is corrupt', async () => {
    const s = await store();
    await mkdir(s.paths.cloudDir, { recursive: true });
    await writeFile(join(s.paths.cloudDir, 'status.json'), JSON.stringify({ hostId: 'h', at: 'now', result: 'ok' }));
    await expect(s.store.readStatus()).rejects.toThrow('it is not a check-in status');
  });

  describe('one cloud.lock around every change (findings 6, 7)', () => {
    it.each(['cloud', 'secrets'] as const)(
      'a removal waits while another live process holds the %s lock, then removes the secrets and the binding',
      async (lock) => {
        const s = await heldStore(lock);
        await s.hold();
        s.releaseAfter(3);
        await s.store.remove();
        expect(s.waits).toEqual([250, 250, 250]);
        expect(await s.store.read()).toBeUndefined();
        await expect(readFile(join(s.paths.secretsDir, 'cloud.json'), 'utf8')).rejects.toThrow('ENOENT');
      },
    );

    it('a lock held past the wait is LockHeld, after about five seconds of tries', async () => {
      const s = await heldStore('cloud');
      await s.hold();
      await expect(s.store.remove()).rejects.toThrow(LockHeld);
      expect(s.waits).toEqual(Array<number>(19).fill(250));
      expect((await s.store.read())?.token).toBe(TOKEN);
    });

    it('the secrets go first: when the key and token are deleted, the binding file is still there', async () => {
      const s = await store();
      const inner = new FileSecretStore({
        home: s.home,
        dir: s.paths.secretsDir,
        logger: new RecordingLogger(),
        pid: 1,
        isAlive: () => false,
        insideGitTree: () => Promise.resolve(false),
      });
      const seen: boolean[] = [];
      const secrets = {
        get: (m: string) => inner.get(m),
        set: (m: string, n: string, v: string) => inner.set(m, n, v),
        names: (m: string) => inner.names(m),
        allValues: () => inner.allValues(),
        deleteModule: async (m: string) => {
          seen.push(
            await readFile(s.paths.cloudBindingFile).then(
              () => true,
              () => false,
            ),
          );
          await inner.deleteModule(m);
        },
      };
      const ordered = new BindingStore({
        dir: s.paths.cloudDir,
        file: s.paths.cloudBindingFile,
        secrets,
        pid: 1,
        isAlive: () => false,
        logger: new RecordingLogger(),
      });
      await ordered.save(BINDING, newHostKey().privateKey, TOKEN);
      await ordered.remove();
      await ordered.save(BINDING, newHostKey().privateKey, TOKEN);
      expect(await ordered.removeIf(BINDING.hostId)).toBe(true);
      expect(seen).toEqual([true, true]);
    });

    it.each([
      ['save', (st: BindingStore) => st.save(BINDING, newHostKey().privateKey, TOKEN)],
      ['renew', (st: BindingStore) => st.renew(BINDING.hostId, 'host.token.second', '2027-01-01T00:00:00Z')],
      ['removeIf', (st: BindingStore) => st.removeIf(BINDING.hostId)],
    ] as const)('%s holds cloud.lock too', async (_name, change) => {
      const s = await heldStore('cloud');
      await s.hold();
      await expect(change(s.store)).rejects.toThrow(LockHeld);
      expect((await s.store.read())?.token).toBe(TOKEN);
    });
  });

  it('reads a last-use file that holds no time as none, and logs it (D326 F4)', async () => {
    const s = await store();
    await mkdir(s.paths.cloudDir, { recursive: true });
    await writeFile(join(s.paths.cloudDir, 'last-use'), 'soon\n');
    expect(await s.store.readLastUse()).toBeUndefined();
    expect(s.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'cloud.last_use_unreadable',
        fields: { file: join(s.paths.cloudDir, 'last-use'), detail: 'it does not hold a time; read as no saved time' },
      },
    ]);
  });
});
