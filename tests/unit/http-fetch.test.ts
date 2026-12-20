// The agents' fetch over node:http (src/agent-sdk/http-fetch.ts): against a real loopback server, the request it sends
// (method, headers, body), the Response it gives (status, headers, a body that streams), and its one bound, the
// caller's signal — before the headers and mid-body, rejecting with the signal's own reason as fetch does — and what it
// refuses. Its holding no 300 s bound of its own is shown where it matters, on the studio: D2's generate runs past it.

import { once } from 'node:events';
import { type Agent, createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHarnessFetch, harnessHttpAgent } from '../../src/agent-sdk/http-fetch.js';
import { boundedSignal, withTimeout } from '../../src/shared/abort.js';
import { RecordingAgentLog } from '../helpers/fakes.js';

let server: Server | undefined;
// Each test's own agent, as an image makes one at its composition root, so no pooled socket outlives its test.
let agent: Agent;
let harnessFetch: typeof fetch;
/** The agent log each test's fetch writes to. */
let log: RecordingAgentLog;

beforeEach(() => {
  agent = harnessHttpAgent();
  log = new RecordingAgentLog();
  harnessFetch = createHarnessFetch(agent, log);
});

afterEach(async () => {
  // A spy a failed expectation left in place (the throwing-log case) never outlives its test.
  vi.restoreAllMocks();
  agent.destroy();
  const s = server;
  server = undefined;
  if (s === undefined) return;
  s.closeAllConnections();
  await new Promise<void>((resolve) =>
    s.close(() => {
      resolve();
    }),
  );
});

/** A loopback server answering with `handler`; its URL. */
async function serve(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<string> {
  const made = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  server = made;
  await new Promise<void>((resolve) => made.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${String((made.address() as AddressInfo).port)}`;
}

describe('harnessFetch', () => {
  it('sends the method, headers and body, and answers the status, headers and body', async () => {
    const seen: unknown[] = [];
    const url = await serve((req, res, body) => {
      seen.push([req.method, req.url, req.headers['authorization'], req.headers['content-type'], body]);
      res.writeHead(201, { 'content-type': 'application/json', 'x-one': ['a', 'b'] });
      res.end('{"ok":true}');
    });
    const response = await harnessFetch(new URL('/agent/v1/x?y=1', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: '{"q":1}',
    });
    expect([response.status, response.headers.get('content-type'), response.headers.get('x-one')]).toEqual([
      201,
      'application/json',
      'a, b',
    ]);
    expect(await response.json()).toEqual({ ok: true });
    expect(seen).toEqual([['POST', '/agent/v1/x?y=1', 'Bearer t', 'application/json', '{"q":1}']]);
  });

  // node:http frames a DELETE's (or a GET's, an OPTIONS') body with neither chunking nor an implicit Content-Length,
  // so its bytes reached the server as a malformed next request and its parser answered a bare 400 — the director's
  // `DELETE /agent/v1/run-models` in the studio gate of 2026-11-30 (served, new-set, too-easy, preparation).
  it('frames a string body with its Content-Length in bytes on every method, a DELETE among them', async () => {
    const seen: unknown[] = [];
    const url = await serve((req, res, body) => {
      seen.push([req.method, req.headers['content-length'], req.headers['transfer-encoding'], body]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const body = '{"model":"qwen3-é"}';
    const deleted = await harnessFetch(`${url}/agent/v1/run-models`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect([deleted.status, await deleted.text()]).toEqual([200, '{"ok":true}']);
    const posted = await harnessFetch(url, { method: 'POST', body });
    expect(posted.status).toBe(200);
    await posted.text();
    expect(seen).toEqual([
      ['DELETE', '20', undefined, body],
      ['POST', '20', undefined, body],
    ]);
  });

  it("keeps a caller's own Content-Length", async () => {
    const seen: unknown[] = [];
    const url = await serve((req, res, body) => {
      seen.push([req.method, req.headers['content-length'], body]);
      res.end();
    });
    const response = await harnessFetch(url, { method: 'DELETE', headers: { 'Content-Length': '3' }, body: 'abc' });
    expect(response.status).toBe(200);
    await response.text();
    expect(seen).toEqual([['DELETE', '3', 'abc']]);
  });

  it('a GET with no init, and a 204 with no body', async () => {
    const url = await serve((req, res) => {
      res.writeHead(req.url === '/empty' ? 204 : 200);
      res.end(req.url === '/empty' ? undefined : `${req.method ?? ''} ok`);
    });
    const plain = await harnessFetch(`${url}/`);
    const empty = await harnessFetch(`${url}/empty`);
    expect([plain.status, await plain.text(), empty.status, empty.body]).toEqual([200, 'GET ok', 204, null]);
  });

  it('streams the body: the first chunk is read before the server writes the second', async () => {
    let second: (() => void) | undefined;
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n');
      second = () => res.end('data: 2\n\n');
    });
    const response = await harnessFetch(url);
    const reader: ReadableStreamDefaultReader<Uint8Array> = present(response.body).getReader();
    const decode = (chunk: Uint8Array | undefined): string => new TextDecoder().decode(chunk);
    const first = decode((await reader.read()).value);
    expect(second).toBeDefined();
    second?.();
    let rest = '';
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += decode(r.value);
    expect([first, rest]).toEqual(['data: 1\n\n', 'data: 2\n\n']);
  });

  it('the caller’s signal bounds the wait for the headers: it rejects with the signal’s reason, a TimeoutError, and hangs up, the server seeing the request close unanswered', async () => {
    // The server has the request and never answers; the signal fires then, as AbortSignal.timeout's would, with the
    // TimeoutError DOMException it gives — no real timer. The hang-up is what the daemon acts on: its request closing
    // before the answer ends the model server's request too (src/daemon/server.ts; docs/plans/archive/model-streaming.md R2).
    const controller = new AbortController();
    const reason = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    let closed: Promise<boolean> | undefined;
    const url = await serve((_req, res) => {
      closed = new Promise<boolean>((resolve) => {
        res.once('close', () => {
          resolve(res.writableEnded);
        });
      });
      controller.abort(reason);
    });
    const error = await harnessFetch(url, { signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toBe(reason);
    // Closed with nothing written: the agent hung up, not the server (afterEach's closeAllConnections comes later).
    expect(await present(closed)).toBe(false);
  });

  // fx-i1 at 3d2f15714: the producer's request to the daemon went unanswered for its 10 s bound and the agent exited
  // with only `failed DOMException [TimeoutError]` on stderr; which route it was is not on record. The timeout is
  // logged now, once, before the rejection reaches the caller: its method, its path without the query, how long it
  // waited and its bound — the bound of whichever of the signal's sources ends first.
  it('a request its bound ends unanswered logs harness.request_timeout once — method, path without query, elapsed, limit — before it rejects', async () => {
    const url = await serve(() => {
      // Never answered.
    });
    const limitMs = 60;
    const error = await harnessFetch(new URL('/agent/v1/channel/agents?since=3', url), {
      signal: withTimeout(limitMs, new AbortController().signal),
    }).catch((e: unknown) => {
      expect(log.entries, 'logged before the rejection reached the caller').toHaveLength(1);
      return e;
    });
    expect((error as Error).name).toBe('TimeoutError');
    const { level, event, fields } = present(log.entries[0]);
    expect([level, event, { ...fields, elapsedMs: undefined }]).toEqual([
      'warn',
      'harness.request_timeout',
      { method: 'GET', path: '/agent/v1/channel/agents', phase: 'answer', elapsedMs: undefined, limitMs },
    ]);
    expect(fields['elapsedMs']).toBeGreaterThanOrEqual(limitMs - 1);
  });

  it('a body its bound ends logs the timeout as phase body; a bound already spent as phase before', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200);
      res.write('part');
    });
    const response = await harnessFetch(new URL('/agent/v1/models', url), {
      method: 'POST',
      body: '{}',
      signal: boundedSignal(60),
    });
    expect(((await response.text().catch((e: unknown) => e)) as Error).name).toBe('TimeoutError');
    const spent = boundedSignal(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(((await harnessFetch(url, { signal: spent }).catch((e: unknown) => e)) as Error).name).toBe('TimeoutError');
    expect(
      log.entries.map(({ level, event, fields: f }) => [
        level,
        event,
        f['method'],
        f['path'],
        f['phase'],
        f['limitMs'],
      ]),
    ).toEqual([
      ['warn', 'harness.request_timeout', 'POST', '/agent/v1/models', 'body', 60],
      ['warn', 'harness.request_timeout', 'GET', '/', 'before', 1],
    ]);
  });

  // The log is a side line: a log that throws must not stop the request being rejected, nor its body ended, nor escape
  // the abort listener (the review of 2a4d64eac, M2).
  it('a log that throws changes nothing: the request still rejects with the signal’s reason, the body still ends', async () => {
    const throwing = {
      info: () => undefined,
      warn: () => {
        throw new Error('the log could not write');
      },
      error: () => undefined,
    };
    // Said on stderr instead, once a phase, so a guard that swallowed the failure would fail here (the review of
    // 0ff228124, R1-M1).
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchThrough = createHarnessFetch(agent, throwing);
    const silent = await serve((req, res) => {
      if (req.url === '/body') {
        res.writeHead(200);
        res.write('part');
      }
    });
    const unanswered = await fetchThrough(new URL('/answer', silent), { signal: boundedSignal(40) }).catch(
      (e: unknown) => e,
    );
    expect((unanswered as Error).name).toBe('TimeoutError');
    const response = await fetchThrough(new URL('/body', silent), { signal: boundedSignal(40) });
    expect(((await response.text().catch((e: unknown) => e)) as Error).name).toBe('TimeoutError');
    const spent = boundedSignal(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(((await fetchThrough(silent, { signal: spent }).catch((e: unknown) => e)) as Error).name).toBe(
      'TimeoutError',
    );
    expect(
      (stderr.mock.calls as [unknown, unknown][]).map(([line, failure]) => [line, (failure as Error).message]),
    ).toEqual(
      Array.from({ length: 3 }, () => ['harness.request_timeout could not be logged', 'the log could not write']),
    );
  });

  it('logs no timeout for a caller’s own abort, nor for an answer within the bound', async () => {
    const url = await serve((_req, res) => {
      res.end('ok');
    });
    expect(await (await harnessFetch(url, { signal: boundedSignal(5_000) })).text()).toBe('ok');
    const controller = new AbortController();
    const pending = harnessFetch(new URL('/agent/v1/never', url), { signal: controller.signal }).catch(
      (e: unknown) => e,
    );
    controller.abort(new Error('the caller gave up'));
    expect(((await pending) as Error).message).toBe('the caller gave up');
    expect(log.entries).toEqual([]);
  });

  it('an abort after the headers ends the body with the signal’s reason', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200);
      res.write('part');
    });
    const controller = new AbortController();
    const response = await harnessFetch(url, { signal: controller.signal });
    const reading = response.text().catch((e: unknown) => e);
    const reason = new Error('the caller gave up');
    controller.abort(reason);
    expect(await reading).toBe(reason);
  });

  it('refuses at once: an aborted signal, a Request, a body that is not a string, a scheme that is not http', async () => {
    let requests = 0;
    const url = await serve((_req, res) => {
      requests += 1;
      res.end();
    });
    const aborted = AbortSignal.abort(new Error('already'));
    const typed = (e: unknown): unknown[] => [e instanceof TypeError, (e as Error).message];
    const errors = await Promise.all([
      harnessFetch(url, { signal: aborted }).catch((e: unknown) => e),
      // A Request's own method, headers, body and signal would be dropped: it is refused, not sent as a bare GET.
      harnessFetch(new Request(url, { method: 'POST', body: 'x' })).catch(typed),
      harnessFetch(url, { method: 'POST', body: new Uint8Array([1]) }).catch(typed),
      harnessFetch('https://127.0.0.1/').catch(typed),
    ]);
    expect(errors[0]).toBe(aborted.reason);
    expect([errors.slice(1), requests]).toEqual([
      [
        [true, 'harnessFetch takes a URL or a string, not a Request'],
        [true, 'harnessFetch sends a string body only'],
        [true, 'harnessFetch speaks http only, not https:'],
      ],
      0,
    ]);
  });

  it('takes its socket from the agent it is made with, whose first TCP keep-alive probe waits 60,000 ms, never the global 1,000', async () => {
    const url = await serve((_req, res) => {
      res.end('ok');
    });
    // The agent emits 'free' as it pools a finished request's socket (its own listener, added first, pools it).
    const freed = once(agent, 'free');
    const response = await harnessFetch(url);
    await response.text();
    await freed;
    // A keep-alive agent holds the finished request's socket free under its host, so it is the agent the request used.
    expect(Object.keys(agent.freeSockets)).toEqual([`${new URL(url).host}:`]);
    // Runtime fields @types/node does not declare.
    expect([Reflect.get(agent, 'keepAlive'), Reflect.get(agent, 'keepAliveMsecs')]).toEqual([true, 60_000]);
    // A new agent each call: no pool shared across the fetches made with them (PRINCIPLES §10).
    expect(harnessHttpAgent()).not.toBe(harnessHttpAgent());
  });

  it('drops an idle socket at the server’s Keep-Alive hint less 1,000 ms, before the server closes it', async () => {
    // Node's server sends `Keep-Alive: timeout=5` (its default keepAliveTimeout, the daemon's) and closes an idle socket
    // after it; the agent applies the hint only with a free-socket timeout of its own, setting the pooled socket's to
    // 4,000 ms. Without one the socket's timeout is 0, held until the server closes it (R1-DESIGN-001).
    const url = await serve((_req, res) => {
      res.end('ok');
    });
    const freed = once(agent, 'free');
    const response = await harnessFetch(url);
    await response.text();
    await freed;
    const pooled = present(agent.freeSockets[`${new URL(url).host}:`]);
    expect([response.headers.get('keep-alive'), pooled.length, present(pooled[0]).timeout]).toEqual([
      'timeout=5',
      1,
      4_000,
    ]);
  });

  it('a connection refused rejects as fetch does, TypeError("fetch failed"), the socket’s error its cause', async () => {
    const url = await serve(() => undefined);
    const port = (server?.address() as AddressInfo).port;
    const s = present(server);
    server = undefined;
    s.closeAllConnections();
    await new Promise<void>((resolve) =>
      s.close(() => {
        resolve();
      }),
    );
    const error = await harnessFetch(url).catch((e: unknown) => e);
    const cause = (error as Error).cause as NodeJS.ErrnoException;
    expect([error instanceof TypeError, (error as Error).message, cause.code, cause.message]).toEqual([
      true,
      'fetch failed',
      'ECONNREFUSED',
      `connect ECONNREFUSED 127.0.0.1:${String(port)}`,
    ]);
  });
});

function present<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error('absent');
  return value;
}
