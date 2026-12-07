// The HTTPS client of the cloud's host routes (docs/plans/archive/cloud-connect-binding.md; the web plan's "API contract", R17,
// R20): each route's exact request — URL, method, headers, body, no redirect followed — and each answer of the
// contract decoded as data, every other answer named; the 30 s bound on a request that hangs; the cloud address rule.

import { createPrivateKey, verify } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CLOUD_REQUEST_MS,
  DEFAULT_CLOUD,
  HostSigner,
  HttpsCloudClient,
  allowLoopbackCloud,
  cloudAddress,
  type CheckinReport,
} from '../../src/daemon/cloud/client.js';
import { canonicalBytes } from '../../src/daemon/cloud/signature.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeFetch, ManualSchedule, hangUntilAborted, json } from '../helpers/fakes.js';

const CLOUD = 'https://api-beta.simplyautonomous.ai';
// The vector's test-only key pair (tests/fixtures/cloud/host-signature.json): it signs nothing real.
const KEY = createPrivateKey({
  key: {
    kty: 'OKP',
    crv: 'Ed25519',
    x: 'c93trnxcYDWG0D5Ure1ReZWNI2KTxGJj3Cl8MyeVjzk',
    d: 'AIg6THKGnyZWBNC4hl3WoFmYGjE0XgaAM7niYRh1BC4',
  },
  format: 'jwk',
});
const NOW = 1_790_000_000_000;
/** How many minutes the year 9999's end is from NOW: what R52 says of a cloud time that far off. */
const FAR_MINUTES = Math.round((Date.parse('9999-12-31T00:00:00.000Z') - NOW) / 60_000);
const REPORT: CheckinReport = {
  version: '1.4.0',
  build: 'abc1234',
  uptime: 3600,
  platform: 'darwin',
  state: 'idle',
  usedInLast24h: true,
};
const STARTED = {
  deviceCode: 'd'.repeat(43),
  userCode: 'BCDF-GHJK',
  verificationUri: 'https://test.simplyautonomous.ai/account/hosts/bind',
  expiresIn: 600,
  interval: 5,
};

function client(handler: (url: string, init: RequestInit | undefined) => Promise<Response> | Response) {
  const fetches = new FakeFetch(handler);
  const schedule = new ManualSchedule();
  return {
    fetches,
    schedule,
    client: new HttpsCloudClient({ fetch: fetches.fetch, schedule: schedule.schedule, now: () => NOW }),
  };
}

const signer = () => new HostSigner(KEY, () => NOW);
const headersOf = (init: RequestInit | undefined) => init?.headers as Record<string, string>;

describe('the four requests, as the contract has them', () => {
  it('bind/start: an unsigned JSON POST, no redirect followed; its answer decoded', async () => {
    const { client: c, fetches, schedule } = client(() => json(200, STARTED));
    const request = { publicKey: 'p'.repeat(43), name: 'lab-mac', platform: 'darwin arm64', version: '0.2.7' };
    expect(await c.bindStart(CLOUD, request)).toEqual({ kind: 'ok', value: STARTED });
    expect(fetches.requests.map((r) => [r.url, r.init?.method, r.init?.redirect, r.init?.body])).toEqual([
      [`${CLOUD}/hosts/bind/start`, 'POST', 'error', JSON.stringify(request)],
    ]);
    expect(headersOf(fetches.requests[0]?.init)).toEqual({ 'content-type': 'application/json' });
    // The 30 s bound was armed and cleared.
    expect(schedule.pending()).toEqual([]);
  });

  it('bind/poll: signed over the exact body, at the signer’s clock', async () => {
    const { client: c, fetches } = client(() => json(200, { status: 'pending' }));
    expect(await c.bindPoll(CLOUD, signer(), 'x')).toEqual({ kind: 'ok', value: { status: 'pending' } });
    const init = fetches.requests[0]?.init;
    expect([fetches.requests[0]?.url, init?.body]).toEqual([`${CLOUD}/hosts/bind/poll`, '{"deviceCode":"x"}']);
    const headers = headersOf(init);
    expect(Object.keys(headers).sort(byCodeUnit)).toEqual(['content-type', 'x-sa-signature', 'x-sa-timestamp']);
    expect(headers['x-sa-timestamp']).toBe('1790000000');
    const signed = canonicalBytes({
      method: 'POST',
      path: '/hosts/bind/poll',
      rawQuery: '',
      body: '{"deviceCode":"x"}',
      timestamp: '1790000000',
    });
    expect(verify(null, signed, KEY, Buffer.from(headers['x-sa-signature'] ?? '', 'base64url'))).toBe(true);
  });

  it('checkin: the bearer and the signature of the vector’s first case, byte for byte', async () => {
    const { client: c, fetches } = client(() => json(200, { interval: 3600 }));
    expect(await c.checkin(CLOUD, signer(), 'tok.en', REPORT)).toEqual({ kind: 'ok', value: { interval: 3600 } });
    expect(fetches.requests[0]?.init?.body).toBe(
      '{"version":"1.4.0","build":"abc1234","uptime":3600,"platform":"darwin","state":"idle","usedInLast24h":true}',
    );
    expect(headersOf(fetches.requests[0]?.init)).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer tok.en',
      'x-sa-timestamp': '1790000000',
      'x-sa-signature': 'NN6r7GYbVV3W-Rd0uIeIkkKs9oDhNb9aUS9hBFh6R3e_xQDbJo_kEr0KdZgT-odMUp2QpsvJmX7VHiUfyGiSDg',
    });
  });

  it('checkin: a renewal carries the new token and its expiry', async () => {
    const { client: c } = client(() =>
      json(200, { interval: 14400, token: 'host.token.renewed', expiresAt: '2026-12-26T00:00:00Z' }),
    );
    expect(await c.checkin(CLOUD, signer(), 't', REPORT)).toEqual({
      kind: 'ok',
      value: { interval: 14400, renewal: { token: 'host.token.renewed', expiresAt: '2026-12-26T00:00:00Z' } },
    });
  });

  it('unbind: no body, the vector’s empty-body signature; 204 is the answer', async () => {
    const { client: c, fetches } = client(() => new Response(null, { status: 204 }));
    expect(await c.unbind(CLOUD, signer(), 'tok')).toEqual({ kind: 'ok', value: null });
    expect(fetches.requests[0]?.init?.body).toBeUndefined();
    expect(headersOf(fetches.requests[0]?.init)).toEqual({
      authorization: 'Bearer tok',
      'x-sa-timestamp': '1790000000',
      'x-sa-signature': 'EiaIu9ZF2-1cwxP7-QKJYQQ4vzKJvS80Vs_HLC0fYXSPvCjoCUdfb2vByRmlig82_fD4eWPCgqKK95mNr-EeDQ',
    });
  });
});

describe('each poll answer of the contract', () => {
  it.each([
    [{ status: 'slow_down', interval: 10 }],
    [{ status: 'expired', reason: 'code' }],
    [{ status: 'expired', reason: 'approval' }],
    [{ status: 'refused', reason: 'limit' }],
    [{ status: 'refused', reason: 'not_available' }],
    [{ status: 'bound', hostId: 'h', token: 'host.token.value', expiresAt: '2026-12-26T00:00:00.000Z', userName: 'u' }],
  ])('%j', async (answer) => {
    const { client: c } = client(() => json(200, answer));
    expect(await c.bindPoll(CLOUD, signer(), 'x')).toEqual({ kind: 'ok', value: answer });
  });

  it.each([
    [{ status: 'expired', reason: 'later' }],
    [{ status: 'slow_down' }],
    [{ status: 'bound', hostId: 'h', token: 'host.token.value', expiresAt: 'tomorrow', userName: 'u' }],
    // Each field a terminal shows or a header carries, outside its form (findings 2, 3 and (c)).
    [{ status: 'bound', hostId: 'h', token: 'short', expiresAt: '2026-12-26T00:00:00Z', userName: 'u' }],
    [{ status: 'bound', hostId: 'h', token: 'host.token\nvalue', expiresAt: '2026-12-26T00:00:00Z', userName: 'u' }],
    [
      {
        status: 'bound',
        hostId: 'h',
        token: 'host.token\u0000value',
        expiresAt: '2026-12-26T00:00:00Z',
        userName: 'u',
      },
    ],
    [
      {
        status: 'bound',
        hostId: 'h',
        token: 'host.token.value',
        expiresAt: '2026-12-26T00:00:00Z\u001b[2J',
        userName: 'u',
      },
    ],
    // Times Date.parse reads, one with an escape in a comment it skips: only the strict ISO form passes (finding (c)).
    [
      {
        status: 'bound',
        hostId: 'h',
        token: 'host.token.value',
        expiresAt: 'Dec 26 2026 (\u001b[2J)',
        userName: 'u',
      },
    ],
    [
      {
        status: 'bound',
        hostId: 'h',
        token: 'host.token.value',
        expiresAt: 'Sat, 26 Dec 2026 00:00:00 GMT',
        userName: 'u',
      },
    ],
    [
      {
        status: 'bound',
        hostId: 'h',
        token: 'host.token.value',
        expiresAt: '2026-12-26',
        userName: 'u',
      },
    ],
    [
      {
        status: 'bound',
        hostId: 'h',
        token: 'host.token.value',
        expiresAt: '2026-12-26T00:00:00Z',
        userName: 'u\u001b]0;x\u0007',
      },
    ],
    [
      {
        status: 'bound',
        hostId: 'h\u009b2J',
        token: 'host.token.value',
        expiresAt: '2026-12-26T00:00:00Z',
        userName: 'u',
      },
    ],
    [
      {
        status: 'bound',
        hostId: 'h',
        token: 'host.token.value',
        expiresAt: '2026-12-26T00:00:00Z',
        userName: 'u'.repeat(129),
      },
    ],
    [
      {
        status: 'bound',
        hostId: 'h'.repeat(65),
        token: 'host.token.value',
        expiresAt: '2026-12-26T00:00:00Z',
        userName: 'u',
      },
    ],
    [{ status: 'done' }],
    [{ status: 'toString' }],
  ])('names %j as outside the contract', async (answer) => {
    const { client: c } = client(() => json(200, answer));
    expect(await c.bindPoll(CLOUD, signer(), 'x')).toEqual({
      kind: 'unexpected',
      status: 200,
      detail: 'a body outside the contract',
    });
  });

  // The host is bound in the cloud by the time its answer is read: a name the account pool accepts is never refused
  // here, or the person approves a server that nothing on this machine remembers. Only a control character is refused.
  const named = (userName: unknown) => ({
    status: 'bound',
    hostId: 'h',
    token: 'host.token.value',
    expiresAt: '2026-12-26T00:00:00.000Z',
    userName,
  });

  it.each([
    ['an emoji with its variation selector', 'sam❤\uFE0F'],
    ['a name over 64 characters', 'u'.repeat(65)],
    ['128 characters', 'u'.repeat(128)],
    ['128 characters outside the BMP (256 UTF-16 units)', '\u{1f600}'.repeat(128)],
    ['a right-to-left override, shown by visible() where it is printed', 'sam\u202E'],
  ])('a user name of %s is accepted', async (_what, userName) => {
    const { client: c } = client(() => json(200, named(userName)));
    expect(await c.bindPoll(CLOUD, signer(), 'x')).toEqual({ kind: 'ok', value: named(userName) });
  });

  it.each([
    ['129 characters', 'u'.repeat(129)],
    ['129 characters outside the BMP', '\u{1f600}'.repeat(129)],
    ['an escape', 'sam\u001b[2J'],
    ['a NUL', 'sam\u0000'],
    ['a newline', 'sam\n'],
    ['DEL', 'sam\u007f'],
    ['a C1 control, CSI to some terminals', 'sam\u009b2J'],
    ['no characters', ''],
    ['no string', 7],
  ])('a user name of %s is outside the contract', async (_what, userName) => {
    const { client: c } = client(() => json(200, named(userName)));
    expect(await c.bindPoll(CLOUD, signer(), 'x')).toEqual({
      kind: 'unexpected',
      status: 200,
      detail: 'a body outside the contract',
    });
  });
});

describe('the failures, as data', () => {
  it.each([
    [json(401, { error: 'unbound' }), { kind: 'refused', status: 401, code: 'unbound' }],
    [json(401, { error: 'bad_signature' }), { kind: 'refused', status: 401, code: 'bad_signature' }],
    [json(400, { error: 'invalid' }), { kind: 'refused', status: 400, code: 'invalid' }],
    [
      json(409, { error: 'clock_skew', serverTime: '2026-09-21T14:18:21.000Z' }),
      { kind: 'clock_skew', serverTime: Date.parse('2026-09-21T14:18:21.000Z') },
    ],
    [json(409, { error: 'clock_skew' }), { kind: 'unexpected', status: 409, detail: 'clock_skew without serverTime' }],
    [json(429, { error: 'throttled' }), { kind: 'unavailable', status: 429 }],
    [new Response('bad gateway', { status: 502 }), { kind: 'unavailable', status: 502 }],
    [json(404, { message: 'Not Found' }), { kind: 'unexpected', status: 404, detail: 'no error code' }],
    // An error code outside `^[a-z_]{1,40}$` is never quoted (finding 3).
    [
      json(401, { error: 'unbound\u001b[2J' }),
      { kind: 'unexpected', status: 401, detail: 'an error code outside the contract' },
    ],
    [
      json(400, { error: 'x'.repeat(41) }),
      { kind: 'unexpected', status: 400, detail: 'an error code outside the contract' },
    ],
    [json(400, { error: 7 }), { kind: 'unexpected', status: 400, detail: 'an error code outside the contract' }],
    // A clock_skew time more than a day off is never learnt (finding (b)): its offset would overflow the timestamp.
    // R52 still says by how many minutes the clock is off, from the cloud's own time, not "outside its contract".
    [
      json(409, { error: 'clock_skew', serverTime: '9999-12-31T00:00:00.000Z' }),
      {
        kind: 'unexpected',
        status: 409,
        detail: `This machine's clock is ${String(FAR_MINUTES)} minutes off. Set the clock and it will connect`,
        clockMinutes: FAR_MINUTES,
      },
    ],
    [
      json(409, { error: 'clock_skew', serverTime: new Date(NOW + 86_400_001).toISOString() }),
      {
        kind: 'unexpected',
        status: 409,
        detail: "This machine's clock is 1440 minutes off. Set the clock and it will connect",
        clockMinutes: 1_440,
      },
    ],
    [
      json(409, { error: 'clock_skew', serverTime: new Date(NOW - 3 * 86_400_000).toISOString() }),
      {
        kind: 'unexpected',
        status: 409,
        detail: "This machine's clock is 4320 minutes off. Set the clock and it will connect",
        clockMinutes: 4_320,
      },
    ],
    [
      json(200, { interval: 3600, token: 'tok\nen.0123456789', expiresAt: '2026-12-26T00:00:00Z' }),
      { kind: 'unexpected', status: 200, detail: 'a body outside the contract' },
    ],
    [json(200, { interval: 60 }), { kind: 'unexpected', status: 200, detail: 'a body outside the contract' }],
    [
      new Response('x'.repeat(65_537), { status: 200 }),
      { kind: 'unexpected', status: 200, detail: 'an answer over 64 KiB' },
    ],
  ])('a check-in answered %#', async (response, expected) => {
    const { client: c } = client(() => response);
    expect(await c.checkin(CLOUD, signer(), 't', REPORT)).toEqual(expected);
  });

  it('a refused connection is no answer, with its cause', async () => {
    const { client: c } = client(() => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:9') });
    });
    expect(await c.checkin(CLOUD, signer(), 't', REPORT)).toEqual({
      kind: 'unreachable',
      detail: 'fetch failed: connect ECONNREFUSED 127.0.0.1:9',
    });
  });

  it('unbind answering 200 is outside the contract', async () => {
    const { client: c } = client(() => json(200, {}));
    expect(await c.unbind(CLOUD, signer(), 't')).toEqual({ kind: 'unexpected', status: 200, detail: 'not 204' });
  });

  it.each([
    [CLOUD, 'http://evil.example/bind'],
    [CLOUD, 'https://evil.example/account/hosts/bind'],
    // Prod's cloud answering with Beta's site, and the reverse: each cloud's page is at its own web origin only.
    [CLOUD, 'https://simplyautonomous.ai/account/hosts/bind'],
    [DEFAULT_CLOUD, 'https://test.simplyautonomous.ai/account/hosts/bind'],
    [CLOUD, 'https://test.simplyautonomous.ai.evil.example/account/hosts/bind'],
    [CLOUD, 'https://u@test.simplyautonomous.ai/account/hosts/bind'],
    [CLOUD, 'http://127.0.0.1:8123/account/hosts/bind'],
    [CLOUD, 'https://test.simplyautonomous.ai/account/hosts/bind\u001b[2J'],
  ])('from %s, the verification address %j is never accepted (it is opened in a browser)', async (cloud, page) => {
    const { client: c } = client(() => json(200, { ...STARTED, verificationUri: page }));
    expect(await c.bindStart(cloud, { publicKey: 'p', name: 'n', platform: 'p', version: 'v' })).toEqual({
      kind: 'unexpected',
      status: 200,
      detail: 'a body outside the contract',
    });
  });

  it.each([
    [CLOUD, 'https://test.simplyautonomous.ai/account/hosts/bind'],
    [DEFAULT_CLOUD, 'https://simplyautonomous.ai/account/hosts/bind'],
    ['https://cloud.example', 'https://cloud.example/account/hosts/bind'],
  ])('from %s, the verification address %s is its web origin’s, and accepted', async (cloud, page) => {
    const { client: c } = client(() => json(200, { ...STARTED, verificationUri: page }));
    const started = await c.bindStart(cloud, { publicKey: 'p', name: 'n', platform: 'p', version: 'v' });
    expect(started).toEqual({ kind: 'ok', value: { ...STARTED, verificationUri: page } });
  });

  it('a loopback page only from a loopback cloud, and only behind the tests’ switch', async () => {
    const loop = 'http://127.0.0.1:8123';
    const page = `${loop}/account/hosts/bind`;
    const { client: c } = client(() => json(200, { ...STARTED, verificationUri: page }));
    const request = { publicKey: 'p', name: 'n', platform: 'p', version: 'v' };
    expect((await c.bindStart(loop, request)).kind).toBe('unexpected');
    allowLoopbackCloud(true);
    try {
      expect(await c.bindStart(loop, request)).toEqual({ kind: 'ok', value: { ...STARTED, verificationUri: page } });
    } finally {
      allowLoopbackCloud(false);
    }
  });

  it.each(['tok\nen.0123456789', 'tok\u0000en.0123456789'])(
    'a token %j no header can carry is refused before sending, and never quoted',
    async (token) => {
      const { client: c, fetches, schedule } = client(() => json(200, { interval: 3600 }));
      const answer = await c.checkin(CLOUD, signer(), token, REPORT);
      expect(answer).toEqual({
        kind: 'unreachable',
        detail: 'a request header holds a character no header may: the token or key is not of the contract',
      });
      expect(JSON.stringify(answer)).not.toContain('en.0123456789');
      expect([fetches.requests, schedule.pending()]).toEqual([[], []]);
    },
  );
});

describe('the 64 KiB bound on an answer (finding 5, (a))', () => {
  const CHUNK = 16_384;

  /** A 200 whose body is `chunks` chunks of 16 KiB, counting how many were pulled; `length` as its content-length. */
  function streamed(chunks: number, length?: number) {
    const pulled = { count: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled.count >= chunks) {
          controller.close();
          return;
        }
        pulled.count += 1;
        controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
      },
    });
    const headers = length === undefined ? undefined : { 'content-length': String(length) };
    return { pulled, response: new Response(body, { status: 200, headers }) };
  }

  it('stops reading a body past 64 KiB, the rest never pulled', async () => {
    // 10 MiB offered: without the counter, all 640 chunks would be read.
    const { pulled, response } = streamed(640);
    const { client: c } = client(() => response);
    expect(await c.checkin(CLOUD, signer(), 't', REPORT)).toEqual({
      kind: 'unexpected',
      status: 200,
      detail: 'an answer over 64 KiB',
    });
    expect(pulled.count).toBeLessThanOrEqual(6);
  });

  it('refuses a body whose content-length is over 64 KiB before reading any of it', async () => {
    const { pulled, response } = streamed(640, 640 * CHUNK);
    const { client: c } = client(() => response);
    expect(await c.checkin(CLOUD, signer(), 't', REPORT)).toEqual({
      kind: 'unexpected',
      status: 200,
      detail: 'an answer over 64 KiB',
    });
    expect(pulled.count).toBeLessThanOrEqual(1);
  });

  it('reads a body of exactly 64 KiB', async () => {
    const { response } = streamed(4);
    const { client: c } = client(() => response);
    // 65,536 spaces: not JSON, so outside the contract, but read whole.
    expect(await c.checkin(CLOUD, signer(), 't', REPORT)).toEqual({
      kind: 'unexpected',
      status: 200,
      detail: 'a body outside the contract',
    });
  });
});

describe('the 30 s bound (R20)', () => {
  it('abandons a request that hangs when its bound fires, as no answer', async () => {
    const { client: c, schedule } = client((_url, init) => hangUntilAborted(init));
    const answer = c.checkin(CLOUD, signer(), 't', REPORT);
    expect(schedule.pending()).toEqual([CLOUD_REQUEST_MS]);
    schedule.fire();
    expect(await answer).toEqual({ kind: 'unreachable', detail: 'no answer within 30 s' });
  });

  it('abandons a check-in when the daemon’s stop aborts it', async () => {
    const { client: c, schedule } = client((_url, init) => hangUntilAborted(init));
    const stop = new AbortController();
    const answer = c.checkin(CLOUD, signer(), 't', REPORT, stop.signal);
    stop.abort(new Error('the daemon is stopping'));
    expect(await answer).toEqual({ kind: 'unreachable', detail: 'the daemon is stopping' });
    expect(schedule.pending()).toEqual([]);
  });
});

describe('the cloud address (R17)', () => {
  it('defaults to the Prod API', () => {
    expect(DEFAULT_CLOUD).toBe('https://api.simplyautonomous.ai');
  });

  it.each([
    ['https://api-beta.simplyautonomous.ai', { origin: 'https://api-beta.simplyautonomous.ai' }],
    ['https://api-beta.simplyautonomous.ai/', { origin: 'https://api-beta.simplyautonomous.ai' }],
    [
      'http://127.0.0.1:8123',
      { problem: '"http://127.0.0.1:8123" is not https: the cloud is reached over HTTPS only' },
    ],
    ['http://example.com', { problem: '"http://example.com" is not https: the cloud is reached over HTTPS only' }],
    [
      'http://localhost:8123',
      { problem: '"http://localhost:8123" is not https: the cloud is reached over HTTPS only' },
    ],
    ['https://a.example/x', { problem: '"https://a.example/x" has more than a scheme, host and port' }],
    ['https://u:p@a.example', { problem: '"https://u:p@a.example" has more than a scheme, host and port' }],
    ['api.example', { problem: '"api.example" is not an address' }],
  ])('%s', (text, expected) => {
    expect(cloudAddress(text)).toEqual(expected);
  });

  it('admits http://127.0.0.1 only while a test’s switch is on (R17, finding (e))', () => {
    allowLoopbackCloud(true);
    try {
      expect(cloudAddress('http://127.0.0.1:8123')).toEqual({ origin: 'http://127.0.0.1:8123' });
      expect('problem' in cloudAddress('http://localhost:8123')).toBe(true);
    } finally {
      allowLoopbackCloud(false);
    }
    expect('problem' in cloudAddress('http://127.0.0.1:8123')).toBe(true);
  });
});

// R17: the loopback switch is "never by a word, variable or file": no file outside tests/ may call it, or a build could
// switch it on. Source files only (the plan's prose names it); the definition's own file is the one exception.
describe('the loopback switch is named by no file outside tests/ (R17)', () => {
  const REPO = join(import.meta.dirname, '..', '..');
  const SWITCH = 'allowLoopbackCloud';
  const DEFINED_IN = 'src/daemon/cloud/client.ts';
  /** Folders not read: dependencies, build output, the tests themselves, and every dot-folder. */
  const NOT_READ = new Set(['node_modules', 'dist', 'build', 'tests']);
  /**
   * The files read: matches "client.ts", "make.mts", "sample.sh"; rejects "README.md".
   * https://regex101.com/?regex=%5C.(ts%7Cmts%7Ccts%7Cjs%7Cmjs%7Ccjs%7Csh)%24&testString=client.ts
   */
  const READ = /\.(ts|mts|cts|js|mjs|cjs|sh)$/;
  /** More files than any one folder holds: the walk reached the whole tree. */
  const AT_LEAST_READ = 300;

  interface Source {
    readonly path: string;
    readonly text: string;
  }

  /** Every source file under `dir`, relative to the repository, whole. */
  function walk(dir: string): Source[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry): Source[] => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return NOT_READ.has(entry.name) || entry.name.startsWith('.') ? [] : walk(path);
      return READ.test(entry.name) ? [{ path: relative(REPO, path), text: readFileSync(path, 'utf8') }] : [];
    });
  }

  /** The files that name the switch, but for `exempt`. */
  const naming = (files: readonly Source[], exempt: string): string[] =>
    files.filter((file) => file.path !== exempt && file.text.includes(SWITCH)).map((file) => file.path);

  it('only its definition does', () => {
    const files = walk(REPO);
    expect(files.length).toBeGreaterThan(AT_LEAST_READ);
    expect(files.find((file) => file.path === DEFINED_IN)?.text).toContain(`export function ${SWITCH}(`);
    expect(naming(files, DEFINED_IN)).toEqual([]);
  });

  it('a file that called it, or the definition without its exception, is named', () => {
    const files = walk(REPO);
    const planted = [...files, { path: 'src/daemon/compose.ts', text: `${SWITCH}(true);\n` }];
    expect(naming(planted, DEFINED_IN)).toEqual(['src/daemon/compose.ts']);
    expect(naming(files, '')).toEqual([DEFINED_IN]);
  });
});
