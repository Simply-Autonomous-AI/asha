// The uploader's standard proxy support (the web plan cloud-connect-artifacts, A12; docs/cli/index.md,
// `--cloud artifacts`, "Through a proxy"): `HTTPS_PROXY`/`https_proxy` and `NO_PROXY`/`no_proxy` as curl reads them, an `http://` proxy
// only, and the presigned PUT carried through the proxy's CONNECT tunnel to the bucket's own name, so S3 still sees
// TLS for its own host. The tunnel runs for real over loopback; only the TLS step is replaced, so a plain server can
// stand in for the bucket.

import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { HttpsObjectPut } from '../../src/daemon/cloud/artifacts-cloud.js';
import { proxyFor, uploadAgents, ProxyTunnelAgent } from '../../src/daemon/cloud/upload-proxy.js';

const BUCKET = 'https://sa-beta-data-123456789012.s3.us-west-2.amazonaws.com/connect/x/artifacts/a1?X-Amz-Signature=s';
const HTTP_OK = 200;
const PROXY_AUTH_REQUIRED = 407;
const CONNECT_BOUND_MS = 5_000;
const SHORT_BOUND_MS = 200;
/**
 * The error for a proxy variable, naming the variable and the scheme it must have.
 * Matches "HTTPS_PROXY must be an http:// address"; rejects "https_proxy is not set".
 * https://regex101.com/?flavor=javascript&regex=HTTPS_PROXY.*http%3A%5C%2F%5C%2F&testString=HTTPS_PROXY%20must%20be%20an%20http%3A%2F%2F%20address%0Ahttps_proxy%20is%20not%20set
 */
const NAMES_UPPER_AND_SCHEME = /HTTPS_PROXY.*http:\/\//;
/**
 * The error names the upper-case variable.
 * Matches "HTTPS_PROXY ..."; rejects "https_proxy ...".
 * https://regex101.com/?flavor=javascript&regex=HTTPS_PROXY&testString=HTTPS_PROXY%20...%0Ahttps_proxy%20...
 */
const NAMES_UPPER = /HTTPS_PROXY/;
/**
 * The error names the lower-case variable.
 * Matches "https_proxy ..."; rejects "HTTPS_PROXY ...".
 * https://regex101.com/?flavor=javascript&regex=https_proxy&testString=https_proxy%20...%0AHTTPS_PROXY%20...
 */
const NAMES_LOWER = /https_proxy/;

describe('which proxy an address goes through (curl’s variables)', () => {
  it('takes https_proxy before HTTPS_PROXY, and none without either', () => {
    expect(proxyFor(new URL(BUCKET), {})).toBeNull();
    expect(proxyFor(new URL(BUCKET), { HTTPS_PROXY: 'http://127.0.0.1:3128' })?.href).toBe('http://127.0.0.1:3128/');
    expect(
      proxyFor(new URL(BUCKET), { HTTPS_PROXY: 'http://127.0.0.1:3128', https_proxy: 'http://127.0.0.2:8080' })?.href,
    ).toBe('http://127.0.0.2:8080/');
    expect(proxyFor(new URL(BUCKET), { HTTPS_PROXY: '' })).toBeNull();
  });

  it.each([
    ['*', true],
    ['sa-beta-data-123456789012.s3.us-west-2.amazonaws.com', true],
    ['amazonaws.com', true],
    ['.amazonaws.com', true],
    ['example.com, .amazonaws.com', true],
    ['s3.us-west-2.amazonaws.com:443', true],
    ['s3.us-west-2.amazonaws.com:8443', false],
    ['zonaws.com', false],
    ['example.com', false],
  ])('NO_PROXY %j bypasses the bucket: %s', (noProxy, bypassed) => {
    const env = { HTTPS_PROXY: 'http://127.0.0.1:3128', NO_PROXY: noProxy };
    expect(proxyFor(new URL(BUCKET), env) === null).toBe(bypassed);
    expect(proxyFor(new URL(BUCKET), { https_proxy: 'http://127.0.0.1:3128', no_proxy: noProxy }) === null).toBe(
      bypassed,
    );
  });

  it('refuses a proxy that is not http://, or not an address, naming the variable and never its credentials', () => {
    expect(() => proxyFor(new URL(BUCKET), { HTTPS_PROXY: 'https://127.0.0.1:3128' })).toThrow(NAMES_UPPER_AND_SCHEME);
    expect(() => proxyFor(new URL(BUCKET), { HTTPS_PROXY: 'socks5://127.0.0.1:1080' })).toThrow(NAMES_UPPER);
    expect(() => proxyFor(new URL(BUCKET), { https_proxy: 'not a url' })).toThrow(NAMES_LOWER);
    let message = '';
    try {
      proxyFor(new URL(BUCKET), { HTTPS_PROXY: 'ftp://user:secret@127.0.0.1:21' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('secret');
  });

  it('gives the uploader no agent without a proxy, and one tunnel agent per proxy with one', () => {
    expect(uploadAgents({})(new URL(BUCKET))).toBeUndefined();
    const agents = uploadAgents({ HTTPS_PROXY: 'http://127.0.0.1:3128' });
    const agent = agents(new URL(BUCKET));
    expect(agent).toBeInstanceOf(ProxyTunnelAgent);
    expect(agents(new URL(BUCKET))).toBe(agent);
  });
});

/** A CONNECT proxy on loopback that records each CONNECT and joins it to `upstream`, or answers `status` instead. */
async function proxyServer(
  upstream: number,
  status = HTTP_OK,
  silent = false,
): Promise<{ server: Server; port: number; connects: { target: string; auth: string | undefined }[] }> {
  const connects: { target: string; auth: string | undefined }[] = [];
  const server = createServer();
  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    openSockets.push(client);
    connects.push({ target: req.url ?? '', auth: req.headers['proxy-authorization'] });
    if (silent) return;
    if (status !== HTTP_OK) {
      client.end(`HTTP/1.1 ${String(status)} Refused\r\n\r\n`);
      return;
    }
    const net = connect(upstream, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head.length > 0) net.write(head);
      net.pipe(client);
      client.pipe(net);
    });
    client.on('error', () => net.destroy());
    net.on('error', () => client.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port, connects };
}

/** A plain HTTP server standing in for the bucket: it records each request's method, path, host and body. */
async function bucketServer(): Promise<{
  server: Server;
  port: number;
  seen: { method: string; path: string; host: string; body: string }[];
}> {
  const seen: { method: string; path: string; host: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        path: req.url ?? '',
        host: req.headers.host ?? '',
        body: Buffer.concat(chunks).toString(),
      });
      res.writeHead(HTTP_OK).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port, seen };
}

const servers: Server[] = [];
/** Every tunnel's client socket, ended after each test so a server's close does not wait on one held open. */
const openSockets: Socket[] = [];
afterEach(async () => {
  openSockets.splice(0).forEach((socket) => socket.destroy());
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

/** The TLS step replaced: the tunnel's socket itself, with the name it would have been given recorded. */
function plainTls(names: string[]) {
  return (options: { socket: Socket; servername?: string }): Socket => {
    names.push(options.servername ?? '');
    return options.socket;
  };
}

async function* bytes(text: string): AsyncIterable<Uint8Array> {
  await Promise.resolve();
  yield Buffer.from(text);
}

describe('the presigned PUT through the proxy’s tunnel', () => {
  it('opens one CONNECT to the bucket’s own name and port, with TLS for that name, and sends the PUT through it', async () => {
    const bucket = await bucketServer();
    const proxy = await proxyServer(bucket.port);
    servers.push(bucket.server, proxy.server);
    const names: string[] = [];
    const agent = new ProxyTunnelAgent(new URL(`http://127.0.0.1:${String(proxy.port)}`), {
      tlsConnect: plainTls(names),
      connectTimeoutMs: CONNECT_BOUND_MS,
    });
    const put = new HttpsObjectPut({ agentFor: () => agent });
    const outcome = await put.put(
      { url: BUCKET, headers: { 'content-length': '5' } },
      () => bytes('hello'),
      () => undefined,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ kind: 'ok' });
    expect(proxy.connects).toEqual([
      { target: 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com:443', auth: undefined },
    ]);
    expect(names).toEqual(['sa-beta-data-123456789012.s3.us-west-2.amazonaws.com']);
    expect(bucket.seen).toEqual([
      {
        method: 'PUT',
        path: '/connect/x/artifacts/a1?X-Amz-Signature=s',
        host: 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com',
        body: 'hello',
      },
    ]);
    agent.destroy();
  });

  it('sends the proxy’s credentials as Proxy-Authorization, decoded from the address', async () => {
    const bucket = await bucketServer();
    const proxy = await proxyServer(bucket.port);
    servers.push(bucket.server, proxy.server);
    const agent = new ProxyTunnelAgent(new URL(`http://us%40er:p%3Ass@127.0.0.1:${String(proxy.port)}`), {
      tlsConnect: plainTls([]),
      connectTimeoutMs: CONNECT_BOUND_MS,
    });
    const put = new HttpsObjectPut({ agentFor: () => agent });
    await put.put(
      { url: BUCKET, headers: {} },
      () => bytes('x'),
      () => undefined,
      new AbortController().signal,
    );
    expect(proxy.connects[0]?.auth).toBe(`Basic ${Buffer.from('us@er:p:ss').toString('base64')}`);
    agent.destroy();
  });

  it('fails the PUT, naming the proxy’s status, when the proxy refuses the CONNECT', async () => {
    const bucket = await bucketServer();
    const proxy = await proxyServer(bucket.port, PROXY_AUTH_REQUIRED);
    servers.push(bucket.server, proxy.server);
    const agent = new ProxyTunnelAgent(new URL(`http://127.0.0.1:${String(proxy.port)}`), {
      tlsConnect: plainTls([]),
      connectTimeoutMs: CONNECT_BOUND_MS,
    });
    const outcome = await new HttpsObjectPut({ agentFor: () => agent }).put(
      { url: BUCKET, headers: {} },
      () => bytes('x'),
      () => undefined,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ kind: 'failed', detail: 'the proxy answered the CONNECT with 407' });
    expect(bucket.seen).toEqual([]);
    agent.destroy();
  });

  // A12, 2026-11-30: a download cut short mid-copy (its bound passed) ends the body before its signed length. The PUT
  // fails, so no try is ever `done`, and the bucket never sees a whole request: S3 itself stores nothing for a body
  // shorter than its signed Content-Length or whose bytes miss the signed x-amz-checksum-sha256 (infra presign-sdk.ts).
  it('fails, never ok nor lost, when its body ends early, and the bucket receives no whole request', async () => {
    const bucket = await bucketServer();
    const proxy = await proxyServer(bucket.port);
    servers.push(bucket.server, proxy.server);
    const agent = new ProxyTunnelAgent(new URL(`http://127.0.0.1:${String(proxy.port)}`), {
      tlsConnect: plainTls([]),
      connectTimeoutMs: CONNECT_BOUND_MS,
    });
    async function* cut(): AsyncIterable<Uint8Array> {
      await Promise.resolve();
      yield Buffer.from('hel');
      throw new Error('the download was refused: docker cp did not finish within its bound');
    }
    const outcome = await new HttpsObjectPut({ agentFor: () => agent }).put(
      { url: BUCKET, headers: { 'content-length': '5' } },
      cut,
      () => undefined,
      new AbortController().signal,
    );
    expect(outcome).toEqual({
      kind: 'failed',
      detail: 'the download was refused: docker cp did not finish within its bound',
    });
    expect(bucket.seen).toEqual([]);
    agent.destroy();
    // The bucket's end of the cut request stays open, waiting for the rest; closed here so afterEach's close ends.
    bucket.server.closeAllConnections();
  });

  it('is lost, not failed, when the bucket drops the connection after the whole body went through the tunnel', async () => {
    const dropper = createServer((req) => {
      req.resume();
      req.on('end', () => req.socket.destroy());
    });
    dropper.listen(0, '127.0.0.1');
    await once(dropper, 'listening');
    const proxy = await proxyServer((dropper.address() as AddressInfo).port);
    servers.push(dropper, proxy.server);
    const agent = new ProxyTunnelAgent(new URL(`http://127.0.0.1:${String(proxy.port)}`), {
      tlsConnect: plainTls([]),
      connectTimeoutMs: CONNECT_BOUND_MS,
    });
    const outcome = await new HttpsObjectPut({ agentFor: () => agent }).put(
      { url: BUCKET, headers: { 'content-length': '1' } },
      () => bytes('x'),
      () => undefined,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ kind: 'lost' });
    agent.destroy();
  });

  it('refuses a connection asked for with no callback, the one form a tunnel opened later cannot answer (node-24-upgrade)', () => {
    const agent = new ProxyTunnelAgent(new URL('http://127.0.0.1:9'));
    expect(() => agent.createConnection({ host: 'bucket.example', port: 443 })).toThrow(
      'ProxyTunnelAgent makes a connection only for a callback',
    );
  });

  it('fails the PUT when the proxy does not answer the CONNECT within its bound', async () => {
    const bucket = await bucketServer();
    const proxy = await proxyServer(bucket.port, HTTP_OK, true);
    servers.push(bucket.server, proxy.server);
    const agent = new ProxyTunnelAgent(new URL(`http://127.0.0.1:${String(proxy.port)}`), {
      tlsConnect: plainTls([]),
      connectTimeoutMs: SHORT_BOUND_MS,
    });
    const outcome = await new HttpsObjectPut({ agentFor: () => agent }).put(
      { url: BUCKET, headers: {} },
      () => bytes('x'),
      () => undefined,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ kind: 'failed', detail: 'the proxy did not answer the CONNECT within 200 ms' });
    agent.destroy();
  });
});
