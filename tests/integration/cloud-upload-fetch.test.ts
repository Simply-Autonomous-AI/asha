// A direct upload fetched over real sockets (the web repository's plan direct-uploads.md, R5, R11, R12, R14, R15, R25;
// A7). The host's own parts — the fetch and done routes' client (uploads-cloud.ts, signed with a real host key), its
// HTTPS GET, the proxy tunnel of upload-proxy.ts, the object opener, the spool on disk and the loopback client of the
// daemon's upload route (channel-control.ts) — against three stand-ins on loopback: the cloud's two routes, which check
// the request signature; the stage's data bucket, an HTTPS server whose name the test's relay-token answer pins (its
// certificate made for that name at the start, trusted by the test's agent alone, which takes the name to loopback); and
// the daemon's `/v1/apps`, `/v1/channel/space` and `/v1/channel/files`. An HTTP proxy that answers CONNECT stands in for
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
import { sseEvent } from '../../src/shared/sse.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { pngOf, sealObject, sha256Of } from '../helpers/upload-seal.js';

const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
const APP = 'image-generation';
const NAME = 'family-photo.png';
const DAEMON_ID = '0123456789abcdef0123456789abcdef';
const S3_ID = 'fedcba9876543210fedcba9876543210';
const UID = 'u7Kq2Zr9';
const KEY = Buffer.alloc(32, 0x37);
const PART_BYTES = 8_388_608;
const CREDENTIAL = 'loopback-credential-for-the-test';
const HOST_TOKEN = 'host-token-for-the-test';
/** Three parts: two of 8 MiB and a short last one. */
const PNG = pngOf(2 * PART_BYTES + 1_000);
const OBJECT = sealObject(KEY, UID, PNG, PART_BYTES);
const SEALED_PART = PART_BYTES + 16;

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
  /** The asked bytes' first `after`, then the connection ends before the rest. */
  | { readonly kind: 'cut'; readonly after: number }
  /** The head, then nothing until the test pushes bytes. */
  | { readonly kind: 'hold' };

/**
 * A resumed GET's `Range`, from a byte to the end. Matches `"bytes=8388624-"`; rejects `"bytes=0-99"`.
 * https://regex101.com/?regex=%5Ebytes%3D(%5Cd%2B)-%24&testString=bytes%3D8388624-
 */
const RANGE = /^bytes=(\d+)-$/;

/** The stage's data bucket: each GET's path and range kept, answered by the next plan. */
class Bucket {
  readonly requests: { method: string; path: string; range: string | null }[] = [];
  readonly plans: BucketPlan[] = [];
  object = OBJECT;
  held: { res: ServerResponse; from: number; sent: number } | undefined;

  handle(req: IncomingMessage, res: ServerResponse): void {
    const range = req.headers.range ?? null;
    this.requests.push({ method: req.method ?? '', path: req.url ?? '', range });
    const plan = this.plans.shift() ?? { kind: 'whole' };
    if (plan.kind === 'status') {
      res.writeHead(plan.status).end('<Error/>');
      return;
    }
    const from = range === null ? 0 : Number(RANGE.exec(range)?.[1] ?? 'NaN');
    const total = this.object.length;
    res.writeHead(range === null ? 200 : 206, {
      'content-length': String(total - from),
      ...(range === null ? {} : { 'content-range': `bytes ${String(from)}-${String(total - 1)}/${String(total)}` }),
    });
    if (plan.kind === 'whole') res.end(this.object.subarray(from));
    else if (plan.kind === 'cut')
      res.write(this.object.subarray(from, from + plan.after), () => {
        res.socket?.end();
      });
    else this.held = { res, from, sent: 0 };
  }

  /** The held GET's next `n` bytes. */
  push(n: number): void {
    const held = this.held;
    if (held === undefined) throw new Error('no GET is held');
    const at = held.from + held.sent;
    held.res.write(this.object.subarray(at, at + n));
    held.sent += n;
  }

  /** The held GET's every byte left, and its end. */
  finish(): void {
    const held = this.held;
    if (held === undefined) throw new Error('no GET is held');
    held.res.end(this.object.subarray(held.from + held.sent));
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

/** The cloud's two routes: each call kept with its signature checked, answered by the next plan. */
class Cloud {
  readonly fetches: { upload: unknown; received: unknown; at: number }[] = [];
  readonly dones: { upload: unknown; at: number }[] = [];
  readonly paths: string[] = [];
  readonly fetchPlans: FetchPlan[] = [];
  readonly donePlans: number[] = [];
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
    const json = JSON.parse(body) as { upload: unknown; received?: unknown };
    const answer = (status: number, value: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    };
    if (path === '/hosts/uploads/done') {
      this.dones.push({ upload: json.upload, at: this.clock().at });
      const status = this.donePlans.shift() ?? 200;
      answer(status, status === 200 ? {} : { error: 'internal' });
      return;
    }
    this.fetches.push({ upload: json.upload, received: json.received, at: this.clock().at });
    const plan = this.fetchPlans.shift() ?? { kind: 'grant' };
    if (plan.kind === 'status') {
      answer(plan.status, plan.body);
      return;
    }
    this.issued += 1;
    const host = plan.kind === 'foreign' ? plan.host : BUCKET;
    const url = `https://${host}/uploads/acct/host/${String(json.upload)}?X-Amz-Expires=120&X-Amz-Signature=secret${String(this.issued)}`;
    answer(200, { url, bytes: state.bucket.object.length });
  }
}

/** The daemon's three routes an upload uses: each posted file kept whole. */
class Daemon {
  readonly posted: { channel: string | null; user: string | null; manifest: unknown; bytes: Buffer }[] = [];
  readonly spaces: string[] = [];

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
    if (url.pathname === '/v1/channel/space') {
      this.spaces.push((JSON.parse((await bodyOf(req)).toString('utf8')) as { channel: string }).channel);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseEvent({ type: 'space_ready' }));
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
    upPartOpen: () => false,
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
        key: KEY.toString('base64'),
        app: APP,
        name: NAME,
        size: PNG.length,
        sha256: sha256Of(PNG),
        partBytes: PART_BYTES,
        ...change,
      });
      if (frame === undefined) throw new Error('the ready did not read');
      up.frame(
        { sid, cal: `cal-${sid}`, role: 'owner', user: 'local-user', relayOn: true },
        frame,
        (answer: AppAnswer) => answers.push({ sid, ...answer }),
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
  // The done route is told just after the fetch ends: waited for here, so it is never heard by the next case.
  await until(
    () => made.up.fetching() === 0 && (state.cloud.fetches.length === 0 || state.cloud.dones.length > 0),
    'every fetch to end and its done to be told',
  );
  // R14, R15 after every case: the spool empty, nothing to Cloud Connect 4's routes or a PUT to the bucket, the
  // signatures good, and no line holding the name, the key or an address.
  expect(readdirSync(made.spool)).toEqual([]);
  expect(state.cloud.paths.every((path) => path === '/hosts/uploads/fetch' || path === '/hosts/uploads/done')).toBe(
    true,
  );
  expect(state.bucket.requests.every((each) => each.method === 'GET')).toBe(true);
  expect(state.cloud.signaturesOk).toBe(true);
  const logged = JSON.stringify(made.logger.entries);
  expect(
    [NAME, KEY.toString('base64'), S3_ID, 'X-Amz-Signature', '/uploads/acct'].filter((text) => logged.includes(text)),
  ).toEqual([]);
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
const answered = (r: Run): number => r.answers.length;

// ---------------------------------------------------------------------------------------------------- the cases

describe('a direct upload fetched from the bucket (A7)', { timeout: 120_000 }, () => {
  it('takes an encrypted 3-part PNG to the daemon once, as its exact plaintext, and tells done once', async () => {
    const r = run();
    r.ready('s1');
    await until(() => answered(r) === 1 && state.cloud.dones.length === 1, 'the answer and done');
    expect(r.answers).toEqual([OK]);
    expect(state.daemon.spaces).toEqual(['app-image-generation']);
    expect(state.daemon.posted).toHaveLength(1);
    expect(state.daemon.posted[0]?.manifest).toEqual([{ name: NAME, size: PNG.length, sha256: sha256Of(PNG) }]);
    expect([state.daemon.posted[0]?.channel, state.daemon.posted[0]?.user]).toEqual([
      'app-image-generation',
      'local-user',
    ]);
    expect(state.daemon.posted[0]?.bytes.equals(PNG)).toBe(true);
    expect(state.cloud.fetches.map((each) => [each.upload, each.received])).toEqual([[S3_ID, 0]]);
    expect(state.cloud.dones.map((each) => each.upload)).toEqual([S3_ID]);
    expect(state.bucket.requests).toEqual([
      { method: 'GET', path: `/uploads/acct/host/${S3_ID}?X-Amz-Expires=120&X-Amz-Signature=secret1`, range: null },
    ]);
    expect(r.logger.entries.filter((each) => each.event === 'cloud.app_upload_s3')).toEqual([
      {
        level: 'info',
        event: 'cloud.app_upload_s3',
        fields: { cal: 'cal-s1', app: APP, size: PNG.length, parts: 3, outcome: 'ok' },
      },
    ]);
  });

  it('resumes a stream cut after part 1 with Range from the received byte, on a new address, after 5 s', async () => {
    const r = run();
    state.bucket.plans.push({ kind: 'cut', after: SEALED_PART });
    r.ready('s1');
    await until(() => state.clock.nextIn() === RETRY_MS[0], 'the first retry to be waiting');
    expect(state.cloud.fetches).toHaveLength(1);
    await state.clock.advance(5_000);
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([OK]);
    expect(state.cloud.fetches.map((each) => [each.received, each.at])).toEqual([
      [0, 0],
      [SEALED_PART, 5_000],
    ]);
    expect(state.bucket.requests.map((each) => [each.path.endsWith('secret2'), each.range])).toEqual([
      [false, null],
      [true, `bytes=${String(SEALED_PART)}-`],
    ]);
    expect(state.daemon.posted.map((each) => each.bytes.equals(PNG))).toEqual([true]);
  });

  it('retries a drop after 5, 30 and 120 s and answers the fourth fetch-failed, telling done', async () => {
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
    await until(() => answered(r) === 1 && state.cloud.dones.length === 1, 'the answer and done');
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'fetch-failed', detail: 'the server could not fetch the image' },
    ]);
    expect(state.cloud.fetches.map((each) => each.at)).toEqual([0, 5_000, 35_000, 155_000]);
    expect(state.bucket.requests).toHaveLength(4);
    expect(state.daemon.posted).toEqual([]);
  });

  it('ends a try after 60 s without a byte, then resumes from the bytes held', async () => {
    const r = run();
    state.bucket.plans.push({ kind: 'hold' });
    r.ready('s1');
    await until(() => state.bucket.held !== undefined, 'the GET to be held');
    state.bucket.push(1_000);
    await until(() => spooled(r) === 1_000, 'the first bytes to be opened into the spool');
    await state.clock.advance(IDLE_MS - 1);
    expect([state.cloud.fetches.length, state.clock.nextIn()]).toEqual([1, 1]);
    await state.clock.advance(1);
    await until(() => state.clock.nextIn() === RETRY_MS[0], 'the retry to be waiting');
    await state.clock.advance(RETRY_MS[0] ?? 0);
    await until(() => answered(r) === 1, 'the answer');
    expect(r.answers).toEqual([OK]);
    expect(state.cloud.fetches.map((each) => [each.received, each.at])).toEqual([
      [0, 0],
      [1_000, 65_000],
    ]);
    expect(state.bucket.requests.map((each) => each.range)).toEqual([null, 'bytes=1000-']);
  });

  it("ends the fetch at its whole bound for the object's bytes, a byte every 50 s notwithstanding", async () => {
    const r = run();
    const bound = fetchBoundMs(OBJECT.length);
    expect([OBJECT.length, bound]).toEqual([16_778_264, 660_000]);
    state.bucket.plans.push({ kind: 'hold' });
    r.ready('s1');
    await until(() => state.bucket.held !== undefined, 'the GET to be held');
    for (let step = 1; step <= 13; step += 1) {
      state.bucket.push(100);
      await until(() => spooled(r) === step * 100, `bytes ${String(step * 100)} to be opened`);
      await state.clock.advance(50_000);
    }
    await state.clock.advance(bound - 650_000 - 1);
    expect(answered(r)).toBe(0);
    await state.clock.advance(1);
    await until(() => answered(r) === 1 && state.cloud.dones.length === 1, 'the answer and done');
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'fetch-failed', detail: 'the server could not fetch the image' },
    ]);
    expect(state.cloud.fetches).toHaveLength(1);
  });

  it('answers a GIF not-an-image once its first part opens, posting nothing, and tells done', async () => {
    const r = run();
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(9_994, 3)]);
    state.bucket.object = sealObject(KEY, UID, gif, PART_BYTES);
    r.ready('s1', { size: gif.length, sha256: sha256Of(gif) });
    await until(() => answered(r) === 1 && state.cloud.dones.length === 1, 'the answer and done');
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

  it('answers a wrong sha256 mismatch, posting nothing, and still tells done', async () => {
    const r = run();
    r.ready('s1', { sha256: 'b'.repeat(64) });
    await until(() => answered(r) === 1 && state.cloud.dones.length === 1, 'the answer and done');
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'mismatch', detail: 'the image did not arrive as it was sent' },
    ]);
    expect([state.daemon.posted, state.daemon.spaces]).toEqual([[], []]);
  });

  it('tells done again after 5 and 30 s when it fails twice', async () => {
    const r = run();
    state.cloud.donePlans.push(500, 500);
    r.ready('s1');
    await until(() => state.cloud.dones.length === 1 && state.clock.nextIn() === 5_000, 'the first done to fail');
    expect(r.answers).toEqual([OK]);
    await state.clock.advance(5_000);
    await until(() => state.cloud.dones.length === 2 && state.clock.nextIn() === 30_000, 'the second done to fail');
    await state.clock.advance(30_000);
    await until(() => state.cloud.dones.length === 3, 'the third done');
    await turns();
    expect(state.cloud.dones.map((each) => each.at)).toEqual([0, 5_000, 35_000]);
    expect(state.clock.nextIn()).toBeUndefined();
  });

  it('refuses an address on another host before any byte, logging both hosts and no path', async () => {
    const r = run();
    state.cloud.fetchPlans.push({ kind: 'foreign', host: 'evil.example.com' });
    r.ready('s1');
    await until(() => answered(r) === 1 && state.cloud.dones.length === 1, 'the answer and done');
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'fetch-failed', detail: 'the server could not fetch the image' },
    ]);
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
    await until(() => answered(r) === 2 && state.cloud.dones.length === 1, 'both answers and done');
    r.ready('s3');
    expect(r.answers).toEqual([OK, { ...OK, sid: 's2' }, { ...OK, sid: 's3' }]);
    expect([state.cloud.fetches.length, state.bucket.requests.length, state.daemon.posted.length]).toEqual([1, 1, 1]);
    expect([r.up.spend('s3', DAEMON_ID), r.up.spend('s1', DAEMON_ID)]).toEqual([true, false]);
  });

  it('answers gone when the fetch route answers 404, and tells done', async () => {
    const r = run();
    state.cloud.fetchPlans.push({ kind: 'status', status: 404, body: { error: 'not_found' } });
    r.ready('s1');
    await until(() => answered(r) === 1 && state.cloud.dones.length === 1, 'the answer and done');
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'gone', detail: 'the upload is no longer held' },
    ]);
    expect([state.bucket.requests, state.daemon.posted]).toEqual([[], []]);
  });

  it("answers mismatch when part 2's tag fails after a valid PNG part 1, posting nothing, and tells done", async () => {
    const r = run();
    const changed = Buffer.from(OBJECT);
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
    state.bucket.object = changed;
    r.ready('s1');
    await until(() => answered(r) === 1 && state.cloud.dones.length === 1, 'the answer and done');
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'mismatch', detail: 'the image did not arrive as it was sent' },
    ]);
    expect([state.daemon.posted, state.daemon.spaces]).toEqual([[], []]);
  });
});

/** The plaintext bytes in the run's one spool file, or 0 before it exists. */
function spooled(r: Run): number {
  const [file] = readdirSync(r.spool);
  return file === undefined ? 0 : statSync(join(r.spool, file)).size;
}
