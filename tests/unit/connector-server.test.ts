// The connector's local endpoint (the web plan cloud-connect-inference.md, R42–R46, R48, R50; A21): the real `node:http`
// server on an ephemeral port of 127.0.0.1, its checks before anything is read, and the frames of a fake link written
// through to the tool as they arrive.

import { createHash } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import {
  MAX_BODY_BYTES,
  startConnectorServer,
  type ConnectorServer,
  type InferenceLink,
  type LinkSink,
} from '../../src/connector/server.js';

const KEY = `asha-${'A'.repeat(43)}`;
const KEY_HASH = createHash('sha256').update(KEY).digest();

interface Call {
  readonly op: 'chat' | 'models';
  readonly body: Buffer;
  readonly sink: LinkSink;
  readonly signal: AbortSignal;
}

/** A link that records each call and lets the test play the server's frames. */
class FakeLink implements InferenceLink {
  readonly calls: Call[] = [];
  request(op: 'chat' | 'models', body: Buffer, sink: LinkSink, signal: AbortSignal): void {
    this.calls.push({ op, body, sink, signal });
  }
}

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

let server: ConnectorServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function start(link: InferenceLink): Promise<number> {
  server = await startConnectorServer({ keyHash: KEY_HASH, port: 0, link });
  return server.port;
}

function send(
  port: number,
  options: {
    readonly method?: string;
    readonly path?: string;
    readonly headers?: Record<string, string>;
    readonly body?: Buffer | string;
    readonly onResponseStart?: (chunks: string[]) => void;
  } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'POST',
        path: options.path ?? '/v1/chat/completions',
        headers: {
          host: `127.0.0.1:${String(port)}`,
          authorization: `Bearer ${KEY}`,
          'content-type': 'application/json',
          ...options.headers,
        },
      },
      (res) => {
        const chunks: string[] = [];
        options.onResponseStart?.(chunks);
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: chunks.join('') });
        });
      },
    );
    req.on('error', reject);
    req.end(options.body ?? '{"model":"m","messages":[]}');
  });
}

async function until(test: () => boolean): Promise<void> {
  for (let n = 0; n < 200 && !test(); n += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(test()).toBe(true);
}

describe('the checks before anything is read (R42, R43)', () => {
  it('listens on 127.0.0.1 only', async () => {
    await start(new FakeLink());
    expect(server?.address).toBe('127.0.0.1');
  });

  it('answers no key, a wrong key and a key one character short with one fixed 401 body', async () => {
    const link = new FakeLink();
    const port = await start(link);
    const answers = await Promise.all([
      send(port, { headers: { authorization: '' } }),
      send(port, { headers: { authorization: `Bearer asha-${'B'.repeat(43)}` } }),
      send(port, { headers: { authorization: `Bearer ${KEY.slice(0, -1)}` } }),
      send(port, { headers: { authorization: KEY } }),
    ]);
    expect(answers.map((each) => each.status)).toEqual([401, 401, 401, 401]);
    expect(new Set(answers.map((each) => each.body)).size).toBe(1);
    expect(JSON.parse(answers[0].body)).toEqual({
      error: {
        message: 'a valid local key is required: asha --connector key makes a new one',
        type: 'authentication_error',
        param: null,
        code: 'invalid_api_key',
      },
    });
    expect(link.calls).toEqual([]);
  });

  it('refuses a request with an Origin header, and one whose Host is not loopback, before the key (R43)', async () => {
    const link = new FakeLink();
    const port = await start(link);
    const origin = await send(port, { headers: { origin: 'https://example.com' } });
    const host = await send(port, { headers: { host: `evil.example:${String(port)}` } });
    const otherPort = await send(port, { headers: { host: '127.0.0.1:1' } });
    const localhost = await send(port, { path: '/v1/foo', headers: { host: `localhost:${String(port)}` } });
    expect([origin.status, host.status, otherPort.status, localhost.status]).toEqual([403, 403, 403, 404]);
    expect(link.calls).toEqual([]);
  });

  it('answers any other path or method 404, and sends no Access-Control header on any answer', async () => {
    const port = await start(new FakeLink());
    const answers = await Promise.all([
      send(port, { path: '/v1/foo' }),
      send(port, { method: 'GET', path: '/v1/chat/completions' }),
      send(port, { method: 'OPTIONS', path: '/v1/models' }),
      send(port, { headers: { origin: 'null' } }),
    ]);
    expect(answers.map((each) => each.status)).toEqual([404, 404, 404, 403]);
    for (const each of answers)
      expect(Object.keys(each.headers).filter((name) => name.startsWith('access-control-'))).toEqual([]);
  });

  it('answers a body over 1 MiB 413 and sends nothing to the server (R45)', async () => {
    const link = new FakeLink();
    const port = await start(link);
    const big = await send(port, { body: Buffer.alloc(MAX_BODY_BYTES + 1, 0x20) });
    expect(big.status).toBe(413);
    expect(link.calls).toEqual([]);
  });
});

describe('a relayed request (R46, R48)', () => {
  it('passes the body whole and writes head and chunks through as they arrive', async () => {
    const link = new FakeLink();
    const port = await start(link);
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true });
    let seen: string[] = [];
    const answer = send(port, {
      body,
      onResponseStart: (chunks) => {
        seen = chunks;
      },
    });
    await until(() => link.calls.length === 1);
    const call = link.calls[0];
    if (call === undefined) throw new Error('no call');
    expect(call.op).toBe('chat');
    expect(call.body.toString()).toBe(body);
    call.sink.head(200, true);
    call.sink.chunk('data: {"a":1}\n\n');
    await until(() => seen.join('') === 'data: {"a":1}\n\n');
    call.sink.chunk('data: [DONE]\n\n');
    call.sink.end();
    const done = await answer;
    expect(done.status).toBe(200);
    expect(done.headers['content-type']).toBe('text/event-stream');
    expect(done.body).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
  });

  it('serves GET /v1/models as a models request with no body', async () => {
    const link = new FakeLink();
    const port = await start(link);
    const answer = send(port, { method: 'GET', path: '/v1/models', body: '' });
    await until(() => link.calls.length === 1);
    const call = link.calls[0];
    if (call === undefined) throw new Error('no call');
    expect([call.op, call.body.length]).toEqual(['models', 0]);
    call.sink.head(200, false);
    call.sink.chunk('{"object":"list","data":[]}');
    call.sink.end();
    const done = await answer;
    expect([done.status, done.headers['content-type'], done.body]).toEqual([
      200,
      'application/json',
      '{"object":"list","data":[]}',
    ]);
  });

  it("writes a head's retry hints as Retry-After and x-should-retry (R46)", async () => {
    const link = new FakeLink();
    const port = await start(link);
    const answer = send(port);
    await until(() => link.calls.length === 1);
    const sink = link.calls[0]?.sink;
    sink?.head(429, false, { retryAfter: 7, noRetry: true });
    sink?.chunk('{"error":{"code":"busy"}}');
    sink?.end();
    const done = await answer;
    expect([done.status, done.headers['retry-after'], done.headers['x-should-retry'], done.body]).toEqual([
      429,
      '7',
      'false',
      '{"error":{"code":"busy"}}',
    ]);
  });

  it.each([
    [503, 'server_not_responding', '5'],
    [401, 'connector_revoked', undefined],
    [429, 'capped', undefined],
    [503, 'relay_off', undefined],
    [503, 'inference_off', undefined],
    [504, 'timeout', undefined],
  ] as const)('a failure before the head is its status %i and code %s', async (status, code, retryAfter) => {
    const link = new FakeLink();
    const port = await start(link);
    const answer = send(port);
    await until(() => link.calls.length === 1);
    link.calls[0]?.sink.fail(status, code, `the ${code} case`, retryAfter);
    const done = await answer;
    expect(done.status).toBe(status);
    expect(done.headers['retry-after']).toBe(retryAfter);
    expect(JSON.parse(done.body)).toMatchObject({ error: { code, message: `the ${code} case` } });
  });

  it('a failure after the head is one error event, and the stream ends', async () => {
    const link = new FakeLink();
    const port = await start(link);
    const answer = send(port);
    await until(() => link.calls.length === 1);
    const sink = link.calls[0]?.sink;
    sink?.head(200, true);
    sink?.fail(504, 'timeout', 'nothing for 150 s');
    const done = await answer;
    expect(done.status).toBe(200);
    expect(done.body).toBe(
      `data: ${JSON.stringify({ error: { message: 'nothing for 150 s', type: 'server_error', param: null, code: 'timeout' } })}\n\n`,
    );
  });

  it('aborts the call when the tool hangs up before the end (R47)', async () => {
    const link = new FakeLink();
    const port = await start(link);
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { host: `127.0.0.1:${String(port)}`, authorization: `Bearer ${KEY}` },
    });
    req.on('error', () => undefined);
    req.end('{}');
    await until(() => link.calls.length === 1);
    link.calls[0]?.sink.head(200, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    req.destroy();
    await until(() => link.calls[0]?.signal.aborted === true);
  });
});
