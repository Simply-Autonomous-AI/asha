// The direct upload's two host routes and its GET (uploads-cloud.ts; the web repository's plan direct-uploads.md R11,
// R12, R13): the fetch and done routes' client against an injected `fetch` on the world's test clock — the exact
// request, each answer of the contract mapped (granted, gone, limit) and every answer outside it a `failed` line, the
// 64 KiB answer cap, no redirect followed, each call aborted at 30 s on the clock and the caller's abort forwarded then
// let go; and the GET against an HTTPS server on 127.0.0.1 — 200 from byte 0, a 206 whose `Content-Range` starts at the
// byte asked on a resume, every other answer a drop, no redirect followed, 60 s without a byte on the clock a drop, a
// sink that throws stopping it with its own error, and the caller's abort.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Agent, createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { RequestSigner } from '../../src/daemon/cloud/client.js';
import { HttpsObjectGet, HttpsUploadsCloud, type GetOutcome } from '../../src/daemon/cloud/uploads-cloud.js';
import { world, type World } from '../helpers/channel-relay-world.js';

const CLOUD = 'https://cloud.example.test';
const UPLOAD = 'fedcba9876543210fedcba9876543210';
const URL_ON_BUCKET = `https://sa-beta-data-1.s3.us-west-2.amazonaws.com/uploads/a/h/${UPLOAD}?X-Amz-Signature=s`;

/** A signer whose headers say what it signed, so the test reads them back. */
const SIGNER: RequestSigner = {
  headers: (method, path, body) => ({ 'x-sa-signed': `${method} ${path} ${body}` }),
};

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

/** The cloud's two routes behind an injected `fetch`: each call kept, answered by `answer`. */
function routes(answer: (call: Call) => Promise<Response>): {
  readonly w: World;
  readonly calls: Call[];
  readonly cloud: HttpsUploadsCloud;
} {
  const w = world();
  const calls: Call[] = [];
  const cloud = new HttpsUploadsCloud({
    fetch: (input, init = {}) => {
      const call = { url: input instanceof Request ? input.url : input.toString(), init };
      calls.push(call);
      return answer(call);
    },
    schedule: w.clock.schedule,
    host: () => Promise.resolve({ cloud: CLOUD, signer: SIGNER, token: 'host-token' }),
  });
  return { w, calls, cloud };
}

const json = (status: number, value: unknown): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(value), { status }));

/** The fetch route's answer to `status` and `value`. */
async function fetchAnswerTo(status: number, value: unknown): Promise<unknown> {
  const { cloud } = routes(() => json(status, value));
  return cloud.fetch(UPLOAD, 0, new AbortController().signal);
}

describe('the fetch and done routes (R12, R13)', () => {
  it('posts the fetch with the host token, the signature over the exact body, no redirect, and reads its grant', async () => {
    const { calls, cloud } = routes(() => json(200, { url: URL_ON_BUCKET, bytes: 16_778_264 }));
    const answer = await cloud.fetch(UPLOAD, 8_388_624, new AbortController().signal);
    expect(answer).toEqual({ kind: 'granted', url: URL_ON_BUCKET, bytes: 16_778_264 });
    const body = `{"upload":"${UPLOAD}","received":8388624}`;
    expect(
      calls.map((call) => [call.url, call.init.method, call.init.headers, call.init.body, call.init.redirect]),
    ).toEqual([
      [
        `${CLOUD}/hosts/uploads/fetch`,
        'POST',
        {
          'content-type': 'application/json',
          authorization: 'Bearer host-token',
          'x-sa-signed': `POST /hosts/uploads/fetch ${body}`,
        },
        body,
        'error',
      ],
    ]);
  });

  it('maps 404 not_found to gone and 429 fetch_limit to limit, and every other answer to a failed line', async () => {
    const answers = await Promise.all([
      fetchAnswerTo(404, { error: 'not_found' }),
      fetchAnswerTo(429, { error: 'fetch_limit' }),
      fetchAnswerTo(404, { error: 'other' }),
      fetchAnswerTo(429, {}),
      fetchAnswerTo(500, { error: 'internal' }),
      fetchAnswerTo(403, 'not json'),
    ]);
    expect(answers).toEqual([
      { kind: 'gone' },
      { kind: 'limit' },
      { kind: 'failed', detail: 'the fetch route answered 404' },
      { kind: 'failed', detail: 'the fetch route answered 429' },
      { kind: 'failed', detail: 'the fetch route answered 500' },
      { kind: 'failed', detail: 'the fetch route answered 403' },
    ]);
  });

  it('takes a 200 only with exactly url and bytes, a url of at most 4,096 characters and bytes a positive integer', async () => {
    const longest = `https://b/${'x'.repeat(4_086)}`;
    const answers = await Promise.all([
      fetchAnswerTo(200, { url: longest, bytes: 1 }),
      fetchAnswerTo(200, { url: `${longest}x`, bytes: 1 }),
      fetchAnswerTo(200, { url: URL_ON_BUCKET, bytes: 1, extra: true }),
      fetchAnswerTo(200, { url: URL_ON_BUCKET }),
      fetchAnswerTo(200, { url: URL_ON_BUCKET, bytes: 0 }),
      fetchAnswerTo(200, { url: URL_ON_BUCKET, bytes: 1.5 }),
      fetchAnswerTo(200, { url: URL_ON_BUCKET, bytes: '5' }),
      fetchAnswerTo(200, { url: 5, bytes: 5 }),
      fetchAnswerTo(200, [URL_ON_BUCKET, 5]),
    ]);
    const outside = { kind: 'failed', detail: 'the fetch route answered 200 outside its contract' };
    expect(longest).toHaveLength(4_096);
    expect(answers).toEqual([{ kind: 'granted', url: longest, bytes: 1 }, ...Array.from({ length: 8 }, () => outside)]);
  });

  it('refuses an answer over 64 KiB, and takes one of exactly 64 KiB', async () => {
    const padded = (bytes: number): Promise<Response> =>
      Promise.resolve(new Response(`{"error":"x"}${' '.repeat(bytes - 13)}`, { status: 500 }));
    const { cloud: over } = routes(() => padded(65_537));
    const { cloud: at } = routes(() => padded(65_536));
    expect([
      await over.fetch(UPLOAD, 0, new AbortController().signal),
      await at.fetch(UPLOAD, 0, new AbortController().signal),
    ]).toEqual([
      { kind: 'failed', detail: 'an answer over 64 KiB' },
      { kind: 'failed', detail: 'the fetch route answered 500' },
    ]);
  });

  it('posts done with its exact body, and maps 200 to ok and any other answer to a failed line', async () => {
    const statuses = [200, 500];
    const { calls, cloud } = routes(() => json(statuses.shift() ?? 0, {}));
    const answers = [
      await cloud.done(UPLOAD, new AbortController().signal),
      await cloud.done(UPLOAD, new AbortController().signal),
    ];
    expect(answers).toEqual([{ kind: 'ok' }, { kind: 'failed', detail: 'the done route answered 500' }]);
    expect(calls.map((call) => [call.url, call.init.body, call.init.redirect])).toEqual([
      [`${CLOUD}/hosts/uploads/done`, `{"upload":"${UPLOAD}"}`, 'error'],
      [`${CLOUD}/hosts/uploads/done`, `{"upload":"${UPLOAD}"}`, 'error'],
    ]);
  });

  it('answers a redirect refused, a fetch that throws and a host that cannot be read each as a failed line', async () => {
    const { cloud: redirected } = routes(() => Promise.reject(new TypeError('fetch failed')));
    const unread = new HttpsUploadsCloud({
      fetch: () => Promise.reject(new Error('never called')),
      schedule: world().clock.schedule,
      host: () => Promise.reject(new Error('the host is not bound')),
    });
    expect([
      await redirected.fetch(UPLOAD, 0, new AbortController().signal),
      await unread.done(UPLOAD, new AbortController().signal),
    ]).toEqual([
      { kind: 'failed', detail: 'fetch failed' },
      { kind: 'failed', detail: 'the host is not bound' },
    ]);
  });

  it('aborts a route call that has not answered at 30 s on the clock, not a millisecond before', async () => {
    const { w, calls, cloud } = routes(
      (call) =>
        new Promise((_resolve, reject) => {
          call.init.signal?.addEventListener('abort', () => {
            reject(call.init.signal?.reason as Error);
          });
        }),
    );
    let answer: unknown;
    void cloud.fetch(UPLOAD, 0, new AbortController().signal).then((value) => {
      answer = value;
    });
    await w.clock.advance(29_999);
    expect([answer, calls[0]?.init.signal?.aborted]).toEqual([undefined, false]);
    await w.clock.advance(1);
    expect(answer).toEqual({ kind: 'failed', detail: 'no answer within 30 s' });
  });

  it("forwards the caller's abort to the call, then lets it go once the call has answered", async () => {
    const outer = new AbortController();
    const { calls, cloud } = routes(
      (call) =>
        new Promise((resolve, reject) => {
          if (calls.length > 1) {
            resolve(new Response('{}', { status: 200 }));
            return;
          }
          call.init.signal?.addEventListener('abort', () => {
            reject(call.init.signal?.reason as Error);
          });
        }),
    );
    const first = cloud.done(UPLOAD, outer.signal);
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    outer.abort(new Error('the fetch passed its bound'));
    const second = new AbortController();
    const answers = [await first, await cloud.done(UPLOAD, second.signal)];
    second.abort(new Error('late'));
    expect(answers).toEqual([{ kind: 'failed', detail: 'the fetch passed its bound' }, { kind: 'ok' }]);
    expect(calls.map((call) => call.init.signal?.aborted)).toEqual([true, false]);
  });
});

// ---------------------------------------------------------------------------------------------------- the GET

const OBJECT = Buffer.from(Array.from({ length: 200 }, (_, index) => index));

type Serve = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let cert: Buffer;
let port: number;
let serve: Serve = (_req, res) => res.end();
const seen: { path: string; range: string | undefined }[] = [];
const dir = await mkdtemp(join(tmpdir(), 'asha-uploads-cloud-'));

beforeAll(async () => {
  await promisify(execFile)('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    join(dir, 'key.pem'),
    '-out',
    join(dir, 'cert.pem'),
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost',
  ]);
  cert = await readFile(join(dir, 'cert.pem'));
  server = createServer({ key: await readFile(join(dir, 'key.pem')), cert }, (req, res) => {
    seen.push({ path: req.url ?? '', range: req.headers.range });
    serve(req, res);
  });
  port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}, 30_000);

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

interface Got {
  readonly w: World;
  readonly chunks: Buffer[];
  readonly targets: string[];
  readonly outcome: Promise<GetOutcome>;
  readonly controller: AbortController;
}

/** One GET from `from` of the loopback server, `serve` answering it. */
function getWith(answer: Serve, from = 0, sink?: (chunk: Buffer) => void): Got {
  serve = answer;
  seen.length = 0;
  const w = world();
  const chunks: Buffer[] = [];
  const targets: string[] = [];
  const controller = new AbortController();
  const get = new HttpsObjectGet({
    schedule: w.clock.schedule,
    agentFor: (target) => {
      targets.push(target.host);
      return new Agent({ ca: [cert], keepAlive: false });
    },
  });
  const outcome = get.get(
    `https://localhost:${String(port)}/uploads/a/h/${UPLOAD}?X-Amz-Signature=s`,
    from,
    sink ??
      ((chunk) => {
        chunks.push(chunk);
      }),
    controller.signal,
  );
  return { w, chunks, targets, outcome, controller };
}

/** Waits on the real event loop until `done` holds: at most 10 s. */
async function until(done: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > end) throw new Error('waited 10 s');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const ranged =
  (from: number, start = from): Serve =>
  (_req, res) => {
    res.writeHead(206, { 'content-range': `bytes ${String(start)}-199/200` }).end(OBJECT.subarray(from));
  };

describe('the GET of the object (R11, R12)', () => {
  it('reads the whole object from byte 0 with no Range, through the agent asked for its host', async () => {
    const got = getWith((_req, res) => res.writeHead(200).end(OBJECT));
    expect(await got.outcome).toEqual({ kind: 'complete' });
    expect([Buffer.concat(got.chunks).equals(OBJECT), got.targets, seen]).toEqual([
      true,
      [`localhost:${String(port)}`],
      [{ path: `/uploads/a/h/${UPLOAD}?X-Amz-Signature=s`, range: undefined }],
    ]);
  });

  it('resumes from a byte with Range and takes a 206 whose Content-Range starts there', async () => {
    const got = getWith(ranged(120), 120);
    expect(await got.outcome).toEqual({ kind: 'complete' });
    expect([Buffer.concat(got.chunks).equals(OBJECT.subarray(120)), seen.map((each) => each.range)]).toEqual([
      true,
      ['bytes=120-'],
    ]);
  });

  it('drops every answer that is not the object from the byte asked, giving the sink nothing', async () => {
    const outcomes = [
      await getWith(ranged(0)).outcome,
      await getWith((_req, res) => res.writeHead(200).end(OBJECT), 120).outcome,
      await getWith(ranged(120, 50), 120).outcome,
      await getWith((_req, res) => res.writeHead(206).end(OBJECT.subarray(120)), 120).outcome,
      await getWith((_req, res) => res.writeHead(403).end('<Error/>')).outcome,
    ];
    expect(outcomes).toEqual([
      { kind: 'dropped', detail: 'S3 answered 206' },
      { kind: 'dropped', detail: 'S3 answered 200 to a resumed GET' },
      { kind: 'dropped', detail: 'S3 answered a range that does not start at the byte asked' },
      { kind: 'dropped', detail: 'S3 answered a range that does not start at the byte asked' },
      { kind: 'dropped', detail: 'S3 answered 403' },
    ]);
  });

  it('never follows a redirect', async () => {
    const got = getWith((req, res) => {
      if (req.url?.startsWith('/elsewhere') === true) res.writeHead(200).end(OBJECT);
      else res.writeHead(302, { location: `https://localhost:${String(port)}/elsewhere` }).end();
    });
    expect(await got.outcome).toEqual({ kind: 'dropped', detail: 'S3 answered 302' });
    expect([seen.length, got.chunks]).toEqual([1, []]);
  });

  it('ends a try after 60 s on the clock without a byte, not a millisecond before', async () => {
    let settled = false;
    const got = getWith((_req, res) => {
      res.writeHead(200, { 'content-length': '200' });
      res.write(OBJECT.subarray(0, 10));
    });
    void got.outcome.then(() => {
      settled = true;
    });
    await until(() => got.chunks.length === 1);
    await got.w.clock.advance(59_999);
    expect(settled).toBe(false);
    await got.w.clock.advance(1);
    expect(await got.outcome).toEqual({ kind: 'dropped', detail: 'no byte for 60 s' });
    expect(Buffer.concat(got.chunks)).toEqual(OBJECT.subarray(0, 10));
  });

  it('drops a stream that ends before its length', async () => {
    const got = getWith((_req, res) => {
      res.writeHead(200, { 'content-length': '200' });
      res.write(OBJECT.subarray(0, 10), () => res.destroy());
    });
    expect(await got.outcome).toEqual({ kind: 'dropped', detail: 'aborted' });
  });

  it('stops with the sink’s own error when the sink throws, and asks for no more', async () => {
    const reason = new Error('the first bytes are not an image');
    const got = getWith(
      (_req, res) => res.writeHead(200).end(OBJECT),
      0,
      () => {
        throw reason;
      },
    );
    const outcome = await got.outcome;
    expect(outcome).toEqual({ kind: 'stopped', error: reason });
    expect(outcome.kind === 'stopped' && outcome.error).toBe(reason);
  });

  it("drops the GET at the caller's abort", async () => {
    const got = getWith((_req, res) => {
      res.writeHead(200, { 'content-length': '200' });
      res.write(OBJECT.subarray(0, 10));
    });
    await until(() => got.chunks.length === 1);
    got.controller.abort(new Error('the fetch passed its bound'));
    expect(await got.outcome).toEqual({ kind: 'dropped', detail: 'the fetch was ended' });
  });
});
