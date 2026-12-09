// The direct upload's two host routes and its GET (the web repository's plan direct-uploads.md, The flow, steps 7 and
// 9; R11, R12, R13; the contract the lead pinned on 2026-12-07): `POST /hosts/uploads/fetch {upload, received}` and
// `POST /hosts/uploads/done {upload}`, signed with the host token and the request signature as every host route is
// (artifacts-cloud.ts), each bounded at 30 s and never following a redirect; and one `GET` of the object from the
// pre-signed address the fetch route returned, over HTTPS, through the proxy the environment names (upload-proxy.ts),
// from the byte `received` on (`Range: bytes=<received>-`) when it resumes, ended by 60 s without a byte. The caller
// checks the address is on the one bucket host the relay's mint named before it is asked for (artifacts-cloud.ts's
// `addressProblem`). Every answer is data; no line here holds an address, a path or a signature.

import type { IncomingMessage } from 'node:http';
import { request, type Agent } from 'node:https';

import { byCodeUnit } from '../../shared/order.js';
import type { Schedule } from '../refusal-log/index.js';
import type { RequestSigner } from './client.js';
import { MS_PER_SECOND, objectOf } from './fields.js';

const FETCH_PATH = '/hosts/uploads/fetch';
const DONE_PATH = '/hosts/uploads/done';
/** Each route call's bound (R12's 30 s, as every host route's). */
const ROUTE_MS = 30_000;
/** A GET with no byte for this long ends its try (R12). */
export const IDLE_MS = 60_000;
const MAX_ANSWER_BYTES = 65_536;
const MAX_URL = 4_096;
const HTTP = { ok: 200, partial: 206, notFound: 404, tooMany: 429 } as const;

/** What the fetch route answered. */
export type FetchAnswer =
  /** A pre-signed GET of 120 s, and the object's ciphertext bytes. */
  | { readonly kind: 'granted'; readonly url: string; readonly bytes: number }
  /** 404: no such upload under this host, or no object (R13). */
  | { readonly kind: 'gone' }
  /** 429 `fetch_limit`: the fifth address of one upload (R7). */
  | { readonly kind: 'limit' }
  /** No answer, or one outside the contract: a line for the log. */
  | { readonly kind: 'failed'; readonly detail: string };

export type DoneAnswer = { readonly kind: 'ok' } | { readonly kind: 'failed'; readonly detail: string };

/** The two host routes, as the direct uploads call them; tests give a fake (PRINCIPLES §10). */
export interface UploadsCloud {
  fetch(upload: string, received: number, signal: AbortSignal): Promise<FetchAnswer>;
  done(upload: string, signal: AbortSignal): Promise<DoneAnswer>;
}

/** How one GET ended. */
export type GetOutcome =
  /** Every byte to the object's end was given to the sink. */
  | { readonly kind: 'complete' }
  /** The stream did not end: a refused or failed request, 60 s without a byte, or the caller's abort. */
  | { readonly kind: 'dropped'; readonly detail: string }
  /** The sink threw: the caller's reason to stop, returned as it was thrown. */
  | { readonly kind: 'stopped'; readonly error: unknown };

/** One GET of a pre-signed address from byte `from`, each chunk handed to `sink` in order. */
export interface ObjectGet {
  get(url: string, from: number, sink: (chunk: Buffer) => void, signal: AbortSignal): Promise<GetOutcome>;
}

function grantedOf(json: Readonly<Record<string, unknown>> | undefined): FetchAnswer {
  const url = json?.['url'];
  const bytes = json?.['bytes'];
  const keys = json === undefined ? '' : Object.keys(json).sort(byCodeUnit).join(',');
  return keys === 'bytes,url' &&
    typeof url === 'string' &&
    url.length <= MAX_URL &&
    typeof bytes === 'number' &&
    Number.isSafeInteger(bytes) &&
    bytes > 0
    ? { kind: 'granted', url, bytes }
    : { kind: 'failed', detail: 'the fetch route answered 200 outside its contract' };
}

function fetchAnswer(status: number, json: Readonly<Record<string, unknown>> | undefined): FetchAnswer {
  if (status === HTTP.ok) return grantedOf(json);
  if (status === HTTP.notFound && json?.['error'] === 'not_found') return { kind: 'gone' };
  if (status === HTTP.tooMany && json?.['error'] === 'fetch_limit') return { kind: 'limit' };
  return { kind: 'failed', detail: `the fetch route answered ${String(status)}` };
}

function doneAnswer(status: number): DoneAnswer {
  return status === HTTP.ok ? { kind: 'ok' } : { kind: 'failed', detail: `the done route answered ${String(status)}` };
}

export interface HttpsUploadsCloudProps {
  readonly fetch: typeof fetch;
  readonly schedule: Schedule;
  /** The bound cloud's origin, the host's signer and its token, read at each call. */
  readonly host: () => Promise<{ readonly cloud: string; readonly signer: RequestSigner; readonly token: string }>;
}

/** The production client of the two routes: `fetch` to the bound cloud, bounded at 30 s, no redirect. */
export class HttpsUploadsCloud implements UploadsCloud {
  constructor(private readonly props: HttpsUploadsCloudProps) {}

  async fetch(upload: string, received: number, signal: AbortSignal): Promise<FetchAnswer> {
    const answer = await this.call(FETCH_PATH, JSON.stringify({ upload, received }), signal);
    return 'detail' in answer ? { kind: 'failed', detail: answer.detail } : fetchAnswer(answer.status, answer.json);
  }

  async done(upload: string, signal: AbortSignal): Promise<DoneAnswer> {
    const answer = await this.call(DONE_PATH, JSON.stringify({ upload }), signal);
    return 'detail' in answer ? { kind: 'failed', detail: answer.detail } : doneAnswer(answer.status);
  }

  private async call(
    path: string,
    body: string,
    signal: AbortSignal,
  ): Promise<
    | { readonly status: number; readonly json: Readonly<Record<string, unknown>> | undefined }
    | { readonly detail: string }
  > {
    const controller = new AbortController();
    const cancel = this.props.schedule(() => {
      controller.abort(new Error(`no answer within ${String(ROUTE_MS / MS_PER_SECOND)} s`));
    }, ROUTE_MS);
    const onOuter = (): void => {
      controller.abort(signal.reason);
    };
    signal.addEventListener('abort', onOuter, { once: true });
    try {
      const { cloud, signer, token } = await this.props.host();
      const response = await this.props.fetch(`${cloud}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...signer.headers('POST', path, body),
        },
        body,
        signal: controller.signal,
        redirect: 'error',
      });
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_ANSWER_BYTES) return { detail: 'an answer over 64 KiB' };
      return { status: response.status, json: objectOf(text) };
    } catch (error) {
      return { detail: error instanceof Error ? error.message : String(error) };
    } finally {
      cancel();
      signal.removeEventListener('abort', onOuter);
    }
  }
}

/**
 * `Content-Range: bytes <first>-<last>/<total>`, as S3 answers a range. Matches `"bytes 48-121/122"`; rejects
 * `"bytes 48-121"`.
 * https://regex101.com/?regex=%5Ebytes%20(%5Cd%2B)-%5Cd%2B%5C%2F%5Cd%2B%24&testString=bytes%2048-121%2F122
 */
const CONTENT_RANGE = /^bytes (\d+)-\d+\/\d+$/;

/** Why an answer to a GET from `from` is not the object from that byte, or undefined when it is. */
function answerProblem(res: IncomingMessage, from: number): string | undefined {
  const status = res.statusCode ?? 0;
  if (from === 0) return status === HTTP.ok ? undefined : `S3 answered ${String(status)}`;
  if (status !== HTTP.partial) return `S3 answered ${String(status)} to a resumed GET`;
  const range = CONTENT_RANGE.exec(res.headers['content-range'] ?? '');
  return range?.[1] === String(from) ? undefined : 'S3 answered a range that does not start at the byte asked';
}

export interface HttpsObjectGetProps {
  /** The agent an address is sent with: Node's own, or a proxy's tunnel where the environment names one. */
  readonly agentFor: (target: URL) => Agent | undefined;
  readonly schedule: Schedule;
}

/** The production GET: node's HTTPS client, `Range` on a resume, no redirect followed, 60 s without a byte ends it. */
export class HttpsObjectGet implements ObjectGet {
  constructor(private readonly props: HttpsObjectGetProps) {}

  get(url: string, from: number, sink: (chunk: Buffer) => void, signal: AbortSignal): Promise<GetOutcome> {
    return new Promise<GetOutcome>((resolve) => {
      let settled = false;
      let cancelIdle = (): void => undefined;
      const end = (outcome: GetOutcome): void => {
        if (settled) return;
        settled = true;
        cancelIdle();
        resolve(outcome);
      };
      const agent = this.props.agentFor(new URL(url));
      const headers = from > 0 ? { range: `bytes=${String(from)}-` } : {};
      const options = { method: 'GET', headers, signal, ...(agent === undefined ? {} : { agent }) };
      const req = request(url, options, (res: IncomingMessage) => {
        const problem = answerProblem(res, from);
        if (problem !== undefined) {
          res.resume();
          end({ kind: 'dropped', detail: problem });
          req.destroy();
          return;
        }
        res.on('data', (chunk: Buffer) => {
          idle();
          try {
            sink(chunk);
          } catch (error) {
            end({ kind: 'stopped', error });
            req.destroy();
          }
        });
        res.on('end', () => {
          end(res.complete ? { kind: 'complete' } : { kind: 'dropped', detail: 'the stream ended early' });
        });
        res.on('error', (error) => {
          end({ kind: 'dropped', detail: error.message });
        });
      });
      const idle = (): void => {
        cancelIdle();
        cancelIdle = this.props.schedule(() => {
          end({ kind: 'dropped', detail: `no byte for ${String(IDLE_MS / MS_PER_SECOND)} s` });
          req.destroy();
        }, IDLE_MS);
      };
      idle();
      req.on('error', (error) => {
        end({ kind: 'dropped', detail: signal.aborted ? 'the fetch was ended' : error.message });
      });
      req.end();
    });
  }
}
