// A direct upload fetched over real sockets (the web repository's plan direct-uploads.md as amended 2026-12-09,
// `amend-sdk`; R5, R11, R12, R15, R25). The host's own parts — the fetch route's client (uploads-cloud.ts, signed with a
// real host key), its HTTPS GET of the whole object, the proxy tunnel of upload-proxy.ts, the spool on disk and the
// loopback client of the daemon's upload route (channel-control.ts) — against three stand-ins on loopback: the cloud's
// fetch route, which checks the request signature; the stage's data bucket, an HTTPS server whose name the test's relay-token answer pins (its
// certificate made for that name at the start, trusted by the test's agent alone, which takes the name to loopback); and
// the daemon's `/v1/apps` and `/v1/channel/files`. An HTTP proxy that answers CONNECT stands in for
// a network's. Every bound and retry runs on the test's clock; the bytes move on the real event loop, each step waited
// for by what the stand-ins saw. No model, no container, no colima: plain vitest on any machine.

import { execFile } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Agent, createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { DirectUploads, fetchBoundMs, readUpS3, RETRY_MS } from '../../src/daemon/cloud/app-uploads-s3.js';
import type { AppAnswer } from '../../src/daemon/cloud/app-requests.js';
import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { HostSigner } from '../../src/daemon/cloud/client.js';
import { parseGrant } from '../../src/daemon/cloud/relay-api.js';
import { canonicalBytes, newHostKey } from '../../src/daemon/cloud/signature.js';
import { DiskSpool } from '../../src/daemon/cloud/spool.js';
import { proxyFor, ProxyTunnelAgent } from '../../src/daemon/cloud/upload-proxy.js';
import { HttpsObjectGet, HttpsUploadsCloud, IDLE_MS } from '../../src/daemon/cloud/uploads-cloud.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { pngOf, sha256Of } from '../helpers/upload-image.js';

const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
const APP = 'image-generation';
const NAME = 'family-photo.png';
const DAEMON_ID = '0123456789abcdef0123456789abcdef';
const S3_ID = 'fedcba9876543210fedcba9876543210';
const UID = 'u7Kq2Zr9';
const CREDENTIAL = 'loopback-credential-for-the-test';
const HOST_TOKEN = 'host-token-for-the-test';
/** The file the page sent in its one PUT: the object as the bucket holds it. */
const PNG = pngOf(3_000_000);

/** The test's clock: timers run only when the test moves it, in the order they fall due. */
class TestClock {
  at = 0;
  private timers: { at: number; run: () => void; seq: number; live: boolean }[] = [];
  private seq = 0;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    this.seq += 1;
    const timer = { at: this.at + ms, run, seq: this.seq, live: true };
    this.timers.push(timer);
    return () => {
      timer.live = false;
    };
  };

  /** How long until the next timer, or undefined for none. */
  nextIn(): number | undefined {
    const live = this.timers.filter((each) => each.live).map((each) => each.at - this.at);
    return live.length === 0 ? undefined : Math.min(...live);
  }

  async advance(ms: number): Promise<void> {
    const until = this.at + ms;
    const due = this.timers
      .filter((each) => each.live && each.at <= until)
      .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
    if (due === undefined) {
      this.at = until;
      await turns();
      return;
    }
    due.live = false;
    this.at = due.at;
    due.run();
    await turns();
    await this.advance(until - this.at);
  }
}

async function turns(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Waits, on the real event loop, until `done` holds: at most 20 s, then a failure naming `what`. */
async function until(done: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 20_000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`waited 20 s for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function listen(server: Server | HttpsServer): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------------------------------- the stand-ins

type BucketPlan =
  | { readonly kind: 'whole' }
  | { readonly kind: 'status'; readonly status: number }
  /** The object's first `after` bytes, then the connection ends before the rest. */
  | { readonly kind: 'cut'; readonly after: number }
  /** The head, then nothing until the test pushes bytes. */
  | { readonly kind: 'hold' };

/** The stage's data bucket: each GET's path and any `Range` it sent kept, answered by the next plan, always whole. */
class Bucket {
  readonly requests: { method: string; path: string; range: string | null }[] = [];
  readonly plans: BucketPlan[] = [];
  object = PNG;
  held: { res: ServerResponse; sent: number } | undefined;

  handle(req: IncomingMessage, res: ServerResponse): void {
    const range = req.headers.range ?? null;
    this.requests.push({ method: req.method ?? '', path: req.url ?? '', range });
    const plan = this.plans.shift() ?? { kind: 'whole' };
    if (plan.kind === 'status') {
      res.writeHead(plan.status).end('<Error/>');
      return;
    }
    res.writeHead(200, { 'content-length': String(this.object.length) });
    if (plan.kind === 'whole') res.end(this.object);
    else if (plan.kind === 'cut')
      res.write(this.object.subarray(0, plan.after), () => {
        res.socket?.end();
      });
    else this.held = { res, sent: 0 };
  }

  /** The held GET's next `n` bytes. */
  push(n: number): void {
    const held = this.held;
    if (held === undefined) throw new Error('no GET is held');
    held.res.write(this.object.subarray(held.sent, held.sent + n));
    held.sent += n;
  }

  /** The held GET's every byte left, and its end. */
  finish(): void {
    const held = this.held;
    if (held === undefined) throw new Error('no GET is held');
    held.res.end(this.object.subarray(held.sent));
    this.held = undefined;
  }

  drop(): void {
    this.held?.res.destroy();
    this.held = undefined;
  }
}

type FetchPlan =
  | { readonly kind: 'grant' }
  | { readonly kind: 'foreign'; readonly host: string }
  | { readonly kind: 'status'; readonly status: number; readonly body: unknown };

/** The cloud's fetch route: each call's body and time kept with its signature checked, answered by the next plan. */
class Cloud {
  readonly fetches: { body: unknown; at: number }[] = [];
  readonly paths: string[] = [];
  readonly fetchPlans: FetchPlan[] = [];
  signaturesOk = true;
  issued = 0;

  constructor(
    private readonly publicKey: ReturnType<typeof createPublicKey>,
    private readonly clock: () => TestClock,
  ) {}

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? '';
    this.paths.push(path);
    const body = (await bodyOf(req)).toString('utf8');
    const signed = canonicalBytes({
      method: 'POST',
      path,
      rawQuery: '',
      body,
      timestamp: String(req.headers['x-sa-timestamp']),
    });
    const signature = Buffer.from(String(req.headers['x-sa-signature']), 'base64url');
    if (!verify(null, signed, this.publicKey, signature) || req.headers.authorization !== `Bearer ${HOST_TOKEN}`)
      this.signaturesOk = false;
    const json = JSON.parse(body) as { upload: unknown };
    const answer = (status: number, value: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    };
    this.fetches.push({ body: json, at: this.clock().at });
    const plan = this.fetchPlans.shift() ?? { kind: 'grant' };
    if (plan.kind === 'status') {
      answer(plan.status, plan.body);
      return;
    }
    this.issued += 1;
    const host = plan.kind === 'foreign' ? plan.host : BUCKET;
    const url = `https://${host}/connect/acct/hosts/host/uploads/${String(json.upload)}?X-Amz-Expires=120&X-Amz-Signature=secret${String(this.issued)}`;
    answer(200, { url, bytes: state.bucket.object.length });
  }
}

/** The daemon's three routes an upload uses: each posted file kept whole. */
class Daemon {
  readonly posted: { channel: string | null; user: string | null; manifest: unknown; bytes: Buffer }[] = [];

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.authorization !== `Bearer ${CREDENTIAL}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? '', 'http://127.0.0.1');
    if (url.pathname === '/v1/apps') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          contract: { major: 1, minor: 0 },
          capabilities: [],
          version: '0.2.9',
          build: 'b',
          apps: [
            {
              slug: APP,
              title: 'Image Generation',
              summary: 's',
              version: '0.1.0',
              bundle: 'b'.repeat(64),
              contract: { major: 1, minMinor: 0 },
              teams: ['image_generation'],
              state: 'ready',
            },
          ],
        }),
      );
      return;
    }
    const whole = await bodyOf(req);
    const line = whole.indexOf(0x0a);
    this.posted.push({
      channel: url.searchParams.get('channel'),
      user: url.searchParams.get('user'),
      manifest: JSON.parse(whole.subarray(0, line).toString('utf8')),
      bytes: whole.subarray(line + 1),
    });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ upload: DAEMON_ID }));
  }
}

// ---------------------------------------------------------------------------------------------------- the rig

const hostKey = newHostKey();
const dir = mkdtempSync(join(tmpdir(), 'asha-upload-fetch-'));
let cert: Buffer;
let bucketServer: HttpsServer;
let cloudServer: Server;
let daemonServer: Server;
let proxyServer: Server;
let ports: { bucket: number; cloud: number; daemon: number; proxy: number };
const connects: string[] = [];
/** The proxy's tunnels, which a server's own close does not end. */
const tunnels: Socket[] = [];
const state: { clock: TestClock; bucket: Bucket; cloud: Cloud; daemon: Daemon } = {
  clock: new TestClock(),
  bucket: new Bucket(),
  cloud: new Cloud(createPublicKey(hostKey.privateKey), () => state.clock),
  daemon: new Daemon(),
};

/** The bucket host the relay-token answer names: a mint answer of the contract, `uploads` and `bucket` in its body. */
const MINT_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 });

function pinnedBucket(): string | undefined {
  const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const hostId = Buffer.alloc(16, 0x0f).toString('base64url');
  const claims = {
    aud: 'sa-relay',
    rol: 'host',
    acct: 'a1'.repeat(20),
    hst: '0f'.repeat(16),
    stg: 'beta',
    iat: 1,
    exp: 301,
  };
  const publicKey = MINT_KEY.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const parsed = parseGrant(
    {
      token: `${b64({ alg: 'RS256' })}.${b64(claims)}.c2ln`,
      acct: claims.acct,
      hst: claims.hst,
      ocal: 'ca'.repeat(20),
      keys: [{ kid: 'k1', publicKey }],
      hosts: {
        http: 'abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com',
        realtime: 'abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com',
      },
      channels: true,
      uploads: true,
      bucket: BUCKET,
    },
    hostId,
  );
  if (!parsed.ok || !parsed.grant.uploads)
    throw new Error(`the test's mint answer did not read: ${JSON.stringify(parsed)}`);
  return parsed.grant.bucket;
}

/** Node's agent for the bucket's name, its connection taken to the loopback bucket, its certificate trusted here alone. */
class LoopbackBucketAgent extends Agent {
  override createConnection(options: ConnectionOptions): Socket {
    return tlsConnect({ ...options, host: '127.0.0.1', port: ports.bucket, servername: BUCKET, ca: [cert] });
  }
}

interface Run {
  readonly up: DirectUploads;
  readonly logger: RecordingLogger;
  readonly answers: Record<string, unknown>[];
  readonly spool: string;
  ready: (sid: string, change?: Record<string, unknown>) => void;
}

let current: Run | undefined;

function run(env: Readonly<Record<string, string>> = {}): Run {
  state.clock = new TestClock();
  state.bucket = new Bucket();
  state.cloud = new Cloud(createPublicKey(hostKey.privateKey), () => state.clock);
  state.daemon = new Daemon();
  connects.length = 0;
  const logger = new RecordingLogger();
  const answers: Record<string, unknown>[] = [];
  const spool = mkdtempSync(join(dir, 'spool-'));
  const bucket = pinnedBucket();
  const direct = new LoopbackBucketAgent({ keepAlive: false });
  const tunnels = new Map<string, Agent>();
  const up = new DirectUploads({
    logger,
    schedule: state.clock.schedule,
    elapsed: () => state.clock.at,
    control: new LoopbackControl({ port: () => ports.daemon, credential: CREDENTIAL, fetch: globalThis.fetch }),
    spool: new DiskSpool(spool, () => 1e15),
    cloud: new HttpsUploadsCloud({
      fetch: globalThis.fetch,
      schedule: state.clock.schedule,
      host: () =>
        Promise.resolve({
          cloud: `http://127.0.0.1:${String(ports.cloud)}`,
          signer: new HostSigner(hostKey.privateKey, () => Date.now()),
          token: HOST_TOKEN,
        }),
    }),
    get: new HttpsObjectGet({
      schedule: state.clock.schedule,
      // upload-proxy.ts's reading of the environment, with the test's trust of the bucket's certificate.
      agentFor: (target) => {
        const proxy = proxyFor(target, env);
        if (proxy === null) return direct;
        const made = tunnels.get(proxy.href) ?? new ProxyTunnelAgent(proxy, {}, { ca: [cert] });
        tunnels.set(proxy.href, made);
        return made;
      },
    }),
    bucket: () => bucket,
  });
  const made: Run = {
    up,
    logger,
    answers,
    spool,
    ready: (sid, change = {}) => {
      const frame = readUpS3({
        k: 'up_s3',
        uid: UID,
        form: 'ready',
        upload: S3_ID,
        app: APP,
        name: NAME,
        size: PNG.length,
        sha256: sha256Of(PNG),
        ...change,
      });
      if (frame === undefined) throw new Error('the ready did not read');
      up.frame(
        { sid, cal: `cal-${sid}`, role: 'owner', user: 'local-user', relayOn: true },
        frame,
        (answer: AppAnswer) => {
          answers.push({ sid, ...answer });
          return true;
        },
      );
    },
  };
  current = made;
  return made;
}

beforeAll(async () => {
  const keyFile = join(dir, 'bucket.key');
  const certFile = join(dir, 'bucket.crt');
  await promisify(execFile)('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    keyFile,
    '-out',
    certFile,
    '-days',
    '1',
    '-subj',
    `/CN=${BUCKET}`,
    '-addext',
    `subjectAltName=DNS:${BUCKET}`,
  ]);
  cert = readFileSync(certFile);
  bucketServer = createHttpsServer({ key: readFileSync(keyFile), cert }, (req, res) => {
    state.bucket.handle(req, res);
  });
  cloudServer = createServer((req, res) => {
    void state.cloud.handle(req, res);
  });
  daemonServer = createServer((req, res) => {
    void state.daemon.handle(req, res);
  });
  proxyServer = createServer();
  proxyServer.on('connect', (req: IncomingMessage, client: Socket) => {
    connects.push(req.url ?? '');
    tunnels.push(client);
    const upstream = connect(ports.bucket, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  ports = {
    bucket: await listen(bucketServer),
    cloud: await listen(cloudServer),
    daemon: await listen(daemonServer),
    proxy: await listen(proxyServer),
  };
});

afterEach(async () => {
  const made = current;
  if (made === undefined) return;
  state.bucket.drop();
  await until(() => made.up.fetching() === 0, 'every fetch to end');
  // After every case: the spool empty, only the fetch route called with exactly `{upload}` (no done route: the host
  // never deletes the object), every GET whole with no Range and no PUT to the bucket, the signatures good, and no line
  // holding the name or an address.
  expect(readdirSync(made.spool)).toEqual([]);
  expect(state.cloud.paths.every((path) => path === '/hosts/uploads/fetch')).toBe(true);
  expect(state.cloud.fetches.every((each) => JSON.stringify(each.body) === JSON.stringify({ upload: S3_ID }))).toBe(
    true,
  );
  expect(state.bucket.requests.every((each) => each.method === 'GET' && each.range === null)).toBe(true);
  expect(state.cloud.signaturesOk).toBe(true);
  const logged = JSON.stringify(made.logger.entries);
  expect([NAME, S3_ID, 'X-Amz-Signature', 'connect/acct'].filter((text) => logged.includes(text))).toEqual([]);
  current = undefined;
});

afterAll(async () => {
  tunnels.forEach((socket) => socket.destroy());
  await Promise.all(
    [bucketServer, cloudServer, daemonServer, proxyServer].map(
      (server) =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(resolve);
        }),
    ),
  );
  rmSync(dir, { recursive: true, force: true });
});

const OK = { sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME };
const FETCH_FAILED = {
  sid: 's1',
  rid: UID,
  ok: false,
  reason: 'fetch-failed',
  detail: 'the server could not fetch the image',
};
const answered = (r: Run): number => r.answers.length;

/** The run's lines of `event`, each as its fields. */
function lines(r: Run, event: string): Record<string, unknown>[] {
  return r.logger.entries.filter((each) => each.event === event).map((each) => each.fields);
}

/** One try's line: its caller, application, size, try, time and outcome. */
function tried(attempt: number, ms: number, outcome: string, detail?: string): Record<string, unknown> {
  return {
    cal: 'cal-s1',
    app: APP,
    size: PNG.length,
    try: attempt,
    ms,
    outcome,
    ...(detail === undefined ? {} : { detail }),
  };
}

// ---------------------------------------------------------------------------------------------------- the cases

describe('a direct upload fetched whole from the bucket (amend-sdk)', { timeout: 120_000 }, () => {
  it('takes a 3,000,000-byte PNG to the daemon once, as its exact bytes, by one fetch and one GET', async () => {
    const r = run();
    r.ready('s1');
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([OK]);
    expect(state.daemon.posted).toHaveLength(1);
    expect(state.daemon.posted[0]?.manifest).toEqual([{ name: NAME, size: PNG.length, sha256: sha256Of(PNG) }]);
    expect([state.daemon.posted[0]?.channel, state.daemon.posted[0]?.user]).toEqual([
      'app-image-generation',
      'local-user',
    ]);
    expect(state.daemon.posted[0]?.bytes.equals(PNG)).toBe(true);
    expect(state.cloud.fetches).toEqual([{ body: { upload: S3_ID }, at: 0 }]);
    expect(state.bucket.requests).toEqual([
      {
        method: 'GET',
        path: `/connect/acct/hosts/host/uploads/${S3_ID}?X-Amz-Expires=120&X-Amz-Signature=secret1`,
        range: null,
      },
    ]);
    expect([lines(r, 'cloud.app_upload_s3_fetch'), lines(r, 'cloud.app_upload_s3')]).toEqual([
      [tried(1, 0, 'ok')],
      [{ cal: 'cal-s1', app: APP, size: PNG.length, ms: 0, outcome: 'ok' }],
    ]);
  });

  it('fetches a cut stream again whole from byte 0 after 5 s, on a new address into a new spool file', async () => {
    const r = run();
    state.bucket.plans.push({ kind: 'cut', after: 1_000_000 });
    r.ready('s1');
    await until(() => state.clock.nextIn() === RETRY_MS[0], 'the first retry to be waiting');
    expect([state.cloud.fetches.length, readdirSync(r.spool)]).toEqual([1, []]);
    await state.clock.advance(5_000);
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([OK]);
    expect(state.cloud.fetches.map((each) => each.at)).toEqual([0, 5_000]);
    expect(state.bucket.requests.map((each) => [each.path.endsWith('secret2'), each.range])).toEqual([
      [false, null],
      [true, null],
    ]);
    expect(state.daemon.posted.map((each) => each.bytes.equals(PNG))).toEqual([true]);
    expect(lines(r, 'cloud.app_upload_s3_fetch')).toEqual([
      // Node's own word for a response whose connection ended before its content-length.
      tried(1, 0, 'dropped', 'aborted'),
      tried(2, 0, 'ok'),
    ]);
    expect(lines(r, 'cloud.app_upload_s3')).toEqual([
      { cal: 'cal-s1', app: APP, size: PNG.length, ms: 5_000, outcome: 'ok' },
    ]);
  });

  it('retries a failed GET after 5, 30 and 120 s and answers the fourth fetch-failed', async () => {
    const r = run();
    state.bucket.plans.push(...Array.from({ length: 4 }, () => ({ kind: 'status', status: 500 }) as const));
    r.ready('s1');
    for (const [index, wait] of RETRY_MS.entries()) {
      await until(() => state.clock.nextIn() === wait, `retry ${String(index + 1)} to be waiting`);
      await state.clock.advance(wait - 1);
      expect(state.cloud.fetches).toHaveLength(index + 1);
      await state.clock.advance(1);
      await until(() => state.cloud.fetches.length === index + 2, `fetch ${String(index + 2)}`);
    }
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([FETCH_FAILED]);
    expect(state.cloud.fetches.map((each) => each.at)).toEqual([0, 5_000, 35_000, 155_000]);
    expect(state.bucket.requests).toHaveLength(4);
    expect(state.daemon.posted).toEqual([]);
    expect(lines(r, 'cloud.app_upload_s3_fetch')).toEqual(
      [1, 2, 3, 4].map((attempt) => tried(attempt, 0, 'dropped', 'S3 answered 500')),
    );
  });

  it('ends a try after 60 s without a byte, then takes the object whole on a new address', async () => {
    const r = run();
    state.bucket.plans.push({ kind: 'hold' });
    r.ready('s1');
    await until(() => state.bucket.held !== undefined, 'the GET to be held');
    state.bucket.push(1_000);
    await until(() => spooled(r) === 1_000, 'the first bytes to be written to the spool');
    await state.clock.advance(IDLE_MS - 1);
    expect([state.cloud.fetches.length, state.clock.nextIn()]).toEqual([1, 1]);
    await state.clock.advance(1);
    await until(() => state.clock.nextIn() === RETRY_MS[0], 'the retry to be waiting');
    await state.clock.advance(RETRY_MS[0] ?? 0);
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([OK]);
    expect(state.cloud.fetches.map((each) => each.at)).toEqual([0, 65_000]);
    expect(state.bucket.requests.map((each) => each.range)).toEqual([null, null]);
    expect(lines(r, 'cloud.app_upload_s3_fetch')).toEqual([
      tried(1, 60_000, 'dropped', 'no byte for 60 s'),
      tried(2, 0, 'ok'),
    ]);
  });

  it("ends the fetch at its whole bound for the file's bytes, a byte every 50 s notwithstanding", async () => {
    const r = run();
    const bound = fetchBoundMs(PNG.length);
    expect(bound).toBe(600_000);
    state.bucket.plans.push({ kind: 'hold' });
    r.ready('s1');
    await until(() => state.bucket.held !== undefined, 'the GET to be held');
    for (let step = 1; step <= 12; step += 1) {
      state.bucket.push(100);
      await until(() => spooled(r) === step * 100, `bytes ${String(step * 100)} to be written`);
      if (step < 12) await state.clock.advance(50_000);
    }
    await state.clock.advance(bound - 550_000 - 1);
    expect(answered(r)).toBe(0);
    await state.clock.advance(1);
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([FETCH_FAILED]);
    expect(state.cloud.fetches).toHaveLength(1);
    expect(lines(r, 'cloud.app_upload_s3_fetch')).toEqual([tried(1, 600_000, 'dropped', 'the fetch passed its bound')]);
  });

  it('answers a GIF not-an-image at its first bytes, posting nothing', async () => {
    const r = run();
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(9_994, 3)]);
    state.bucket.object = gif;
    r.ready('s1', { size: gif.length, sha256: sha256Of(gif) });
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([
      {
        sid: 's1',
        rid: UID,
        ok: false,
        reason: 'not-an-image',
        detail: 'only a PNG, JPEG or WebP image can be attached',
      },
    ]);
    expect(state.daemon.posted).toEqual([]);
  });

  it('answers a wrong sha256 mismatch, posting nothing', async () => {
    const r = run();
    r.ready('s1', { sha256: 'b'.repeat(64) });
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'mismatch', detail: 'the image did not arrive as it was sent' },
    ]);
    expect(state.daemon.posted).toEqual([]);
  });

  it('answers mismatch for an object whose last byte differs from the file the page named, posting nothing', async () => {
    const r = run();
    const changed = Buffer.from(PNG);
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
    state.bucket.object = changed;
    r.ready('s1');
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'mismatch', detail: 'the image did not arrive as it was sent' },
    ]);
    expect(state.daemon.posted).toEqual([]);
  });

  it('refuses an address on another host before any byte, logging both hosts and no path', async () => {
    const r = run();
    state.cloud.fetchPlans.push({ kind: 'foreign', host: 'evil.example.com' });
    r.ready('s1');
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([FETCH_FAILED]);
    expect(state.bucket.requests).toEqual([]);
    const refused = r.logger.entries.find((each) => each.event === 'cloud.app_upload_s3_refused');
    expect([refused?.level, refused?.fields['code'], refused?.fields['host'], refused?.fields['pinned']]).toEqual([
      'error',
      'not_bucket',
      'evil.example.com',
      BUCKET,
    ]);
  });

  it('fetches the same object through the https_proxy the environment names', async () => {
    const r = run({ https_proxy: `http://127.0.0.1:${String(ports.proxy)}` });
    r.ready('s1');
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([OK]);
    expect(connects).toEqual([`${BUCKET}:443`]);
    expect(state.daemon.posted.map((each) => each.bytes.equals(PNG))).toEqual([true]);
  });

  it('joins a second ready from a new session to the fetch, answers a later one the same id, one fetch and one post in all', async () => {
    const r = run();
    state.bucket.plans.push({ kind: 'hold' });
    r.ready('s1');
    await until(() => state.bucket.held !== undefined, 'the GET to be held');
    r.ready('s2');
    state.bucket.finish();
    await until(() => answered(r) === 2, 'both answers');
    r.ready('s3');
    expect(r.answers).toEqual([OK, { ...OK, sid: 's2' }, { ...OK, sid: 's3' }]);
    expect([state.cloud.fetches.length, state.bucket.requests.length, state.daemon.posted.length]).toEqual([1, 1, 1]);
  });

  it('answers gone when the fetch route answers 404, asking the bucket nothing', async () => {
    const r = run();
    state.cloud.fetchPlans.push({ kind: 'status', status: 404, body: { error: 'not_found' } });
    r.ready('s1');
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'gone', detail: 'the upload is no longer held' },
    ]);
    expect([state.bucket.requests, state.daemon.posted]).toEqual([[], []]);
  });

  // direct-uploads A16 (R16, R17 as amended 2026-12-11): an address after an upload's first counts the file again, so the
  // account's day or the stage's month may refuse it.
  it.each(['upload_limit', 'stage_limit'])(
    'ends an upload whose repeated address is refused 403 %s fetch-failed, after the tries at 5, 30 and 120 s, posting nothing and holding no file',
    async (error) => {
      const r = run();
      state.bucket.plans.push({ kind: 'cut', after: 1_000_000 });
      state.cloud.fetchPlans.push(
        { kind: 'grant' },
        ...Array.from({ length: 3 }, () => ({ kind: 'status', status: 403, body: { error } }) as const),
      );
      r.ready('s1');
      for (const [index, wait] of RETRY_MS.entries()) {
        await until(() => state.clock.nextIn() === wait, `retry ${String(index + 1)} to be waiting`);
        expect([r.answers, readdirSync(r.spool)]).toEqual([[], []]);
        await state.clock.advance(wait);
      }
      await until(() => answered(r) === 1, 'the answer');
      // Nothing more is asked once it has ended.
      await state.clock.advance(600_000);
      expect([r.answers, readdirSync(r.spool), state.daemon.posted]).toEqual([[FETCH_FAILED], [], []]);
      expect(state.cloud.fetches.map((each) => each.at)).toEqual([0, 5_000, 35_000, 155_000]);
      expect(state.bucket.requests).toHaveLength(1);
      expect(lines(r, 'cloud.app_upload_s3_fetch')).toEqual([
        tried(1, 0, 'dropped', 'aborted'),
        ...[2, 3, 4].map((attempt) => tried(attempt, 0, 'dropped', 'the fetch route answered 403')),
      ]);
      expect(lines(r, 'cloud.app_upload_s3')).toEqual([
        { cal: 'cal-s1', app: APP, size: PNG.length, ms: 155_000, outcome: 'fetch-failed' },
      ]);
    },
  );

  it("answers fetch-failed at the route's fetch_limit, and retries its busy as a failed try", async () => {
    const r = run();
    state.cloud.fetchPlans.push(
      { kind: 'status', status: 429, body: { error: 'busy' } },
      { kind: 'status', status: 429, body: { error: 'fetch_limit' } },
    );
    r.ready('s1');
    await until(() => state.clock.nextIn() === RETRY_MS[0], 'the retry to be waiting');
    await state.clock.advance(5_000);
    await until(() => answered(r) === 1, 'the answer');
    expect([r.answers, state.bucket.requests]).toEqual([[FETCH_FAILED], []]);
    expect(lines(r, 'cloud.app_upload_s3_fetch')).toEqual([
      tried(1, 0, 'dropped', 'the fetch route answered 429'),
      tried(2, 0, 'fetch-failed'),
    ]);
  });
});

/** The bytes in the run's one spool file, or 0 before it exists. */
function spooled(r: Run): number {
  const [file] = readdirSync(r.spool);
  return file === undefined ? 0 : statSync(join(r.spool, file)).size;
}
