// The agent's fetch to the harness (docs/plans/archive/text-to-image.md, its D2 eval of 2026-11-03): one `node:http` request
// per call, its answer a WHATWG Response whose body streams. Node's own fetch (undici) waits at most 300,000 ms for a
// response's headers and 300,000 ms between body chunks (its default headersTimeout and bodyTimeout); a module command
// answers the module-call route only when it ends, so a command bounded past 300 s — HiDream-O1's generate, 900,000
// ms — was cut at 300 s whatever its own bound, and the daemon ended the call module_unavailable. node:http holds no
// bound of its own: every request the SDK makes carries its own signal (the tool's timeoutMs + 5,000 ms for a module
// call, requestTimeoutMs, the stream's idle bound), and that signal is the request's only bound, here as before.
// Only what the SDK sends is accepted: a URL or a string, a method, a headers record, a string body, a signal; a
// Request, a body of another kind or a scheme other than http: is refused with a TypeError. A transport failure
// rejects as fetch's does, TypeError("fetch failed") with the socket's error as its cause.
// Its sockets come from the agent it is made with (harnessHttpAgent, one per image, made at its composition root),
// never node:http's global agent: that one probes an idle connection with TCP keep-alive after 1,000 ms (Node 22's
// keepAliveMsecs), so a channel stream idle a second sent a probe, and a probe the host's reject rule answered with a
// reset ended the stream — the isolation eval's memory agent exited 1 when the test deleted its home's allow rule by
// hand (the studio gate at 8ec2cb3b, 2026-11-04; at a20a07b1, on Node's fetch, 8 of 8 passed). Node's fetch (undici)
// waits 60,000 ms before its first probe; this agent does the same. It keeps the global agent's free-socket timeout,
// 5,000 ms: only with one does Node apply a server's `Keep-Alive: timeout=N` hint, dropping an idle socket at N − 1 s,
// before the daemon (its default keepAliveTimeout, 5 s) closes it; without one an idle socket is held until the server
// closes it, and a call written onto it then fails ECONNRESET (the code review of 74477a00, R1-DESIGN-001).

import { Agent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

/**
 * A new agent for createHarnessFetch: connections reused, the first TCP keep-alive probe at 60 s, an idle socket
 * dropped at the server's Keep-Alive hint less 1 s (at most 5 s). An image makes one, at its composition root.
 */
export function harnessHttpAgent(): Agent {
  return new Agent({ keepAlive: true, keepAliveMsecs: 60_000, timeout: 5_000 });
}

/** fetch's shape, for HarnessClientProps.fetch: one node:http request per call, its socket from `agent`. */
export function createHarnessFetch(agent: Agent): typeof fetch {
  return (input, init) => fetchOverHttp(agent, input, init);
}

/** One request over node:http (the module's one network site): what the SDK passes, nothing more. */
function fetchOverHttp(agent: Agent, input: string | URL | Request, init?: RequestInit): Promise<Response> {
  // A Request's own method, headers, body and signal would be dropped, the call sent as a bare GET: refused instead
  // (the code review of text-to-image step 4, R1-DESIGN-026; the SDK passes a URL or a string at every call).
  if (input instanceof Request)
    return Promise.reject(new TypeError('harnessFetch takes a URL or a string, not a Request'));
  const url = new URL(String(input));
  const signal = init?.signal ?? undefined;
  const body = init?.body;
  if (body !== undefined && body !== null && typeof body !== 'string')
    return Promise.reject(new TypeError('harnessFetch sends a string body only'));
  if (url.protocol !== 'http:')
    return Promise.reject(new TypeError(`harnessFetch speaks http only, not ${url.protocol}`));
  if (signal?.aborted === true) return Promise.reject(signal.reason as Error);
  const headers = new Headers(init?.headers);
  // A body is framed by its length in bytes on every method, unless the caller gave one: node:http chunks only a POST
  // or a PUT by default, and sends a DELETE's (a GET's, an OPTIONS') body unframed, which the server reads as a
  // malformed next request and answers with a bare 400 (the studio gate of 2026-11-30: the director's
  // `DELETE /agent/v1/run-models`, `HTTP 400: `, on Node 22 and 24 alike).
  if (typeof body === 'string' && !headers.has('content-length'))
    headers.set('content-length', String(Buffer.byteLength(body)));
  return new Promise<Response>((resolve, reject) => {
    const options = { method: init?.method ?? 'GET', headers: Object.fromEntries(headers), agent };
    const req = httpRequest(url, options, (res) => {
      resolve(responseOf(res, signal));
    });
    const onAbort = (): void => {
      // The signal's own reason (a TimeoutError DOMException from AbortSignal.timeout), as fetch rejects with it.
      req.destroy(signal?.reason as Error);
      reject(signal?.reason as Error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (error) => {
      // A transport failure (a refused or reset connection) rejects as fetch's does, TypeError("fetch failed") with
      // the socket's error as its cause: the SDK reads that as the harness unavailable (harnessFailure), and a raw
      // node:http error would be read as a bad response (the code review of text-to-image step 4, R1-DESIGN-006). An
      // abort has already rejected with the signal's reason, so this reject is then a no-op.
      reject(new TypeError('fetch failed', { cause: error }));
    });
    req.on('close', () => {
      signal?.removeEventListener('abort', onAbort);
    });
    req.end(body ?? undefined);
  });
}

/** The answer as a Response: its status, its headers (each repeated one joined, as fetch joins them), its body streamed. */
function responseOf(res: IncomingMessage, signal: AbortSignal | undefined): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  if (signal !== undefined) {
    // An abort after the headers ends the body with the signal's reason, as fetch's does.
    const onAbort = (): void => {
      res.destroy(signal.reason as Error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    res.on('close', () => {
      signal.removeEventListener('abort', onAbort);
    });
  }
  const status = res.statusCode ?? 0;
  // A null-body status (204, 304) takes no body, as the Response constructor requires.
  const stream = status === 204 || status === 304 ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
  if (stream === null) res.resume();
  return new Response(stream, { status, statusText: res.statusMessage ?? '', headers });
}
