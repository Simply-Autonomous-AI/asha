// The connector's local endpoint (the web plan cloud-connect-inference.md, R42–R48, R50): `POST /v1/chat/completions`
// and `GET /v1/models` on 127.0.0.1 only, behind the connector's own bearer key, for the tools on this computer. Each
// request is checked before its body is read, in this order: `Host` names this loopback address and port, there is no
// `Origin` (a browser sends one on every cross-origin request, so no web page reaches this), the key is right
// (compared as SHA-256 digests in constant time), the route is one of the two, and the body is at most 1 MiB. Then the
// link carries it to the server in an inference session and writes the server's head and pieces back as they come.
//
// The link is injected: `session.ts` in the connector, a fake in the tests. Nothing here starts the daemon.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { errorBody } from '../daemon/model-gateway/openai.js';

/** The largest request body relayed (R45). */
export const MAX_BODY_BYTES = 1_048_576;
const LOOPBACK = '127.0.0.1';
const SSE_TYPE = 'text/event-stream';
const JSON_TYPE = 'application/json';

/** What a request's head item carries besides its status (R46): the retry hints of a refusal. */
interface HeadHints {
  /** `Retry-After`, in whole seconds. */
  readonly retryAfter?: number;
  /** `x-should-retry: false`. */
  readonly noRetry?: true;
}

/** Where the link writes one request's answer, item by item from `inf_out` frames (R46, R48). */
export interface LinkSink {
  /** The request's head item: the status, whether the body is an event stream, and its retry hints. */
  head(status: number, stream: boolean, hints?: HeadHints): void;
  /** An item's text: the next piece of the body, written before the next frame is read. */
  chunk(text: string): void;
  /** The request's end item. */
  end(): void;
  /** A failure: its status and code before the head, one error event after it. */
  fail(status: number, code: string, message: string, retryAfter?: string): void;
}

/** What carries a request to the server and its answer back: the connector's session. */
export interface InferenceLink {
  /** Sends one request; `signal` aborts it when the tool hangs up (R47). */
  request(op: 'chat' | 'models', body: Buffer, sink: LinkSink, signal: AbortSignal): void;
}

export interface ConnectorServerProps {
  /** The local key's SHA-256 (R44). */
  readonly keyHash: Buffer;
  /** 0 for any free port (the tests). */
  readonly port: number;
  readonly link: InferenceLink;
}

export interface ConnectorServer {
  readonly address: string;
  readonly port: number;
  close(): Promise<void>;
}

const UNAUTHORISED = JSON.stringify(
  errorBody(401, 'invalid_api_key', 'a valid local key is required: asha --connector key makes a new one'),
);

function answer(res: ServerResponse, status: number, code: string, message: string, retryAfter?: string): void {
  const body =
    status === 401 && code === 'invalid_api_key' ? UNAUTHORISED : JSON.stringify(errorBody(status, code, message));
  res.writeHead(status, {
    'content-type': JSON_TYPE,
    'cache-control': 'no-store',
    ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
  });
  res.end(body);
}

/** Whether the `Authorization` header holds the local key: SHA-256 digests compared in constant time (R43). */
function keyOk(header: string | undefined, keyHash: Buffer): boolean {
  const prefix = 'Bearer ';
  if (header?.startsWith(prefix) !== true) return false;
  const given = createHash('sha256').update(header.slice(prefix.length)).digest();
  return timingSafeEqual(given, keyHash);
}

/** The route a request names, or undefined for any other method and path (R42). */
function routeOf(req: IncomingMessage): 'chat' | 'models' | undefined {
  if (req.method === 'POST' && req.url === '/v1/chat/completions') return 'chat';
  if (req.method === 'GET' && req.url === '/v1/models') return 'models';
  return undefined;
}

/** The body, or undefined once it has passed MAX_BODY_BYTES (R45). */
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The sink that writes one request's frames to its response. */
function responseSink(res: ServerResponse): LinkSink {
  let stream: boolean | undefined;
  const open = (): boolean => !res.destroyed && !res.writableEnded;
  return {
    head: (status, isStream, hints = {}) => {
      if (!open() || stream !== undefined) return;
      stream = isStream;
      res.writeHead(status, {
        'content-type': isStream ? SSE_TYPE : JSON_TYPE,
        'cache-control': 'no-store',
        ...(hints.retryAfter === undefined ? {} : { 'retry-after': String(hints.retryAfter) }),
        ...(hints.noRetry === true ? { 'x-should-retry': 'false' } : {}),
      });
      res.flushHeaders();
    },
    chunk: (text) => {
      if (open() && stream !== undefined) res.write(text);
    },
    end: () => {
      if (open()) res.end();
    },
    fail: (status, code, message, retryAfter) => {
      if (!open()) return;
      if (stream === undefined) {
        answer(res, status, code, message, retryAfter);
        return;
      }
      res.end(stream ? `data: ${JSON.stringify(errorBody(status, code, message))}\n\n` : '');
    },
  };
}

async function handle(props: ConnectorServerProps, port: () => number, req: IncomingMessage, res: ServerResponse) {
  const allowed = [`${LOOPBACK}:${String(port())}`, `localhost:${String(port())}`];
  if (req.headers.origin !== undefined || !allowed.includes(req.headers.host ?? '')) {
    answer(res, 403, 'forbidden', 'only a program on this computer, not a web page, may use the connector');
    return;
  }
  if (!keyOk(req.headers.authorization, props.keyHash)) {
    answer(res, 401, 'invalid_api_key', '');
    return;
  }
  const op = routeOf(req);
  if (op === undefined) {
    answer(res, 404, 'not_found', 'the connector serves POST /v1/chat/completions and GET /v1/models only');
    return;
  }
  const body = await readBody(req);
  if (body === undefined) {
    answer(res, 413, 'request_too_large', `a request body may be at most ${String(MAX_BODY_BYTES)} bytes`);
    return;
  }
  const hangUp = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) hangUp.abort();
  });
  props.link.request(op, body, responseSink(res), hangUp.signal);
}

/** Closes the server and every connection it holds. */
function closeServer(server: Server): Promise<void> {
  return new Promise((done) => {
    server.closeAllConnections();
    server.close(() => {
      done();
    });
  });
}

/** Starts the endpoint on 127.0.0.1 (R42); rejects when the port is taken. */
export function startConnectorServer(props: ConnectorServerProps): Promise<ConnectorServer> {
  let bound = props.port;
  const server: Server = createServer((req, res) => {
    handle(props, () => bound, req, res).catch((error: unknown) => {
      // Reading the body failed: the tool's connection broke. Nothing was sent to the server.
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(props.port, LOOPBACK, () => {
      server.off('error', reject);
      const address = server.address() as AddressInfo;
      bound = address.port;
      resolve({ address: address.address, port: address.port, close: () => closeServer(server) });
    });
  });
}
