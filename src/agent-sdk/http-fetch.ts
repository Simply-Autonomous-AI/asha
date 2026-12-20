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
// A request its bound ends — its signal aborting with a TimeoutError — is logged once, `harness.request_timeout` at
// warn, before the rejection reaches the caller: fx-i1 at 3d2f15714 lost its producer to a request the daemon never
// answered within 10 s, and only `failed DOMException [TimeoutError]` was on record, not which route it was. Nothing
// else changes: the same rejection, no retry.

import { Agent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

import { boundOf } from '../shared/abort.js';
import type { AgentLog } from './log.js';

/**
 * A new agent for createHarnessFetch: connections reused, the first TCP keep-alive probe at 60 s, an idle socket
 * dropped at the server's Keep-Alive hint less 1 s (at most 5 s). An image makes one, at its composition root.
 */
export function harnessHttpAgent(): Agent {
  return new Agent({ keepAlive: true, keepAliveMsecs: 60_000, timeout: 5_000 });
}

/**
 * fetch's shape, for HarnessClientProps.fetch: one node:http request per call, its socket from `agent`; a request its
 * bound ends logged to `log` (the agent's own, the one serveAgent writes).
 */
export function createHarnessFetch(agent: Agent, log: AgentLog): typeof fetch {
  return (input, init) => fetchOverHttp(agent, log, input, init);
}

/** Where a request was when its bound ended it: already spent when it was made, waiting for the answer, or its body. */
type TimeoutPhase = 'before' | 'answer' | 'body';

/**
 * Logs `harness.request_timeout` when `signal` aborted for its bound — its reason a TimeoutError, as AbortSignal.timeout
 * gives — and nothing for any other abort: the method, the path without its query, the milliseconds since the request
 * was made and the signal's bound (null for a signal boundedSignal and withTimeout did not make). Never a header: the
 * agent's token is one. Never throws: a log that does is said on stderr instead.
 */
function logTimeout(
  log: AgentLog,
  request: { readonly method: string; readonly url: URL; readonly startedAt: number },
  signal: AbortSignal,
  phase: TimeoutPhase,
): void {
  const reason: unknown = signal.reason;
  if (!(reason instanceof DOMException && reason.name === 'TimeoutError')) return;
  try {
    log.warn('harness.request_timeout', {
      method: request.method,
      path: request.url.pathname,
      phase,
      elapsedMs: Math.round(performance.now() - request.startedAt),
      limitMs: boundOf(signal) ?? null,
    });
  } catch (failure) {
    // A side line only: a log that throws must not keep the request from being rejected or its body from ending, nor
    // escape an abort listener. Said on stderr, the agent's log file too, so it is not lost.
    console.error('harness.request_timeout could not be logged', failure);
  }
}

/** One request over node:http (the module's one network site): what the SDK passes, nothing more. */
function fetchOverHttp(
  agent: Agent,
  log: AgentLog,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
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
  const request = { method: init?.method ?? 'GET', url, startedAt: performance.now() };
  if (signal?.aborted === true) {
    logTimeout(log, request, signal, 'before');
    return Promise.reject(signal.reason as Error);
  }
  const headers = new Headers(init?.headers);
  // A body is framed by its length in bytes on every method, unless the caller gave one: node:http chunks only a POST
  // or a PUT by default, and sends a DELETE's (a GET's, an OPTIONS') body unframed, which the server reads as a
  // malformed next request and answers with a bare 400 (the studio gate of 2026-11-30: the director's
  // `DELETE /agent/v1/run-models`, `HTTP 400: `, on Node 22 and 24 alike).
  if (typeof body === 'string' && !headers.has('content-length'))
    headers.set('content-length', String(Buffer.byteLength(body)));
  return new Promise<Response>((resolve, reject) => {
    const options = { method: request.method, headers: Object.fromEntries(headers), agent };
    // The request's abort listener stays until its socket closes, past the head: a body's timeout is the body's to log.
    let answered = false;
    const req = httpRequest(url, options, (res) => {
      answered = true;
      resolve(
        responseOf(res, signal, () => {
          if (signal !== undefined) logTimeout(log, request, signal, 'body');
        }),
      );
    });
    const onAbort = (): void => {
      if (signal !== undefined && !answered) logTimeout(log, request, signal, 'answer');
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

/**
 * The answer as a Response: its status, its headers (each repeated one joined, as fetch joins them), its body streamed;
 * `aborted` is told first when the signal ends the body.
 */
function responseOf(res: IncomingMessage, signal: AbortSignal | undefined, aborted: () => void): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  if (signal !== undefined) {
    // An abort after the headers ends the body with the signal's reason, as fetch's does.
    const onAbort = (): void => {
      aborted();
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
