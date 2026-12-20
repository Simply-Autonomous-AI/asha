// The egress proxy's logic (docs/plans/archive/extension-modules.md R6 (b)–(e), A6), on loopback: an allowed CONNECT carried
// end to end to a local TLS server (with ranges that leave loopback open — R6 (e)), and every refusal with the
// production ranges; its bounds with an injected clock; its records; and its entry point, which reads nothing that
// could change its resolver or ranges.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createConnection, createServer, Socket, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { connect as tlsConnect, createServer as createTlsServer, type Server as TlsServer } from 'node:tls';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  EgressProxy,
  REFUSED_RANGES,
  realTimer,
  serverName,
  type ProxyRecord,
  type SetTimer,
} from '../../src/egress-proxy/proxy.js';
import { present } from '../../src/shared/assert-present.js';
import { PACK_REGISTRY_HOSTS } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';

const HOST = 'api.allowed.test';

/** Timers that fire only when the test says, and a clock it moves. */
class ManualTime {
  now = 1_000_000;
  readonly timers: { callback: () => void; ms: number; cancelled: boolean }[] = [];
  readonly setTimer: SetTimer = (callback, ms) => {
    const timer = { callback, ms, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  /** Advances the clock and fires every live timer of exactly `ms`. */
  fire(ms: number): number {
    this.now += ms;
    const due = this.timers.filter((t) => !t.cancelled && t.ms === ms);
    for (const t of due) {
      t.cancelled = true;
      t.callback();
    }
    return due.length;
  }
}

let cert: { key: Buffer; cert: Buffer };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'asha-proxy-cert-'));
  await promisify(execFile)('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    join(dir, 'key.pem'),
    '-out',
    join(dir, 'cert.pem'),
    '-days',
    '1',
    '-subj',
    `/CN=${HOST}`,
    '-addext',
    `subjectAltName=DNS:${HOST}`,
  ]);
  cert = { key: await readFile(join(dir, 'key.pem')), cert: await readFile(join(dir, 'cert.pem')) };
}, 30_000);

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  // Last opened, first closed: the proxy before the servers its connections reach.
  for (const close of closers.splice(0).reverse()) await close();
});

/** A proxy listening on 127.0.0.1 for module `mod`, its upstream dialled to `upstreamPort` on loopback. */
async function proxyFor(props: {
  hosts: readonly string[];
  resolve4: (host: string) => Promise<readonly string[]>;
  refused?: readonly string[];
  upstreamPort?: number;
  dial?: (address: string, port: number) => Socket;
  time?: ManualTime;
}) {
  const records: ProxyRecord[] = [];
  const dialled: string[] = [];
  const time = props.time ?? new ManualTime();
  const proxy = new EgressProxy({
    resolve4: props.resolve4,
    refused: props.refused ?? REFUSED_RANGES,
    dial:
      props.dial ??
      ((address, port) => {
        dialled.push(`${address}:${String(port)}`);
        return createConnection({ host: '127.0.0.1', port: props.upstreamPort ?? 1 });
      }),
    log: (r) => records.push(r),
    setTimer: time.setTimer,
    now: () => time.now,
  });
  await proxy.listen('127.0.0.1', 0, 'mod', props.hosts);
  closers.push(() => proxy.close('127.0.0.1'));
  return { proxy, records, dialled, port: proxy.port('127.0.0.1'), time };
}

/** Sends `head` to the proxy and resolves with the socket and the proxy's first answer line. */
async function ask(port: number, head: string | Buffer): Promise<{ socket: Socket; answer: string }> {
  const socket = createConnection({ host: '127.0.0.1', port });
  // The proxy resets a refused tunnel: an expected end, never an unhandled error.
  socket.on('error', () => undefined);
  await new Promise<void>((resolve) =>
    socket.once('connect', () => {
      resolve();
    }),
  );
  socket.write(head);
  const answer = await new Promise<string>((resolve) => {
    let got = '';
    const onData = (chunk: Buffer) => {
      got += chunk.toString('latin1');
      if (got.includes('\r\n\r\n')) {
        socket.off('data', onData);
        resolve(present(got.split('\r\n')[0], "the proxy's first answer line"));
      }
    };
    socket.on('data', onData);
    socket.once('close', () => {
      resolve(got.split('\r\n')[0] ?? '');
    });
  });
  return { socket, answer };
}

/** Waits until `check` holds, polling the event loop (bounded). */
async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A real ClientHello naming `name`, as tls.connect sends it, captured from a socket that answers nothing. */
async function clientHello(name: string): Promise<Buffer> {
  const server = createServer();
  const hello = new Promise<Buffer>((resolve) =>
    server.on('connection', (s) =>
      s.once('data', (d: Buffer) => {
        resolve(d);
      }),
    ),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const client = tlsConnect({ host: '127.0.0.1', port, servername: name, rejectUnauthorized: false });
  client.on('error', () => undefined);
  const bytes = await hello;
  client.destroy();
  server.close();
  return bytes;
}

/**
 * An upstream whose own shutdown, which a stream starts when its peer ends, waits until the test releases it: so the
 * window between the peer's end and this socket's `close` (a few turns of the event loop, in which a real socket's
 * order of events changes with the machine) lasts exactly as long as the test needs.
 */
class HeldShutdownSocket extends Socket {
  /** Lets the held shutdown go. */
  release: () => void = () => undefined;
  private readonly held = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  override _final(callback: (error?: Error | null) => void): void {
    void this.held.then(() => {
      super._final(callback);
    });
  }
}

describe('the allowed path, end to end (R6 (b), (c), (e); A6)', () => {
  it('carries an allowlisted CONNECT to a local TLS server, and logs the connection with its bytes and duration', async () => {
    const tls: TlsServer = createTlsServer(cert, (s) => s.end('pong'));
    await new Promise<void>((resolve) => tls.listen(0, '127.0.0.1', resolve));
    closers.push(
      () =>
        new Promise((resolve) =>
          tls.close(() => {
            resolve();
          }),
        ),
    );
    const upstreamPort = (tls.address() as { port: number }).port;
    // Ranges that leave loopback open, so the allowed path can reach a local server (R6 (e)).
    const { records, dialled, port } = await proxyFor({
      hosts: [HOST],
      resolve4: () => Promise.resolve(['127.0.0.1']),
      refused: REFUSED_RANGES.filter((r) => r !== '127.0.0.0/8'),
      upstreamPort,
    });
    const { socket, answer } = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\nHost: ${HOST}:443\r\n\r\n`);
    expect(answer).toBe('HTTP/1.1 200 Connection Established');
    const secure = tlsConnect({ socket, servername: HOST, rejectUnauthorized: false });
    const body = await new Promise<string>((resolve, reject) => {
      let got = '';
      secure.on('data', (d: Buffer) => (got += d.toString()));
      secure.once('end', () => {
        resolve(got);
      });
      secure.once('error', reject);
    });
    expect(body).toBe('pong');
    await until(() => records.some((r) => r.event === 'egress.connection'));
    expect(dialled).toEqual(['127.0.0.1:443']);
    const record = present(
      records.find((r) => r.event === 'egress.connection'),
      'the egress.connection record',
    );
    expect(record).toMatchObject({
      event: 'egress.connection',
      module: 'mod',
      host: HOST,
      address: '127.0.0.1',
      outcome: 'closed',
    });
    expect(record.bytesUp).toBeGreaterThan(0);
    expect(record.bytesDown).toBeGreaterThan(0);
    expect(Object.keys(record).sort(byCodeUnit)).toEqual([
      'address',
      'bytesDown',
      'bytesUp',
      'durationMs',
      'event',
      'host',
      'module',
      'outcome',
    ]);
  });

  it("ends 'closed', never 'reset', when the client's last bytes arrive after the upstream has ended and before its socket closes", async () => {
    // The upstream answers the ClientHello and ends its side, still reading, as a TLS server does around its
    // close_notify. The client then sends its own (here, 'tail'): on GitHub's runner (2026-11-28, run 46162674460) that
    // came between the proxy's upstream socket reading the end and closing, and the write to it failed EPIPE, so a normal
    // close was logged 'reset'. The window is held open here, and the tail sent inside it.
    const server = createServer({ allowHalfOpen: true }, (s) => {
      s.on('error', () => undefined);
      s.once('data', () => s.end('pong'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(
      () =>
        new Promise((resolve) =>
          server.close(() => {
            resolve();
          }),
        ),
    );
    const upstream = new HeldShutdownSocket();
    closers.push(() => {
      upstream.release();
      return Promise.resolve();
    });
    const ended = new Promise<void>((resolve) => upstream.once('end', resolve));
    const time = new ManualTime();
    const { records, port } = await proxyFor({
      hosts: [HOST],
      resolve4: () => Promise.resolve(['127.0.0.1']),
      refused: REFUSED_RANGES.filter((r) => r !== '127.0.0.0/8'),
      dial: () => upstream.connect({ host: '127.0.0.1', port: (server.address() as { port: number }).port }),
      time,
    });
    const { socket } = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\nHost: ${HOST}:443\r\n\r\n`);
    let received = '';
    socket.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')));
    const hello = await clientHello(HOST);
    socket.write(hello);
    await until(() => received.includes('pong'));
    // The upstream socket has read the server's end; its own shutdown, and so its close, waits for the release below.
    await ended;
    const armed = time.timers.length;
    socket.write('tail');
    // The proxy has taken the tail: each chunk it relays re-arms its idle timer first.
    await until(() => time.timers.length > armed);
    expect(records).toEqual([]);
    upstream.release();
    await until(() => records.length > 0);
    expect(records).toEqual([
      {
        event: 'egress.connection',
        module: 'mod',
        host: HOST,
        address: '127.0.0.1',
        durationMs: 0,
        // What reached the server and the client: the ClientHello and 'pong'; the tail reached no one.
        bytesUp: hello.length,
        bytesDown: 4,
        outcome: 'closed',
      },
    ]);
  });
});

describe('refusals with the production ranges (R6 (c); A6)', () => {
  const firsts = REFUSED_RANGES.map((r) => present(r.split('/')[0], 'the range address part'));
  for (const address of firsts) {
    it(`refuses ${address} before any connection`, async () => {
      const { records, dialled, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve([address]) });
      const { socket } = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
      socket.write(await clientHello(HOST));
      await until(() => records.length > 0);
      expect(records).toEqual([{ event: 'egress.refused', module: 'mod', host: HOST, rule: 'address_refused' }]);
      expect(dialled).toEqual([]);
      socket.destroy();
    });
  }

  it('refuses a name that resolves to a public and a private address (no choice of the public one)', async () => {
    const { records, dialled, port } = await proxyFor({
      hosts: [HOST],
      resolve4: () => Promise.resolve(['8.8.8.8', '192.168.5.2']),
    });
    const { socket } = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
    socket.write(await clientHello(HOST));
    await until(() => records.length > 0);
    expect(records[0]).toMatchObject({ rule: 'address_refused' });
    expect(dialled).toEqual([]);
    socket.destroy();
  });

  it('an IPv6-only answer is never dialled', async () => {
    const { records, dialled, port } = await proxyFor({
      hosts: [HOST],
      resolve4: () => Promise.resolve(['::1', '::ffff:10.0.0.1', '64:ff9b::a00:1']),
    });
    const { socket } = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
    socket.write(await clientHello(HOST));
    await until(() => records.length > 0);
    expect(records[0]).toMatchObject({
      event: 'egress.connection',
      outcome: 'resolve_failed',
      address: null,
      bytesUp: 0,
      bytesDown: 0,
    });
    expect(dialled).toEqual([]);
  });

  it('a name that does not resolve is logged resolve_failed', async () => {
    const { records, port } = await proxyFor({
      hosts: [HOST],
      resolve4: async () => Promise.reject(new Error('queryA ESERVFAIL')),
    });
    const { socket } = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
    socket.write(await clientHello(HOST));
    await until(() => records.length > 0);
    expect(records[0]).toMatchObject({ event: 'egress.connection', host: HOST, outcome: 'resolve_failed' });
  });

  it('refuses a host off the list, another port, plain HTTP and a request that is not HTTP, each with its rule', async () => {
    const { records, port, dialled } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve(['8.8.8.8']) });
    expect((await ask(port, 'CONNECT evil.test:443 HTTP/1.1\r\n\r\n')).answer).toBe('HTTP/1.1 403 Forbidden');
    expect((await ask(port, `CONNECT ${HOST}:80 HTTP/1.1\r\n\r\n`)).answer).toBe('HTTP/1.1 403 Forbidden');
    expect((await ask(port, `GET http://${HOST}/v1 HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`)).answer).toBe(
      'HTTP/1.1 403 Forbidden',
    );
    expect((await ask(port, 'hello\r\n\r\n')).answer).toBe('HTTP/1.1 400 Bad Request');
    expect(records).toEqual([
      { event: 'egress.refused', module: 'mod', host: 'evil.test', rule: 'not_allowed' },
      { event: 'egress.refused', module: 'mod', host: HOST, rule: 'port' },
      { event: 'egress.refused', module: 'mod', host: HOST, rule: 'not_connect' },
      { event: 'egress.refused', module: 'mod', host: '', rule: 'bad_request' },
    ]);
    expect(dialled).toEqual([]);
  });

  it('refuses a ClientHello that names another host (domain fronting) and one that names none', async () => {
    const { records, port, dialled } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve(['8.8.8.8']) });
    const first = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
    first.socket.write(await clientHello('evil.test'));
    await until(() => records.length === 1);
    const second = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
    second.socket.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x04, 0x01, 0x00, 0x00, 0x00]));
    await until(() => records.length === 2);
    expect(records).toEqual([
      { event: 'egress.refused', module: 'mod', host: HOST, rule: 'sni_mismatch' },
      { event: 'egress.refused', module: 'mod', host: HOST, rule: 'sni_missing' },
    ]);
    expect(dialled).toEqual([]);
  });

  it("applies each listener's module's list only: module A cannot reach module B's host", async () => {
    const time = new ManualTime();
    const records: ProxyRecord[] = [];
    const proxy = new EgressProxy({
      resolve4: () => Promise.resolve(['8.8.8.8']),
      refused: REFUSED_RANGES,
      dial: () => new Socket(),
      log: (r) => records.push(r),
      setTimer: time.setTimer,
      now: () => time.now,
    });
    await proxy.listen('127.0.0.1', 0, 'module_a', ['a.example.test']);
    await proxy.listen('::1', 0, 'module_b', ['b.example.test']);
    closers.push(
      () => proxy.close('127.0.0.1'),
      () => proxy.close('::1'),
    );
    const viaA = await ask(proxy.port('127.0.0.1'), 'CONNECT b.example.test:443 HTTP/1.1\r\n\r\n');
    expect(viaA.answer).toBe('HTTP/1.1 403 Forbidden');
    expect(records).toEqual([
      { event: 'egress.refused', module: 'module_a', host: 'b.example.test', rule: 'not_allowed' },
    ]);
  });
});

describe('an unexpected failure inside a connection (lint-format R11)', () => {
  it('is logged as egress.handle_failed and closes the client: never an unhandled rejection, never a hung client', async () => {
    const { records, port } = await proxyFor({
      hosts: [HOST],
      resolve4: () => Promise.resolve(['8.8.8.8']),
      dial: () => {
        throw new Error('dial exploded');
      },
    });
    const { socket, answer } = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
    expect(answer).toBe('HTTP/1.1 200 Connection Established');
    socket.write(await clientHello(HOST));
    await until(() => socket.closed);
    expect(records).toEqual([{ event: 'egress.handle_failed', module: 'mod', host: '', detail: 'dial exploded' }]);
  });
});

describe('bounds (R6 (c); A6)', () => {
  it('refuses a peer that never answers at 10 s, logging duration and outcome and no body', async () => {
    const time = new ManualTime();
    const never = new Socket();
    let dialled = false;
    const { records, port } = await proxyFor({
      hosts: [HOST],
      resolve4: () => Promise.resolve(['8.8.8.8']),
      dial: () => {
        dialled = true;
        return never;
      },
      time,
    });
    const { socket } = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
    socket.write(await clientHello(HOST));
    await until(() => dialled);
    // The head's and the hello's reads have their own 10 s bounds, cancelled once read: the live one is the connect's.
    expect(time.fire(10_000)).toBe(1);
    await until(() => records.length > 0);
    expect(records).toEqual([
      {
        event: 'egress.connection',
        module: 'mod',
        host: HOST,
        address: '8.8.8.8',
        durationMs: 10_000,
        bytesUp: 0,
        bytesDown: 0,
        outcome: 'connect_timeout',
      },
    ]);
  });

  it('cuts a connection after 60 s of inactivity, and not before: traffic restarts the bound', async () => {
    const time = new ManualTime();
    const held: Socket[] = [];
    const stall: Server = createServer((s) => {
      held.push(s);
      s.on('error', () => undefined);
      s.write('first');
    });
    await new Promise<void>((resolve) => stall.listen(0, '127.0.0.1', resolve));
    closers.push(() => {
      for (const s of held) s.destroy();
      return new Promise((resolve) =>
        stall.close(() => {
          resolve();
        }),
      );
    });
    const upstreamPort = (stall.address() as { port: number }).port;
    const { records, port } = await proxyFor({
      hosts: [HOST],
      resolve4: () => Promise.resolve(['8.8.8.8']),
      dial: () => createConnection({ host: '127.0.0.1', port: upstreamPort }),
      time,
    });
    const { socket } = await ask(port, `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
    const got: Buffer[] = [];
    socket.on('data', (d: Buffer) => got.push(d));
    const hello = await clientHello(HOST);
    socket.write(hello);
    await until(() => Buffer.concat(got).toString() === 'first');
    // Each byte re-armed the inactivity bound: exactly one is live.
    expect(time.timers.filter((t) => t.ms === 60_000 && !t.cancelled)).toHaveLength(1);
    expect(records).toEqual([]);
    expect(time.fire(60_000)).toBe(1);
    await until(() => records.length > 0);
    expect(records[0]).toMatchObject({
      event: 'egress.connection',
      outcome: 'idle_timeout',
      bytesUp: hello.length,
      bytesDown: 5,
    });
  });
});

describe('the ClientHello parser', () => {
  it('reads the server name of a real ClientHello, and none from bytes that are not one', async () => {
    expect(serverName(await clientHello('Bucket.S3.us-east-1.amazonaws.com'))).toBe(
      'bucket.s3.us-east-1.amazonaws.com',
    );
    expect(serverName(Buffer.from('GET / HTTP/1.1\r\n'))).toBeUndefined();
    expect(serverName(Buffer.from([0x16, 0x03, 0x01, 0xff, 0xff, 0x01]))).toBeUndefined();
  });

  it('reads a name with a byte past 0x7f as no name, never as its low seven bits (0xe1 "pi" is not "api"; B-20)', async () => {
    const hello = await clientHello('xpi.example.com');
    const at = hello.indexOf(Buffer.from('xpi.example.com'));
    hello[at] = 0xe1;
    expect(serverName(hello)).toBeUndefined();
    const plain = await clientHello('api.example.com');
    expect(serverName(plain)).toBe('api.example.com');
  });
});

describe('the entry point (R6 (e))', () => {
  it('reads no environment variable or argument, and passes the system resolver and the fixed ranges', async () => {
    const main = await readFile(join(import.meta.dirname, '../../src/egress-proxy/main.ts'), 'utf8');
    const code = main.replace(/^[ \t]*\/\/.*$/gm, '');
    expect(code).not.toMatch(/process\.env|process\.argv|getenv|parseArgs/);
    expect(code).toContain('refused: REFUSED_RANGES,');
    expect(code).toContain("import { resolve4 } from 'node:dns/promises';");
    expect(code).toContain('resolve4: (host) => resolve4(host),');
    const control = await readFile(join(import.meta.dirname, '../../src/egress-proxy/control.ts'), 'utf8');
    expect(control.replace(/^[ \t]*\/\/.*$/gm, '')).not.toMatch(/process\.|getenv|parseArgs/);
  });
});

const CONNECT = `CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`;
const refusal = (rule: string, host = HOST) => ({ event: 'egress.refused', module: 'mod', host, rule });

/** A connected client, its errors expected, and every byte the proxy has sent it. */
async function connected(port: number): Promise<{ socket: Socket; got: () => string }> {
  const socket = createConnection({ host: '127.0.0.1', port });
  socket.on('error', () => undefined);
  let got = '';
  socket.on('data', (chunk: Buffer) => (got += chunk.toString('latin1')));
  await new Promise<void>((resolve) =>
    socket.once('connect', () => {
      resolve();
    }),
  );
  return { socket, got: () => got };
}

/** A local server for `onConnection` that the test's end closes. */
async function upstreamServer(onConnection: (socket: Socket) => void): Promise<number> {
  const held: Socket[] = [];
  const server: Server = createServer((s) => {
    held.push(s);
    s.on('error', () => undefined);
    onConnection(s);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    for (const s of held) s.destroy();
    return new Promise((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  });
  return (server.address() as { port: number }).port;
}

describe('the refused ranges are checked as CIDR (R6 (c))', () => {
  it.each([
    '203.0.113.0/33',
    '203.0.113.0/-1',
    '203.0.113.0/x',
    '203.0.113.0',
    '203.0.113/8',
    'nonsense/8',
    '203.0.113.0/8.5',
  ])('refuses %s at construction, naming it', (cidr) => {
    const time = new ManualTime();
    expect(
      () =>
        new EgressProxy({
          resolve4: () => Promise.resolve([]),
          refused: [cidr],
          dial: () => new Socket(),
          log: () => undefined,
          setTimer: time.setTimer,
          now: () => time.now,
        }),
    ).toThrow(new Error(`not an IPv4 CIDR: ${cidr}`));
  });

  it('0.0.0.0/0 holds every address: a /0 mask is 0, never a shift by 32', async () => {
    const { records, dialled, port } = await proxyFor({
      hosts: [HOST],
      refused: ['0.0.0.0/0'],
      resolve4: () => Promise.resolve(['8.8.8.8']),
    });
    const { socket } = await ask(port, CONNECT);
    socket.write(await clientHello(HOST));
    await until(() => records.length > 0);
    expect(records).toEqual([refusal('address_refused')]);
    expect(dialled).toEqual([]);
  });
});

describe('realTimer, the image clock (R6 (c))', () => {
  it('fires its callback once at its bound, and not before', () => {
    vi.useFakeTimers();
    try {
      const fired: number[] = [];
      realTimer(() => fired.push(Date.now()), 10_000);
      const start = Date.now();
      vi.advanceTimersByTime(9_999);
      expect(fired).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(fired).toEqual([start + 10_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancelled, never fires', () => {
    vi.useFakeTimers();
    try {
      const fired: number[] = [];
      const cancel = realTimer(() => fired.push(1), 10_000);
      cancel();
      vi.advanceTimersByTime(20_000);
      expect(fired).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('listeners (R6 (b))', () => {
  const bare = (records: ProxyRecord[] = []) => {
    const time = new ManualTime();
    return new EgressProxy({
      resolve4: () => Promise.resolve(['8.8.8.8']),
      refused: REFUSED_RANGES,
      dial: () => new Socket(),
      log: (r) => records.push(r),
      setTimer: time.setTimer,
      now: () => time.now,
    });
  };

  it('a second listen on one address is refused, and the first keeps serving', async () => {
    const { proxy, port, records } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve(['8.8.8.8']) });
    await expect(proxy.listen('127.0.0.1', 0, 'other', ['x.test'])).rejects.toThrow(
      new Error('already listening on 127.0.0.1'),
    );
    expect(proxy.port('127.0.0.1')).toBe(port);
    expect((await ask(port, 'CONNECT x.test:443 HTTP/1.1\r\n\r\n')).answer).toBe('HTTP/1.1 403 Forbidden');
    expect(records).toEqual([refusal('not_allowed', 'x.test')]);
  });

  it.each([
    ['no address at all', ''],
    ['IPv4 any', '0.0.0.0'],
    ['IPv6 any', '::'],
    ['IPv6 any, spelt short another way', '::0'],
    ['IPv6 any, spelt whole', '0:0:0:0:0:0:0:0'],
    ['IPv4 any, mapped to IPv6', '::ffff:0.0.0.0'],
    ['a name, which a resolver turns into any address', 'localhost'],
  ])('%s is no address of one network: refused, with nothing bound or held', async (_, address) => {
    const proxy = bare();
    await expect(proxy.listen(address, 0, 'mod', [HOST])).rejects.toThrow(
      new Error(`"${address}" is not one network's address: a listener would not be tied to one module's network`),
    );
    expect(() => proxy.port(address)).toThrow(new Error(`not listening on ${address}`));
  });

  it('a port in use rejects with the error, holds no listener, and the address can listen again', async () => {
    const taken = await upstreamServer(() => undefined);
    const proxy = bare();
    const error = await proxy.listen('127.0.0.1', taken, 'mod', [HOST]).catch((e: unknown) => e);
    expect((error as NodeJS.ErrnoException).code).toBe('EADDRINUSE');
    expect(() => proxy.port('127.0.0.1')).toThrow(new Error('not listening on 127.0.0.1'));
    await proxy.listen('127.0.0.1', 0, 'mod', [HOST]);
    closers.push(() => proxy.close('127.0.0.1'));
    expect(proxy.port('127.0.0.1')).toBeGreaterThan(0);
  });

  it('closing an address nothing listens on does nothing', async () => {
    await expect(bare().close('127.0.0.1')).resolves.toBeUndefined();
  });

  it('asking the port of an address nothing listens on throws, naming it', () => {
    expect(() => bare().port('127.0.0.1')).toThrow(new Error('not listening on 127.0.0.1'));
  });

  it('closing a listener ends its connections and frees its address', async () => {
    const time = new ManualTime();
    const { proxy, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve(['8.8.8.8']), time });
    const { socket } = await connected(port);
    // The head's read has begun: the proxy holds this connection, not the listen backlog.
    await until(() => time.timers.length === 1);
    await proxy.close('127.0.0.1');
    await until(() => socket.closed);
    expect(() => proxy.port('127.0.0.1')).toThrow(new Error('not listening on 127.0.0.1'));
  });
});

describe("a request's head (R6 (b))", () => {
  it('refuses a head never finished at 10 s, as head_timeout', async () => {
    const time = new ManualTime();
    const { records, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve([]), time });
    const asked = ask(port, 'CONNECT ');
    await until(() => time.timers.length === 1);
    expect(time.fire(10_000)).toBe(1);
    expect((await asked).answer).toBe('HTTP/1.1 400 Bad Request');
    expect(records).toEqual([refusal('head_timeout', '')]);
  });

  it('refuses a head past 8 KiB with no end, as bad_request, cancelling its timer', async () => {
    const time = new ManualTime();
    const { records, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve([]), time });
    expect((await ask(port, 'X'.repeat(8 * 1024 + 1))).answer).toBe('HTTP/1.1 400 Bad Request');
    expect(records).toEqual([refusal('bad_request', '')]);
    expect(time.timers.map((t) => t.cancelled)).toEqual([true]);
  });

  it('logs nothing for a client gone before its head: closed, and reset', async () => {
    const time = new ManualTime();
    const { records, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve([]), time });
    const closed = await connected(port);
    closed.socket.destroy();
    await until(() => time.timers.length === 1 && time.timers[0]?.cancelled === true);
    const reset = await connected(port);
    await until(() => time.timers.length === 2);
    reset.socket.resetAndDestroy();
    await until(() => time.timers[1]?.cancelled === true);
    expect(records).toEqual([]);
  });

  it('refuses a CONNECT target that is no host and port, as bad_request, naming at most 255 bytes of it', async () => {
    const { records, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve([]) });
    const long = `a_${'b'.repeat(300)}:443`;
    expect((await ask(port, `CONNECT ${long} HTTP/1.1\r\n\r\n`)).answer).toBe('HTTP/1.1 400 Bad Request');
    expect(records).toEqual([refusal('bad_request', long.slice(0, 255))]);
  });

  it('refuses a plain request whose target names no host, with an empty host', async () => {
    const { records, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve([]) });
    expect((await ask(port, 'GET /v1 HTTP/1.1\r\n\r\n')).answer).toBe('HTTP/1.1 403 Forbidden');
    expect(records).toEqual([refusal('not_connect', '')]);
  });
});

describe('the ClientHello after a CONNECT (R6 (b))', () => {
  /** Refused at the address, which only a hello naming HOST reaches: proof the proxy read the whole of it. */
  const reachesAddress = () => proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve(['10.0.0.1']) });

  it('reads a hello sent whole with the CONNECT', async () => {
    const { records, port } = await reachesAddress();
    await ask(port, Buffer.concat([Buffer.from(CONNECT), await clientHello(HOST)]));
    await until(() => records.length > 0);
    expect(records).toEqual([refusal('address_refused')]);
  });

  it.each([
    ['3 bytes, short of its record header', 3],
    ['10 bytes, short of its record', 10],
  ])('reads a hello of which the CONNECT brought %s, and the rest later', async (_, early) => {
    const { records, port } = await reachesAddress();
    const hello = await clientHello(HOST);
    const { socket } = await ask(port, Buffer.concat([Buffer.from(CONNECT), hello.subarray(0, early)]));
    expect(records).toEqual([]);
    socket.write(hello.subarray(early));
    await until(() => records.length > 0);
    expect(records).toEqual([refusal('address_refused')]);
  });

  it('logs nothing and dials nothing for a client gone before its hello', async () => {
    const time = new ManualTime();
    const { records, dialled, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve([]), time });
    const { socket } = await ask(port, CONNECT);
    await until(() => time.timers.length === 2);
    socket.destroy();
    await until(() => time.timers[1]?.cancelled === true);
    expect(records).toEqual([]);
    expect(dialled).toEqual([]);
  });

  it('resets a client with no hello at 10 s, as sni_missing, with no second answer', async () => {
    const time = new ManualTime();
    const { records, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve([]), time });
    const { socket, got } = await connected(port);
    socket.write(CONNECT);
    await until(() => time.timers.length === 2);
    expect(time.fire(10_000)).toBe(1);
    await until(() => socket.closed);
    expect(records).toEqual([refusal('sni_missing')]);
    expect(got()).toBe('HTTP/1.1 200 Connection Established\r\n\r\n');
  });

  it('resets a hello past its 16 KiB record, as sni_missing', async () => {
    const { records, port } = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve([]) });
    const { socket, got } = await connected(port);
    socket.write(CONNECT);
    await until(() => got().includes('\r\n\r\n'));
    socket.write(Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0xff, 0xff]), Buffer.alloc(16 * 1024 + 1)]));
    await until(() => records.length > 0);
    expect(records).toEqual([refusal('sni_missing')]);
  });
});

describe('the end of a tunnel (R6 (c))', () => {
  const opened = async (upstreamPort: number) => {
    const fixture = await proxyFor({ hosts: [HOST], resolve4: () => Promise.resolve(['8.8.8.8']), upstreamPort });
    const { socket } = await ask(fixture.port, CONNECT);
    const hello = await clientHello(HOST);
    socket.write(hello);
    return { ...fixture, socket, hello };
  };
  const connection = (outcome: string, bytesUp: number) => ({
    event: 'egress.connection',
    module: 'mod',
    host: HOST,
    address: '8.8.8.8',
    durationMs: 0,
    bytesUp,
    bytesDown: 0,
    outcome,
  });

  it('an upstream that refuses the connection is connect_failed, with nothing sent', async () => {
    const refusing = await upstreamServer(() => undefined);
    await closers.pop()?.();
    const { records, socket } = await opened(refusing);
    await until(() => records.length > 0);
    await until(() => socket.closed);
    expect(records).toEqual([connection('connect_failed', 0)]);
  });

  it('an upstream reset after the connection is reset, with what was sent counted', async () => {
    const upstream = await upstreamServer((s) => {
      s.once('data', () => {
        s.resetAndDestroy();
      });
    });
    const { records, socket, hello } = await opened(upstream);
    await until(() => records.length > 0);
    await until(() => socket.closed);
    expect(records).toEqual([connection('reset', hello.length)]);
  });

  it('a client reset during the tunnel is reset, and ends the upstream too', async () => {
    const received: Socket[] = [];
    let upstreamClosed = false;
    const upstream = await upstreamServer((s) => {
      s.once('close', () => (upstreamClosed = true));
      s.once('data', () => received.push(s));
    });
    const { records, socket, hello } = await opened(upstream);
    await until(() => received.length === 1);
    socket.resetAndDestroy();
    await until(() => records.length > 0);
    expect(records).toEqual([connection('reset', hello.length)]);
    await until(() => upstreamClosed);
  });

  it('an unexpected rejection that is no Error is logged as its text', async () => {
    const { records, port } = await proxyFor({
      hosts: [HOST],
      resolve4: () => Promise.resolve(['8.8.8.8']),
      dial: () => {
        throw 'dial exploded' as unknown as Error;
      },
    });
    const { socket } = await ask(port, CONNECT);
    socket.write(await clientHello(HOST));
    await until(() => socket.closed);
    expect(records).toEqual([{ event: 'egress.handle_failed', module: 'mod', host: '', detail: 'dial exploded' }]);
  });
});

/** A TLS record holding a ClientHello whose extensions are these `[type, body]`, every other field empty. */
function helloWith(extensions: readonly (readonly [number, Buffer])[]): Buffer {
  const encoded = Buffer.concat(
    extensions.map(([type, body]) => {
      const head = Buffer.alloc(4);
      head.writeUInt16BE(type, 0);
      head.writeUInt16BE(body.length, 2);
      return Buffer.concat([head, body]);
    }),
  );
  const extensionsLength = Buffer.alloc(2);
  extensionsLength.writeUInt16BE(encoded.length);
  const body = Buffer.concat([
    Buffer.alloc(2 + 32), // client version, random
    Buffer.from([0]), // session id
    Buffer.from([0, 0]), // cipher suites
    Buffer.from([0]), // compression methods
    extensionsLength,
    encoded,
  ]);
  const handshake = Buffer.concat([Buffer.from([0x01, 0, 0, 0]), body]);
  const record = Buffer.from([0x16, 0x03, 0x01, 0, 0]);
  record.writeUInt16BE(handshake.length, 3);
  return Buffer.concat([record, handshake]);
}

/** A server_name extension's body: the list's length, then each `[name type, name]`. */
function nameList(names: readonly (readonly [number, string])[]): Buffer {
  const entries = Buffer.concat(
    names.map(([type, name]) => {
      const head = Buffer.from([type, 0, 0]);
      head.writeUInt16BE(name.length, 1);
      return Buffer.concat([head, Buffer.from(name, 'latin1')]);
    }),
  );
  const length = Buffer.alloc(2);
  length.writeUInt16BE(entries.length);
  return Buffer.concat([length, entries]);
}

describe('the ClientHello parser, on crafted records', () => {
  it('finds server_name past another extension', () => {
    expect(
      serverName(
        helloWith([
          [0x000a, Buffer.from([1, 2, 3])],
          [0x0000, nameList([[0, 'api.example.com']])],
        ]),
      ),
    ).toBe('api.example.com');
  });

  it('skips a name of another type for the host name after it', () => {
    expect(
      serverName(
        helloWith([
          [
            0x0000,
            nameList([
              [1, 'other.example.com'],
              [0, 'api.example.com'],
            ]),
          ],
        ]),
      ),
    ).toBe('api.example.com');
  });

  it('reads no name from a list holding only another type, an empty list, or no server_name at all', () => {
    expect(serverName(helloWith([[0x0000, nameList([[1, 'other.example.com']])]]))).toBeUndefined();
    expect(serverName(helloWith([[0x0000, nameList([])]]))).toBeUndefined();
    expect(serverName(helloWith([[0x000a, Buffer.from([1, 2, 3])]]))).toBeUndefined();
    expect(serverName(helloWith([]))).toBeUndefined();
  });

  it('reads no name from a handshake that is no ClientHello', () => {
    const serverHello = helloWith([[0x0000, nameList([[0, 'api.example.com']])]]);
    expect(serverName(serverHello)).toBe('api.example.com');
    serverHello[5] = 0x02;
    expect(serverName(serverHello)).toBeUndefined();
  });
});

// docs/plans/archive/coding-team.md R37, A34's unit part: a coding team run's fetch network is one more listener of the one
// proxy, made by ModuleHost.openFetch with the pack's `hosts` (R35's three registries) under the module name
// `install-<run>`. Port 443 of a listed host is allowed and nothing else; each refusal is logged `egress.refused`; a
// second network's listener keeps its own list.
describe('the fetch network (coding-team R37, A34)', () => {
  const FETCH = 'install-0123456789abcdef';
  const OTHER = 'mod';
  /** A proxy listening on two networks' addresses: the fetch network on 127.0.0.1, a module's on ::1. */
  async function twoNetworks() {
    const records: ProxyRecord[] = [];
    const dialled: string[] = [];
    const time = new ManualTime();
    const proxy = new EgressProxy({
      // A public address: the tunnel is dialled, by the injected dial alone, never on the network.
      resolve4: () => Promise.resolve(['8.8.8.8']),
      refused: REFUSED_RANGES,
      dial: (address, port) => {
        dialled.push(`${address}:${String(port)}`);
        return createConnection({ host: '127.0.0.1', port: 1 });
      },
      log: (r) => records.push(r),
      setTimer: time.setTimer,
      now: () => time.now,
    });
    await proxy.listen('127.0.0.1', 0, FETCH, PACK_REGISTRY_HOSTS);
    closers.push(() => proxy.close('127.0.0.1'));
    await proxy.listen('::1', 0, OTHER, [HOST]);
    closers.push(() => proxy.close('::1'));
    return { records, dialled, fetch: proxy.port('127.0.0.1'), other: proxy.port('::1') };
  }

  /** CONNECTs to `host:port` on the listener at `address:listener`; when answered 200, sends a ClientHello for it. */
  async function connectThrough(address: string, listener: number, host: string, port: number): Promise<string> {
    const socket = createConnection({ host: address, port: listener });
    socket.on('error', () => undefined);
    await new Promise<void>((resolve) =>
      socket.once('connect', () => {
        resolve();
      }),
    );
    socket.write(`CONNECT ${host}:${String(port)} HTTP/1.1\r\nHost: ${host}:${String(port)}\r\n\r\n`);
    const answer = await new Promise<string>((resolve) => {
      let got = '';
      socket.on('data', (chunk: Buffer) => {
        got += chunk.toString('latin1');
        if (got.includes('\r\n\r\n')) resolve(got.split('\r\n')[0] ?? '');
      });
      socket.once('close', () => {
        resolve(got.split('\r\n')[0] ?? '');
      });
    });
    if (answer === 'HTTP/1.1 200 Connection Established') socket.write(await clientHello(host));
    closers.push(() => {
      socket.destroy();
      return Promise.resolve();
    });
    return answer;
  }

  it('allows port 443 of each of the three registries, dialling each, and refuses nothing', async () => {
    const { records, dialled, fetch } = await twoNetworks();
    for (const host of PACK_REGISTRY_HOSTS)
      expect(await connectThrough('127.0.0.1', fetch, host, 443)).toBe('HTTP/1.1 200 Connection Established');
    await until(() => dialled.length === 3);
    expect(dialled).toEqual(['8.8.8.8:443', '8.8.8.8:443', '8.8.8.8:443']);
    expect(records.filter((r) => r.event === 'egress.refused')).toEqual([]);
  });

  it('refuses a listed registry on port 80, logged egress.refused (port)', async () => {
    const { records, dialled, fetch } = await twoNetworks();
    expect(await connectThrough('127.0.0.1', fetch, 'registry.npmjs.org', 80)).toBe('HTTP/1.1 403 Forbidden');
    expect(records).toEqual([{ event: 'egress.refused', module: FETCH, host: 'registry.npmjs.org', rule: 'port' }]);
    expect(dialled).toEqual([]);
  });

  it('refuses a host not listed, logged egress.refused (not_allowed)', async () => {
    const { records, dialled, fetch } = await twoNetworks();
    expect(await connectThrough('127.0.0.1', fetch, 'evil.example.com', 443)).toBe('HTTP/1.1 403 Forbidden');
    // The other network's host is not the fetch network's either.
    expect(await connectThrough('127.0.0.1', fetch, HOST, 443)).toBe('HTTP/1.1 403 Forbidden');
    expect(records).toEqual([
      { event: 'egress.refused', module: FETCH, host: 'evil.example.com', rule: 'not_allowed' },
      { event: 'egress.refused', module: FETCH, host: HOST, rule: 'not_allowed' },
    ]);
    expect(dialled).toEqual([]);
  });

  it("keeps a second network's list its own: its host allowed there, a registry refused there", async () => {
    const { records, dialled, other } = await twoNetworks();
    expect(await connectThrough('::1', other, 'pypi.org', 443)).toBe('HTTP/1.1 403 Forbidden');
    expect(await connectThrough('::1', other, HOST, 443)).toBe('HTTP/1.1 200 Connection Established');
    await until(() => dialled.length === 1);
    expect(dialled).toEqual(['8.8.8.8:443']);
    expect(records.filter((r) => r.event === 'egress.refused')).toEqual([
      { event: 'egress.refused', module: OTHER, host: 'pypi.org', rule: 'not_allowed' },
    ]);
  });
});
