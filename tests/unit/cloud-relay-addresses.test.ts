// What the host will connect to, and what it assumes of the mint's answer when the mint leaves a field out (Cloud Connect
// 2, the web plan's R4, R23; A8's `channels` and `grants` clause, A9's address clause). The host refuses any address that
// is not one of the two names the mint returned and any name that is not an AppSync API or real-time name in us-west-2;
// every connection is `wss`, with TLS 1.2 or later, and no code here lowers Node's own floor of 1.2.

import { createSign, generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_MIN_VERSION } from 'node:tls';

import { describe, expect, it } from 'vitest';

import { parseGrant } from '../../src/daemon/cloud/relay-api.js';
import { RelayConnection, type SocketLike } from '../../src/daemon/cloud/relay-socket.js';
import { RecordingLogger } from '../helpers/fakes.js';

const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const HOST_ID = Buffer.alloc(16, 0x0f).toString('base64url');
const HST = '0f'.repeat(16);
const ACCT = 'a1'.repeat(20);
const OCAL = 'ca'.repeat(20);
const API = 'abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com';
const REALTIME = 'abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com';
const REFUSED = { ok: false, why: 'the Event API names are not AppSync names in us-west-2' };
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function hostToken(): string {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64({
    aud: 'sa-relay',
    rol: 'host',
    acct: ACCT,
    hst: HST,
    stg: 'beta',
    iat: 1_000,
    exp: 1_300,
  })}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

/** The mint's 200 body with `hosts` as given, and `omit` leaving fields out. */
function body(hosts: unknown, omit: readonly string[] = []): Record<string, unknown> {
  const whole: Record<string, unknown> = {
    token: hostToken(),
    acct: ACCT,
    hst: HST,
    ocal: OCAL,
    keys: [{ kid: 'k1', publicKey: PEM }],
    hosts,
    channels: false,
    grants: [],
  };
  omit.forEach((name) => Reflect.deleteProperty(whole, name));
  return whole;
}

/** parseGrant's answer with its key map written as each key's PEM, so the whole of it compares exactly. */
function readable(parsed: ReturnType<typeof parseGrant>): unknown {
  if (!parsed.ok) return parsed;
  const keys = [...parsed.grant.keys].map(([kid, key]) => [
    kid,
    key.export({ type: 'spki', format: 'pem' }).toString(),
  ]);
  return { ok: true, grant: { ...parsed.grant, keys } };
}

/** The whole grant parseGrant reads from `body(hosts)`, with what `extra` changes. */
function grantOf(hosts: { http: string; realtime: string }, extra: Record<string, unknown> = {}): unknown {
  return {
    ok: true,
    grant: {
      token: hostToken(),
      stage: 'beta',
      acct: ACCT,
      hst: HST,
      ocal: OCAL,
      lifetimeSeconds: 300,
      keys: [['k1', PEM]],
      hosts,
      channels: false,
      artifacts: false,
      uploads: false,
      bucket: undefined,
      grants: [],
      ...extra,
    },
  };
}

describe('the two names the mint returns (R23; A9)', () => {
  it('are taken when they are an AppSync API name and real-time name in us-west-2, a label of up to 64 characters', () => {
    expect(readable(parseGrant(body({ http: API, realtime: REALTIME }), HOST_ID))).toEqual(
      grantOf({ http: API, realtime: REALTIME }),
    );
    const long = 'a1'.repeat(32);
    const longest = {
      http: `${long}.appsync-api.us-west-2.amazonaws.com`,
      realtime: `${long}.appsync-realtime-api.us-west-2.amazonaws.com`,
    };
    expect(readable(parseGrant(body(longest), HOST_ID))).toEqual(grantOf(longest));
    const tooLong = `${long}a`;
    expect(
      parseGrant(body({ http: `${tooLong}.appsync-api.us-west-2.amazonaws.com`, realtime: REALTIME }), HOST_ID),
    ).toEqual(REFUSED);
  });

  it.each([
    ['another region', 'abc.appsync-api.us-east-1.amazonaws.com'],
    ['a neighbouring region name', 'abc.appsync-api.us-west-22.amazonaws.com'],
    ['another domain', 'evil.example'],
    ['AppSync’s name inside another domain', 'abc.appsync-api.us-west-2.amazonaws.com.evil.example'],
    ['AppSync’s name behind a user name', 'abc.appsync-api.us-west-2.amazonaws.com@evil.example'],
    ['AppSync’s name as a path', 'evil.example/abc.appsync-api.us-west-2.amazonaws.com'],
    ['a trailing path', 'abc.appsync-api.us-west-2.amazonaws.com/'],
    ['a port', 'abc.appsync-api.us-west-2.amazonaws.com:443'],
    ['a trailing dot', 'abc.appsync-api.us-west-2.amazonaws.com.'],
    ['a trailing line break', 'abc.appsync-api.us-west-2.amazonaws.com\n'],
    ['a scheme', 'https://abc.appsync-api.us-west-2.amazonaws.com'],
    ['capitals', 'ABC.appsync-api.us-west-2.amazonaws.com'],
    ['an underscore', 'a_c.appsync-api.us-west-2.amazonaws.com'],
    ['two labels before the name', 'a.b.appsync-api.us-west-2.amazonaws.com'],
    ['no label', '.appsync-api.us-west-2.amazonaws.com'],
    ['the empty string', ''],
    ['the realtime name in the API’s place', REALTIME],
  ])('refuse an API name with %s', (_name, bad) => {
    expect(parseGrant(body({ http: bad, realtime: REALTIME }), HOST_ID)).toEqual(REFUSED);
  });

  it.each([
    ['another region', 'abc.appsync-realtime-api.eu-west-1.amazonaws.com'],
    ['another American region', 'abc.appsync-realtime-api.us-east-1.amazonaws.com'],
    ['a neighbouring region name', 'abc.appsync-realtime-api.us-west-22.amazonaws.com'],
    ['another domain', 'evil.example'],
    ['AppSync’s name inside another domain', 'abc.appsync-realtime-api.us-west-2.amazonaws.com.evil.example'],
    ['a port', 'abc.appsync-realtime-api.us-west-2.amazonaws.com:8443'],
    ['a path', 'abc.appsync-realtime-api.us-west-2.amazonaws.com/event/realtime'],
    ['a trailing line break', 'abc.appsync-realtime-api.us-west-2.amazonaws.com\n'],
    ['a scheme', 'wss://abc.appsync-realtime-api.us-west-2.amazonaws.com'],
    ['capitals', 'abc.appsync-realtime-api.us-west-2.AMAZONAWS.com'],
    ['the empty string', ''],
    ['the API name in the real-time name’s place', API],
  ])('refuse a real-time name with %s', (_name, bad) => {
    expect(parseGrant(body({ http: API, realtime: bad }), HOST_ID)).toEqual(REFUSED);
  });

  it.each([
    ['no hosts', undefined],
    ['hosts that is not an object', 'abc'],
    ['hosts that is a list', [API, REALTIME]],
    ['hosts with no real-time name', { http: API }],
    ['hosts with no API name', { realtime: REALTIME }],
    ['names that are not strings', { http: 42, realtime: null }],
  ])('refuse %s', (_name, hosts) => {
    expect(parseGrant(body(hosts), HOST_ID)).toEqual(REFUSED);
  });

  it('are the only address a connection is opened to, as a wss URL, with the API name in the header', async () => {
    const urls: string[] = [];
    const protocols: string[][] = [];
    const socket = (url: string, subprotocols: string[]): SocketLike => {
      urls.push(url);
      protocols.push(subprotocols);
      const listeners = new Map<string, (event: { readonly data: unknown }) => void>();
      return {
        readyState: 1,
        send: (data: string) => {
          if ((JSON.parse(data) as { type: string }).type === 'connection_init')
            listeners.get('message')?.({
              data: JSON.stringify({ type: 'connection_ack', connectionTimeoutMs: 60_000 }),
            });
        },
        close: () => undefined,
        addEventListener: (type: string, listener: (event: { readonly data: unknown }) => void) => {
          listeners.set(type, listener);
          if (type === 'open')
            queueMicrotask(() => {
              listener({ data: undefined });
            });
        },
      };
    };
    const connection = await RelayConnection.connect(
      {
        open: socket,
        clock: { now: () => 0, elapsed: () => 0, schedule: () => () => undefined },
        random: () => Buffer.alloc(12),
        logger: new RecordingLogger(),
        role: 'doorbell',
      },
      { http: API, realtime: REALTIME },
      'a.b.c',
    );
    connection.close();
    expect(urls).toEqual([`wss://${REALTIME}/event/realtime`]);
    const header = Buffer.from((protocols[0]?.[1] ?? '').replace('header-', ''), 'base64url').toString('utf8');
    expect(JSON.parse(header)).toEqual({ host: API, Authorization: 'a.b.c' });
  });
});

describe('TLS 1.2 or later (R23)', () => {
  const SOURCE = join(import.meta.dirname, '..', '..', 'src');

  it("is Node's own floor, which nothing in the harness or its launcher lowers", () => {
    expect(DEFAULT_MIN_VERSION).toBe('TLSv1.2');
    const files = readdirSync(SOURCE, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(100);
    const lowering = [
      'rejectUnauthorized',
      'NODE_TLS_REJECT_UNAUTHORIZED',
      'minVersion',
      'secureProtocol',
      'tls-min-v1',
      'DEFAULT_MIN_VERSION',
    ];
    const found = files.flatMap((name) => {
      const text = readFileSync(join(SOURCE, name), 'utf8');
      return lowering.filter((word) => text.includes(word)).map((word) => `${name}: ${word}`);
    });
    expect(found).toEqual([]);
    const launcher = readFileSync(join(SOURCE, '..', 'asha'), 'utf8');
    expect(lowering.filter((word) => launcher.includes(word))).toEqual([]);
    // The one place a socket is made, and it is given the URL the connection built: the relay's own client
    // (relay-websocket.ts, over node:https with none of the options above), never Node's own WebSocket (debt D385).
    const makers = (maker: string): string[] =>
      files.filter((name) => readFileSync(join(SOURCE, name), 'utf8').includes(maker));
    expect({ bounded: makers('new BoundedWebSocket('), node: makers('new WebSocket(') }).toEqual({
      bounded: ['daemon/cloud/index.ts'],
      node: [],
    });
  });
});

describe('a mint answer that leaves out channels and grants (R4; A8)', () => {
  it('reads a missing channels as false and a missing grants as empty, and refuses a wrong type for either', () => {
    const hosts = { http: API, realtime: REALTIME };
    expect(readable(parseGrant(body(hosts, ['channels', 'grants']), HOST_ID))).toEqual(grantOf(hosts));
    expect(readable(parseGrant(body(hosts, ['grants']), HOST_ID))).toEqual(grantOf(hosts));
    expect(readable(parseGrant({ ...body(hosts), channels: true }, HOST_ID))).toEqual(
      grantOf(hosts, { channels: true }),
    );
    expect(parseGrant({ ...body({ http: API, realtime: REALTIME }), channels: 'true' }, HOST_ID)).toEqual({
      ok: false,
      why: 'channels is not a boolean',
    });
    expect(parseGrant({ ...body({ http: API, realtime: REALTIME }), grants: null }, HOST_ID)).toEqual({
      ok: false,
      why: 'grants is not a list of grants',
    });
  });
});
