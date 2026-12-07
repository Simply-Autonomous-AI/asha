// The connector's file and its first verbs (the web plan cloud-connect-inference.md, R44, R54; A20's connector half,
// A29's forget case): `connector.json` written 0600 in a 0700 folder and refused at a wider mode or a shape not asha's;
// `asha --connector key` printing a key of R44's form once and storing only its SHA-256; `status`; `forget` deleting
// the cloud's record before the file and keeping the file when that fails; and none of them starting the daemon. The
// cloud's forget route is a fake `fetch`, its request's signature checked against the connector's key.

import { createPublicKey, verify } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import { CONNECTOR_BASE_URL, connector, type ConnectorIo } from '../../src/cli/connector.js';
import { httpsConnectorApi, type ConnectorAnswer } from '../../src/connector/api.js';
import { startConnectorServer } from '../../src/connector/server.js';
import {
  ConnectorFileCorrupt,
  ConnectorFileUnsafe,
  ConnectorStore,
  localKeyHash,
  newLocalKey,
  type ConnectorRecord,
} from '../../src/connector/store.js';
import { canonicalBytes, exportHostKey, newHostKey } from '../../src/daemon/cloud/signature.js';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const MODE_BITS = 0o777;
const KEY = newHostKey();
const RECORD: ConnectorRecord = {
  cloud: 'https://api-beta.simplyautonomous.ai',
  connectorId: '0123456789abcdef0123456789abcdef',
  hostId: 'h'.repeat(22),
  hostName: 'studio',
  hostPublicKey: 'A'.repeat(43),
  privateKey: exportHostKey(KEY.privateKey),
  token: 'connector.token.value',
  expiresAt: '2026-12-30T12:00:00.000Z',
  keyHash: localKeyHash('asha-old'),
};

async function world(
  forget: () => Promise<ConnectorAnswer<null>> = () => Promise.resolve({ kind: 'ok', value: null }),
) {
  const home = await mkdtemp(join(tmpdir(), 'asha-connector-cli-'));
  const store = new ConnectorStore(join(home, 'connector'));
  const out: string[] = [];
  const err: string[] = [];
  const spawned: string[] = [];
  const forgets: ConnectorRecord[] = [];
  const io: ConnectorIo = {
    store,
    api: {
      forget: (record) => {
        forgets.push(record);
        return forget();
      },
    },
    newKey: () => newLocalKey(),
  };
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    now: () => NOW,
    spawnServer: () => {
      spawned.push('spawnServer');
      return Promise.resolve(1);
    },
  } as unknown as Parameters<typeof connector>[0];
  return { home, store, out, err, spawned, forgets, io, ctx, text: () => out.join('') };
}

describe('connector.json (R44)', () => {
  it('is written 0600 in a 0700 folder and read back whole', async () => {
    const w = await world();
    await w.store.write(RECORD);
    expect((await stat(w.store.file)).mode & MODE_BITS).toBe(0o600);
    expect((await stat(join(w.home, 'connector'))).mode & MODE_BITS).toBe(0o700);
    await expect(w.store.read()).resolves.toEqual(RECORD);
  });

  it('narrows a folder that was already there, wider, to 0700', async () => {
    const w = await world();
    await mkdir(join(w.home, 'connector'), { mode: 0o755 });
    await chmod(join(w.home, 'connector'), 0o755);
    await w.store.write(RECORD);
    expect((await stat(join(w.home, 'connector'))).mode & MODE_BITS).toBe(0o700);
  });

  it('reads as none when there is no file', async () => {
    const w = await world();
    await expect(w.store.read()).resolves.toBeUndefined();
  });

  it.each([
    ['file', 0o644],
    ['folder', 0o755],
  ])('is refused when its %s is wider (%o)', async (which, mode) => {
    const w = await world();
    await w.store.write(RECORD);
    await chmod(which === 'file' ? w.store.file : join(w.home, 'connector'), mode);
    await expect(w.store.read()).rejects.toBeInstanceOf(ConnectorFileUnsafe);
  });

  it.each([
    ['a field more', { ...RECORD, extra: 1 }],
    ['a connector id of 31 characters', { ...RECORD, connectorId: 'a'.repeat(31) }],
    ['a key hash not hexadecimal', { ...RECORD, keyHash: 'Z'.repeat(64) }],
    ['an expiry not ISO 8601', { ...RECORD, expiresAt: 'soon' }],
    ['a private key not Ed25519', { ...RECORD, privateKey: Buffer.from('not a key').toString('base64') }],
  ])('is refused as not asha’s with %s', async (_what, record) => {
    const w = await world();
    await w.store.write(RECORD);
    await writeFile(w.store.file, JSON.stringify(record));
    await expect(w.store.read()).rejects.toBeInstanceOf(ConnectorFileCorrupt);
  });

  it('makes a local key of asha- and 43 base64url characters of 32 random bytes', () => {
    expect(newLocalKey(() => Buffer.alloc(32, 0xff))).toBe(`asha-${'_'.repeat(42)}8`);
    expect(newLocalKey()).toMatch(/^asha-[A-Za-z0-9_-]{43}$/);
  });
});

describe('asha --connector key, status and forget (R44, R54; A20, A29)', () => {
  it('key prints a new key once and stores only its SHA-256', async () => {
    const w = await world();
    await w.store.write(RECORD);
    await expect(connector(w.ctx, ['key'], w.io)).resolves.toBe(0);
    const printed = /Local key: {2}(\S+)/.exec(w.text())?.[1] ?? '';
    expect(printed).toMatch(/^asha-[A-Za-z0-9_-]{43}$/);
    expect(w.text()).toContain(`Base URL:   ${CONNECTOR_BASE_URL}\n`);
    const stored = await readFile(w.store.file, 'utf8');
    expect(stored).not.toContain(printed);
    expect(JSON.parse(stored)).toEqual({ ...RECORD, keyHash: localKeyHash(printed) });
  });

  it('status says what it is paired with', async () => {
    const w = await world();
    await w.store.write(RECORD);
    await expect(connector(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toBe(
      [
        `paired with:    studio (${RECORD.hostId})`,
        'cloud:          https://api-beta.simplyautonomous.ai',
        'connector id:   0123456789abcdef0123456789abcdef',
        'token expires:  2026-12-30T12:00:00.000Z',
        `base URL:       ${CONNECTOR_BASE_URL}`,
        '',
      ].join('\n'),
    );
  });

  it('forget deletes the cloud’s record, then the file', async () => {
    const w = await world();
    await w.store.write(RECORD);
    await expect(connector(w.ctx, ['forget'], w.io)).resolves.toBe(0);
    expect(w.forgets).toEqual([RECORD]);
    await expect(w.store.read()).resolves.toBeUndefined();
  });

  it('forget removes the file when the cloud had already revoked the connector', async () => {
    const w = await world(() => Promise.resolve({ kind: 'revoked' }));
    await w.store.write(RECORD);
    await expect(connector(w.ctx, ['forget'], w.io)).resolves.toBe(0);
    await expect(w.store.read()).resolves.toBeUndefined();
  });

  it('forget keeps the file and exits 1 when the cloud answers 500 (A29)', async () => {
    const w = await world(() =>
      Promise.resolve({ kind: 'failed', detail: 'POST /hosts/connector/forget answered HTTP 500' }),
    );
    await w.store.write(RECORD);
    await expect(connector(w.ctx, ['forget'], w.io)).resolves.toBe(1);
    await expect(w.store.read()).resolves.toEqual(RECORD);
    expect(w.err.join('')).toBe(
      `✗ the cloud could not forget this connector (POST /hosts/connector/forget answered HTTP 500); ${w.store.file} is kept: run asha --connector forget again\n`,
    );
  });

  it('refuses a connector.json of mode 0644 before any verb acts, exit 1', async () => {
    const w = await world();
    await w.store.write(RECORD);
    await chmod(w.store.file, 0o644);
    await expect(connector(w.ctx, ['key'], w.io)).resolves.toBe(1);
    expect(w.err.join('')).toContain('has mode 644, which lets another user read it');
    expect(JSON.parse(await readFile(w.store.file, 'utf8'))).toEqual(RECORD);
  });

  it('with none paired: key exits 1, status and forget say so and exit 0', async () => {
    const w = await world();
    await expect(connector(w.ctx, ['key'], w.io)).resolves.toBe(1);
    await expect(connector(w.ctx, ['status'], w.io)).resolves.toBe(0);
    await expect(connector(w.ctx, ['forget'], w.io)).resolves.toBe(0);
    expect(w.forgets).toEqual([]);
  });

  it.each([
    [[]],
    [['ring']],
    [['status', 'now']],
    [['serve', 'port=0']],
    [['serve', 'port=65536']],
    [['pair', 'port=1']],
  ])('refuses %j with exit code 2', async (args) => {
    const w = await world();
    await expect(connector(w.ctx, args, w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe(
      '--connector takes one verb: pair [cloud=<address>] [no-browser], serve [port=<n>], key, status or forget\n',
    );
  });

  it('never starts the daemon, whatever the verb', async () => {
    const w = await world();
    await w.store.write(RECORD);
    await connector(w.ctx, ['status'], w.io);
    await connector(w.ctx, ['key'], w.io);
    await connector(w.ctx, ['pair'], w.io);
    await connector(w.ctx, ['forget'], w.io);
    await connector(w.ctx, ['status'], w.io);
    expect(w.spawned).toEqual([]);
  });
});

describe('asha --connector pair (R26, R29, R54; A29)', () => {
  const PAIRED = {
    status: 'bound' as const,
    connectorToken: 'connector.token.new0',
    connectorId: 'fedcba9876543210fedcba9876543210',
    hostId: 'h'.repeat(22),
    hostName: 'studio',
    hostPublicKey: 'B'.repeat(43),
    expiresAt: '2026-12-30T12:00:00.000Z',
  };

  function paired(polls: Awaited<ReturnType<NonNullable<ConnectorIo['pair']>['client']['bindPollConnector']>>[]) {
    const starts: unknown[] = [];
    const sleeps: number[] = [];
    const shown: string[] = [];
    const pairIo: NonNullable<ConnectorIo['pair']> = {
      client: {
        bindStart: (cloud, request) => {
          starts.push({ cloud, ...request });
          return Promise.resolve({
            kind: 'ok',
            value: {
              deviceCode: 'device',
              userCode: 'ABCD-EFGH',
              verificationUri: 'https://simplyautonomous.ai/console/bind',
              expiresIn: 600,
              interval: 5,
            },
          });
        },
        bindPollConnector: () => {
          const next = polls.shift();
          if (next === undefined) throw new Error('polled past the script');
          return Promise.resolve(next);
        },
      },
      newHostKey: () => KEY,
      show: (address) => {
        shown.push(address);
        return Promise.resolve();
      },
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve(false);
      },
      hostName: () => "Lab's Mac",
      platform: 'darwin arm64',
    };
    return { pairIo, starts, sleeps, shown };
  }

  it('refuses while connector.json exists, naming forget, exit 2 (A29)', async () => {
    const w = await world();
    await w.store.write(RECORD);
    await expect(connector(w.ctx, ['pair'], w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe(
      '✗ this computer is already paired with studio: run asha --connector forget first, then pair again\n',
    );
    await expect(w.store.read()).resolves.toEqual(RECORD);
  });

  it('runs the device flow with kind connector, writes connector.json and prints the local key once', async () => {
    const w = await world();
    const fake = paired([
      { kind: 'ok', value: { status: 'pending' } },
      { kind: 'ok', value: { status: 'slow_down', interval: 9 } },
      { kind: 'ok', value: PAIRED },
    ]);
    const io: ConnectorIo = { ...w.io, newKey: () => 'asha-new-local-key', pair: fake.pairIo };
    const ctx = { ...w.ctx, version: '0.2.9' } as typeof w.ctx;
    await expect(connector(ctx, ['pair', 'cloud=https://api-beta.simplyautonomous.ai'], io)).resolves.toBe(0);
    expect(fake.starts).toEqual([
      {
        cloud: 'https://api-beta.simplyautonomous.ai',
        publicKey: KEY.publicKey,
        name: 'Lab-s Mac',
        platform: 'darwin arm64',
        version: '0.2.9',
        kind: 'connector',
      },
    ]);
    expect(fake.sleeps).toEqual([5_000, 5_000, 9_000]);
    expect(fake.shown).toEqual(['https://simplyautonomous.ai/console/bind']);
    await expect(w.store.read()).resolves.toEqual({
      cloud: 'https://api-beta.simplyautonomous.ai',
      connectorId: PAIRED.connectorId,
      hostId: PAIRED.hostId,
      hostName: 'studio',
      hostPublicKey: PAIRED.hostPublicKey,
      privateKey: exportHostKey(KEY.privateKey),
      token: PAIRED.connectorToken,
      expiresAt: PAIRED.expiresAt,
      keyHash: localKeyHash('asha-new-local-key'),
    });
    expect(w.text().split('asha-new-local-key')).toHaveLength(2);
    expect(w.text()).toContain(`Base URL:   ${CONNECTOR_BASE_URL}`);
  });

  it('ends with exit 1 and nothing written when the code expires', async () => {
    const w = await world();
    const fake = paired([{ kind: 'ok', value: { status: 'expired', reason: 'code' } }]);
    await expect(connector(w.ctx, ['pair'], { ...w.io, pair: fake.pairIo })).resolves.toBe(1);
    expect(w.err.join('')).toBe('✗ the code expired: run asha --connector pair again\n');
    await expect(w.store.read()).resolves.toBeUndefined();
  });
});

describe('asha --connector serve (R42)', () => {
  it('exits 1 naming port= when the port is in use', async () => {
    const w = await world();
    await w.store.write(RECORD);
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const port = (taken.address() as AddressInfo).port;
    const closed: string[] = [];
    const io: ConnectorIo = {
      ...w.io,
      serve: {
        link: () => ({ request: () => undefined, close: () => closed.push('link') }),
        start: startConnectorServer,
      },
    };
    try {
      await expect(connector(w.ctx, ['serve', `port=${String(port)}`], io)).resolves.toBe(1);
    } finally {
      taken.close();
    }
    expect(w.err.join('')).toBe(`✗ port ${String(port)} is in use on 127.0.0.1: name another with port=<n>\n`);
  });

  it('serves on the paired key until Ctrl-C, then closes the session and the server, starting no daemon', async () => {
    const w = await world();
    await w.store.write(RECORD);
    let interrupt: () => void = () => undefined;
    const events: string[] = [];
    const io: ConnectorIo = {
      ...w.io,
      serve: {
        link: (_store, record) => {
          events.push(`link ${record.hostName}`);
          return { request: () => undefined, close: () => events.push('link closed') };
        },
        start: (props) => {
          events.push(`start ${String(props.port)} ${props.keyHash.toString('hex')}`);
          return Promise.resolve({
            address: '127.0.0.1',
            port: props.port,
            close: () => {
              events.push('server closed');
              return Promise.resolve();
            },
          });
        },
      },
    };
    const ctx = {
      ...w.ctx,
      interrupt: () =>
        new Promise<void>((resolve) => {
          interrupt = resolve;
        }),
    } as typeof w.ctx;
    const done = connector(ctx, ['serve'], io);
    for (let wait = 0; wait < 100 && w.text() === ''; wait += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(w.text()).toBe(
      "Serving studio's models at http://127.0.0.1:11473/v1 for the tools on this computer. Ctrl-C stops it.\n",
    );
    interrupt();
    await expect(done).resolves.toBe(0);
    expect(events).toEqual([`link studio`, `start 11473 ${RECORD.keyHash}`, 'link closed', 'server closed']);
    // A20: serve runs the endpoint in this process and never starts the daemon.
    expect(w.spawned).toEqual([]);
  });

  it('exits 1 when nothing is paired', async () => {
    const w = await world();
    await expect(connector(w.ctx, ['serve'], w.io)).resolves.toBe(1);
    expect(w.err.join('')).toBe('No connector is paired on this computer.\nPair one first: asha --connector pair.\n');
  });
});

describe("the cloud's forget route, as the connector calls it (R31, R32)", () => {
  function fetchOf(status: number, body: unknown, seen: Request[]): typeof fetch {
    return (input, init) => {
      seen.push(new Request(input, init));
      return Promise.resolve(new Response(body === null ? null : JSON.stringify(body), { status }));
    };
  }

  it('posts with the connector token and a signature of its own key, and reads 204 as done', async () => {
    const seen: Request[] = [];
    const api = httpsConnectorApi({ fetch: fetchOf(204, null, seen), now: () => NOW });
    await expect(api.forget(RECORD)).resolves.toEqual({ kind: 'ok', value: null });
    const request = seen[0] as Request;
    expect(request.url).toBe('https://api-beta.simplyautonomous.ai/hosts/connector/forget');
    expect(request.headers.get('authorization')).toBe('Connector connector.token.value');
    const timestamp = request.headers.get('x-sa-timestamp') ?? '';
    expect(timestamp).toBe(String(NOW / 1000));
    const bytes = canonicalBytes({
      method: 'POST',
      path: '/hosts/connector/forget',
      rawQuery: '',
      body: '',
      timestamp,
    });
    const signature = Buffer.from(request.headers.get('x-sa-signature') ?? '', 'base64url');
    expect(verify(null, bytes, createPublicKey(KEY.privateKey), signature)).toBe(true);
  });

  it.each([
    [401, { error: 'connector_revoked' }, { kind: 'revoked' }],
    [404, { error: 'connectors_off' }, { kind: 'off' }],
    [500, { error: 'boom' }, { kind: 'failed', detail: 'POST /hosts/connector/forget answered HTTP 500' }],
    [401, { error: 'unauthorized' }, { kind: 'failed', detail: 'POST /hosts/connector/forget answered HTTP 401' }],
  ])('reads %i %j as %j', async (status, body, expected) => {
    const api = httpsConnectorApi({ fetch: fetchOf(status, body, []), now: () => NOW });
    await expect(api.forget(RECORD)).resolves.toEqual(expected);
  });

  it('reads a network failure as unreachable', async () => {
    const api = httpsConnectorApi({ fetch: () => Promise.reject(new Error('ECONNREFUSED')), now: () => NOW });
    await expect(api.forget(RECORD)).resolves.toEqual({ kind: 'unreachable', detail: 'ECONNREFUSED' });
  });
});

describe("the mint's session routes and the connector's renew, as the connector calls them (R32, R34, R48)", () => {
  function answering(status: number, body: unknown, seen: Request[] = []): typeof fetch {
    return (input, init) => {
      seen.push(new Request(input, init));
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    };
  }
  const HOSTS = {
    http: 'abc.appsync-api.us-west-2.amazonaws.com',
    realtime: 'abc.appsync-realtime-api.us-west-2.amazonaws.com',
  };

  it('starts a session on the paired host with the connector token, and reads its grant', async () => {
    const seen: Request[] = [];
    const grant = { token: 'tab.token.x', role: 'owner', hostPublicKey: 'A'.repeat(43), hosts: HOSTS };
    const api = httpsConnectorApi({ fetch: answering(200, grant, seen), now: () => NOW });
    await expect(api.start(RECORD)).resolves.toEqual({ kind: 'ok', value: grant });
    expect(seen[0]?.url).toBe(`https://api-beta.simplyautonomous.ai/hosts/${'h'.repeat(22)}/session`);
    expect(seen[0]?.headers.get('authorization')).toBe('Connector connector.token.value');
    const other = httpsConnectorApi({ fetch: answering(200, { ...grant, role: 'operator' }), now: () => NOW });
    await expect(other.start(RECORD)).resolves.toEqual({
      kind: 'failed',
      detail: `POST /hosts/${'h'.repeat(22)}/session answered HTTP 200 outside the contract`,
    });
  });

  it('rings with the token and the tab key, and renews the tab token', async () => {
    const seen: Request[] = [];
    const ring = httpsConnectorApi({ fetch: answering(200, { rung: true }, seen), now: () => NOW });
    await expect(ring.ring(RECORD, 'tab.token.x', 'tpk')).resolves.toEqual({ kind: 'ok', value: null });
    expect(await seen[0]?.json()).toEqual({ token: 'tab.token.x', tpk: 'tpk' });
    const renew = httpsConnectorApi({ fetch: answering(200, { token: 'tab.token.y' }), now: () => NOW });
    await expect(renew.renew(RECORD, 'tab.token.x')).resolves.toEqual({ kind: 'ok', value: 'tab.token.y' });
  });

  it.each([
    [401, { error: 'connector_revoked' }, { kind: 'revoked' }],
    [404, { error: 'connectors_off' }, { kind: 'off' }],
    [404, { error: 'relay_off' }, { kind: 'relay_off' }],
    [
      429,
      { error: 'capped', scope: 'caller', until: '2026-12-01T00:00:00.000Z' },
      { kind: 'capped', until: Date.parse('2026-12-01T00:00:00.000Z') },
    ],
    [
      403,
      { error: 'session_refused' },
      { kind: 'failed', detail: `POST /hosts/${'h'.repeat(22)}/session answered HTTP 403` },
    ],
  ])('reads a start answered %i %j as %j', async (status, body, expected) => {
    const api = httpsConnectorApi({ fetch: answering(status, body), now: () => NOW });
    await expect(api.start(RECORD)).resolves.toEqual(expected);
  });

  it('renews the connector token, or reads not_yet', async () => {
    const renewed = { connectorToken: 'connector.token.next', expiresAt: '2027-01-29T12:00:00.000Z' };
    const api = httpsConnectorApi({ fetch: answering(200, renewed), now: () => NOW });
    await expect(api.renewConnector(RECORD)).resolves.toEqual({
      kind: 'ok',
      value: { kind: 'renewed', token: 'connector.token.next', expiresAt: '2027-01-29T12:00:00.000Z' },
    });
    const early = httpsConnectorApi({ fetch: answering(409, { error: 'not_yet' }), now: () => NOW });
    await expect(early.renewConnector(RECORD)).resolves.toEqual({ kind: 'ok', value: { kind: 'not_yet' } });
  });
});
