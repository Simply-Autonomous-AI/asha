// A world for the relay's integration tests of an application with an API (docs/plans/chat.md, Part 2: T8b's calls in
// and T9's who may call): the applications' world (apps-world.ts: a real daemon on a fixture tree holding the test-only
// applications, each member a real `node` process running its image's compiled agent) with its home bound to a stand-in
// cloud on loopback (`/hosts/checkin`, `/hosts/relay-token` with a grants list the test changes, `/hosts/uploads/fetch`),
// its relay's socket opened to a stand-in of the AppSync Event API (loopback-appsync.ts), a stand-in of the stage's
// bucket over TLS, and tabs in the test that do the website's handshake and crypto for the owner and for shared people:
// each rings, checks the host's signed `hello`, derives its session's keys and seals its frames, and reads what the host
// published to it. A tab's API call is the page's `api_req`, and its answer the `api_res` parts and the `api_end` the host
// sent, joined as the page joins them.
//
// Nothing here waits for time: every wait is for an event, a frame published or a line logged, each looked for again
// when one comes and failing, naming what it waited for, if none has come within a bound far past any loopback's. The
// tab's heartbeat is the one timer, the page's own, and it only keeps a session the test holds open.

import { createHash, createPublicKey, createSign, generateKeyPairSync, verify } from 'node:crypto';
import { execFile } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { Agent, createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls';
import { promisify } from 'node:util';

import { AGREEMENT_NUMBER, storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import { bundleIdOf } from '../../src/daemon/apps/index.js';
import type { ContainerSpec } from '../../src/daemon/container-runtime/index.js';
import { AppsFiles } from '../../src/daemon/cloud/apps-settings.js';
import { ChannelFiles } from '../../src/daemon/cloud/channel-settings.js';
import { allowLoopbackCloud } from '../../src/daemon/cloud/client.js';
import { bindingStore, openRelaySocket } from '../../src/daemon/cloud/index.js';
import { hstOfHostId, type Grant } from '../../src/daemon/cloud/relay-api.js';
import {
  directionKeys,
  newHostSessionKey,
  openEnvelope,
  readEnvelope,
  seal,
  transcript,
  type DirectionKeys,
} from '../../src/daemon/cloud/relay-crypto.js';
import { HostFactsFile } from '../../src/daemon/cloud/host-facts.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { isAlive } from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';
import { insideGitTree } from '../../src/shared/paths.js';
import { loginNameToUserId } from '../../src/shared/protocol.js';
import { sharedUserOf } from '../../src/shared/shared-user.js';
import type { BuiltAgents } from './agent-process-build.js';
import { AppsWorld } from './apps-world.js';
import { RecordingLogger, type LogEntry } from './fakes.js';
import { LoopbackAppSync } from './loopback-appsync.js';
import { noisePng } from './real-png.js';
import type { TestApp } from './test-apps.js';

const REPO = join(import.meta.dirname, '..', '..');
const SECOND_MS = 1_000;
const HOUR_SECONDS = 3_600;
const DAY_MS = 86_400_000;
/** A notice's life, as the cloud signs one; a tab token's. */
const NOTICE_SECONDS = 30;
const TAB_TOKEN_SECONDS = 300;
const RSA_BITS = 2048;
/** A `cal` and an account id: 40 lower-case hex characters, made of one byte pair repeated. */
const CAL_PAIRS = 20;
const HOST_ID_BYTES = 16;
const HOST_ID_FILL = 0x2b;
const PICTURE_SIDE = 64;
const PICTURE_SEED = 0x7a11;
const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const HTTP = { ok: 200, unauthorized: 401, notFound: 404 } as const;
/** How a tab's sid is written: 32 hex digits. */
const SID_DIGITS = 32;
const HEX = 16;
/** How much of a cal a shared person's stand-in name keeps. */
const NAME_CAL_CHARS = 4;
/** The most any wait of this file takes before it fails naming what it waited for: far past a loopback's milliseconds. */
const WAIT_MS = 60_000;
/** The tab's heartbeat: well inside the host's 150 s silence bound, as the page's. */
const HEARTBEAT_EVERY_MS = 15_000;

/** This Mac's account as the daemon's user: the owner's user on an application with an API. */
export const LOGIN_USER = loginNameToUserId(userInfo().username);
/** The user stored by `asha --cloud channels`: the owner's on a channel of no application with an API. */
const STORED_USER = 'web-owner';

// The binding and the stage, as infra's mint names them.
const HOST_ID = Buffer.alloc(HOST_ID_BYTES, HOST_ID_FILL).toString('base64url');
const HST = hstOfHostId(HOST_ID);
const ACCT = 'a2'.repeat(CAL_PAIRS);
/** The owner's caller id, the mint's `ocal`. */
const OWNER_CAL = 'ca'.repeat(CAL_PAIRS);
/** Two people the server may be shared with. */
export const SHARED_CAL = 'cb'.repeat(CAL_PAIRS);
export const OTHER_CAL = 'cc'.repeat(CAL_PAIRS);
const RSA = generateKeyPairSync('rsa', { modulusLength: RSA_BITS });
const PEM = RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const HOSTS = {
  http: 'apirights.appsync-api.us-west-2.amazonaws.com',
  realtime: 'apirights.appsync-realtime-api.us-west-2.amazonaws.com',
};
const BELL = `/bell/${ACCT}/${HST}`;
const HOST_KEY = newHostKey();
/** The stage's data bucket, which the stand-in mint pins and the stand-in bucket's certificate names. */
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
/** The upload id the sign route makes, and the picture the stand-in bucket holds under it. */
const S3_UPLOAD = 'abcdef0123456789abcdef0123456789';
const PICTURE = noisePng(PICTURE_SIDE, PICTURE_SIDE, PICTURE_SEED);

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const nowSeconds = (): number => Math.floor(Date.now() / SECOND_MS);

/** A compact JWS signed with the stage's relay key, as the mint signs one. */
function signed(typ: string, claims: Record<string, unknown>): string {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ })}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

/** The person a session's role and `cal` are: the user each is on an application with an API. */
export function apiUserOf(role: 'owner' | 'operator', cal: string): string {
  return role === 'owner' ? LOGIN_USER : sharedUserOf(cal);
}

/**
 * Waits until `check` gives a value, looking again each time `subscribe`'s wake is called; fails naming `what` when none
 * has come within `ms`. The bound is a failure's, never a wait the test relies on.
 */
export function waitFor<T>(
  what: string,
  subscribe: (wake: () => void) => () => void,
  check: () => T | undefined,
  ms = WAIT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let unsubscribe: () => void = () => undefined;
    const timer = setTimeout(() => {
      settle(() => {
        reject(new Error(`no ${what} within ${String(ms)} ms`));
      });
    }, ms);
    const settle = (done: () => void): void => {
      unsubscribe();
      clearTimeout(timer);
      done();
    };
    const look = (): boolean => {
      let found: T | undefined;
      try {
        found = check();
      } catch (error) {
        settle(() => {
          reject(error instanceof Error ? error : new Error(String(error)));
        });
        return true;
      }
      if (found === undefined) return false;
      const value = found;
      settle(() => {
        resolve(value);
      });
      return true;
    };
    if (look()) return;
    unsubscribe = subscribe(() => {
      look();
    });
  });
}

/** The daemon's log, recorded, and told to whoever waits on a line of it. */
export class WaitingLogger extends RecordingLogger {
  private readonly listeners = new Set<() => void>();

  override info(event: string, fields: LogEntry['fields'] = {}): void {
    super.info(event, fields);
    this.tell();
  }

  override warn(event: string, fields: LogEntry['fields'] = {}): void {
    super.warn(event, fields);
    this.tell();
  }

  override error(event: string, fields: LogEntry['fields'] & { readonly error: unknown }): void {
    super.error(event, fields);
    this.tell();
  }

  private tell(): void {
    [...this.listeners].forEach((listener) => {
      listener();
    });
  }

  /** How many lines are logged now: a mark to wait from. */
  mark(): number {
    return this.entries.length;
  }

  /** The lines of `event` logged from `from` on. */
  of(event: string, from = 0): LogEntry['fields'][] {
    return this.entries
      .slice(from)
      .filter((entry) => entry.event === event)
      .map((entry) => entry.fields);
  }

  /** The first line of `event` from `from` on whose fields `matches`, waited for. */
  next(
    event: string,
    matches: (fields: LogEntry['fields']) => boolean = () => true,
    from = 0,
  ): Promise<LogEntry['fields']> {
    return waitFor(
      `a log line ${event}`,
      (wake) => {
        this.listeners.add(wake);
        return () => this.listeners.delete(wake);
      },
      () => this.of(event, from).find(matches),
    );
  }
}

/** The stand-in cloud: infra's host routes the daemon calls, the grants list the mint gives the test's to change. */
class StandInCloud {
  readonly calls: string[] = [];
  /** The people the server is shared with, as the mint lists them. */
  grants: Grant[] = [];
  /** Set once the server is unbound: the mint answers 401 `unbound`. */
  unbound = false;

  private constructor(
    readonly server: Server,
    readonly base: string,
  ) {}

  static async start(): Promise<StandInCloud> {
    const box: { cloud?: StandInCloud } = {};
    const server = createServer((request, response) => {
      present(box.cloud, 'the stand-in cloud').answer(request.method ?? '', request.url ?? '', request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const cloud = new StandInCloud(server, `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    box.cloud = cloud;
    return cloud;
  }

  private answer(
    method: string,
    path: string,
    request: NodeJS.ReadableStream,
    response: import('node:http').ServerResponse,
  ): void {
    this.calls.push(`${method} ${path}`);
    request.resume();
    request.on('end', () => {
      const send = (status: number, body: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };
      if (path === '/hosts/checkin') send(HTTP.ok, { interval: HOUR_SECONDS });
      else if (path === '/hosts/relay-token' && this.unbound) send(HTTP.unauthorized, { error: 'unbound' });
      else if (path === '/hosts/relay-token') send(HTTP.ok, this.token());
      else if (path === '/hosts/uploads/fetch')
        send(HTTP.ok, {
          url: `https://${BUCKET}/connect/acct/hosts/host/uploads/${S3_UPLOAD}?X-Amz-Signature=s`,
          bytes: PICTURE.length,
        });
      else send(HTTP.notFound, { error: 'not_found' });
    });
  }

  private token(): Record<string, unknown> {
    const iat = nowSeconds();
    return {
      token: signed('sa-relay+jwt', {
        aud: 'sa-relay',
        rol: 'host',
        acct: ACCT,
        hst: HST,
        stg: 'beta',
        iat,
        exp: iat + HOUR_SECONDS,
      }),
      acct: ACCT,
      hst: HST,
      ocal: OWNER_CAL,
      keys: [{ kid: 'k1', publicKey: PEM }],
      hosts: HOSTS,
      channels: true,
      artifacts: true,
      uploads: true,
      bucket: BUCKET,
      grants: this.grants,
    };
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

/** The stand-in bucket: a certificate made for the bucket's name, and the picture served whole to each GET. */
class StandInBucket {
  private constructor(
    readonly server: HttpsServer,
    readonly port: number,
    readonly cert: Buffer,
    private readonly dir: string,
  ) {}

  static async start(): Promise<StandInBucket> {
    const dir = await mkdtemp(join(tmpdir(), 'asha-api-rights-bucket-'));
    await promisify(execFile)('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      join(dir, 'bucket.key'),
      '-out',
      join(dir, 'bucket.crt'),
      '-days',
      '1',
      '-subj',
      `/CN=${BUCKET}`,
      '-addext',
      `subjectAltName=DNS:${BUCKET}`,
    ]);
    const cert = await readFile(join(dir, 'bucket.crt'));
    const server = createHttpsServer({ key: await readFile(join(dir, 'bucket.key')), cert }, (_request, response) => {
      response.writeHead(HTTP.ok, { 'content-length': String(PICTURE.length) }).end(PICTURE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return new StandInBucket(server, (server.address() as AddressInfo).port, cert, dir);
  }

  /** Node's agent for the bucket's name, its connection taken to this stand-in, its certificate trusted here alone. */
  agent(): Agent {
    const { port, cert } = this;
    class LoopbackBucketAgent extends Agent {
      override createConnection(options: ConnectionOptions): Socket {
        return tlsConnect({ ...options, host: '127.0.0.1', port, servername: BUCKET, ca: [cert] });
      }
    }
    return new LoopbackBucketAgent({ keepAlive: false });
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
    await rm(this.dir, { recursive: true, force: true });
  }
}

/** An application's API call's frames as the page joins them: its answer's text, or a stream's events, and its end. */
export interface ApiResult {
  readonly status: number | undefined;
  readonly text: string;
  readonly events: readonly { readonly id?: string; readonly type: string; readonly data: unknown }[];
  readonly count: number;
  readonly failure: { readonly code: string; readonly message: string; readonly retryable: boolean } | undefined;
}

/** One `api_req` of a tab: its frames so far, and its end. */
export class ApiCall {
  constructor(
    private readonly tab: RelayTab,
    readonly id: string,
  ) {}

  /** The `api_res` frames of the call so far, in the order of their parts. */
  parts(): Record<string, unknown>[] {
    return this.tab
      .frames()
      .filter((frame) => frame['k'] === 'api_res' && frame['id'] === this.id)
      .toSorted((a, b) => Number(a['part']) - Number(b['part']));
  }

  /** Its events so far: a stream's. */
  events(): ApiResult['events'] {
    return this.parts().flatMap((part) => (part['events'] ?? []) as ApiResult['events']);
  }

  /** Its `api_end`, if it came. */
  ended(): Record<string, unknown> | undefined {
    return this.tab.frames().find((frame) => frame['k'] === 'api_end' && frame['id'] === this.id);
  }

  /** The first event that `matches`, waited for. */
  event(what: string, matches: (event: ApiResult['events'][number]) => boolean): Promise<ApiResult['events'][number]> {
    return this.tab.waitOn(`${what} on call ${this.id}`, () => this.events().find(matches));
  }

  /** The call's whole answer: its end and as many parts as it counts, in any order (design 5.9). */
  done(what = 'its end'): Promise<ApiResult> {
    return this.tab.waitOn(`${what} of call ${this.id}`, () => {
      const end = this.ended();
      const parts = this.parts();
      if (end === undefined || parts.length < Number(end['count'])) return undefined;
      const first = parts[0];
      return {
        status: first === undefined ? undefined : (first['status'] as number | undefined),
        text: parts.map((part) => (typeof part['text'] === 'string' ? part['text'] : '')).join(''),
        events: this.events(),
        count: Number(end['count']),
        failure: end['failure'] as ApiResult['failure'],
      };
    });
  }

  /** The answer's body, read as JSON. */
  async json(): Promise<{ readonly status: number | undefined; readonly body: unknown; readonly result: ApiResult }> {
    const result = await this.done();
    return {
      status: result.status,
      body: result.text === '' ? undefined : (JSON.parse(result.text) as unknown),
      result,
    };
  }

  /** The page's `api_cancel`. */
  cancel(): void {
    this.tab.send({ k: 'api_cancel', id: this.id });
  }
}

/** The tab's end of one session, as the website's console does it, for the owner or a shared person. */
export class RelayTab {
  private readonly key = newHostSessionKey();
  private counter = 0;
  private keys: DirectionKeys | undefined;
  private decoded: Record<string, unknown>[] = [];
  /** Each decoded frame's envelope counter, in the same order: what an `again` names. */
  private counters: number[] = [];
  private seen = 1;
  private calls = 0;
  private heartbeat: NodeJS.Timeout | undefined;
  readonly in: string;
  readonly out: string;

  constructor(
    private readonly appsync: LoopbackAppSync,
    readonly sid: string,
    readonly role: 'owner' | 'operator',
    readonly cal: string,
  ) {
    this.in = `/in/${ACCT}/${HST}/${sid}`;
    this.out = `/out/${ACCT}/${HST}/${sid}`;
  }

  /** The person this session is on an application with an API. */
  get user(): string {
    return apiUserOf(this.role, this.cal);
  }

  /** Waits until `check` gives a value, looked at again each time the stand-in publishes or subscribes. */
  waitOn<T>(what: string, check: () => T | undefined): Promise<T> {
    return waitFor(what, (wake) => this.appsync.onChange(wake), check);
  }

  /** The doorbell's `ring` for this session, signed as the cloud signs a notice. */
  ring(): void {
    const iat = nowSeconds();
    this.appsync.deliver(
      BELL,
      signed('sa-relay-notice+jwt', {
        aud: 'sa-relay-notice',
        stg: 'beta',
        acct: ACCT,
        hst: HST,
        iat,
        exp: iat + NOTICE_SECONDS,
        // A notice's id is 32 hex digits (R38): a ring's is its session's, its first digit made `a`, never an end's.
        jti: `a${this.sid.slice(1)}`,
        knd: 'ring',
        sid: this.sid,
        cal: this.cal,
        srol: this.role,
        tpk: this.key.publicKey.toString('base64url'),
      }),
    );
  }

  /** The ring, the host's `hello` checked against the binding's key, the `open`, and the host's `caps`. */
  async open(): Promise<void> {
    this.ring();
    const first = await this.waitOn(`the hello of ${this.sid}`, () => this.appsync.publishedOn(this.out)[0]);
    const hello = JSON.parse(first) as { st: string; pk: string; sig: string };
    const hostKey = Buffer.from(hello.pk, 'base64url');
    const bytes = transcript({
      stage: 'beta',
      status: hello.st as 'ok' | 'busy',
      role: this.role,
      acct: ACCT,
      hst: HST,
      sid: this.sid,
      cal: this.cal,
      tabKey: this.key.publicKey,
      hostKey,
    });
    if (!verify(null, bytes, createPublicKey(HOST_KEY.privateKey), Buffer.from(hello.sig, 'base64url')))
      throw new Error('the hello is not signed by the binding key');
    if (hello.st !== 'ok') throw new Error(`the hello says ${hello.st}`);
    this.keys = directionKeys(this.key.secretWith(hostKey), bytes);
    // The host may publish its hello before its subscription to the session's channel is made: the open waits for it.
    await this.waitOn(`the host's subscription to ${this.in}`, () =>
      this.appsync.subscribed(this.in) ? true : undefined,
    );
    this.send({ k: 'open', token: this.token() });
    await this.next('caps', (frame) => frame['k'] === 'caps');
    this.heartbeat = setInterval(() => {
      // A session the host has closed takes no more: its heartbeats stop, as a page's do at the host's bye.
      if (this.appsync.subscribed(this.in)) this.send({ k: 'heartbeat', token: this.token() });
      else clearInterval(this.heartbeat);
    }, HEARTBEAT_EVERY_MS);
    this.heartbeat.unref();
  }

  /** A relay token for this tab, as the mint gives one. */
  private token(): string {
    const iat = nowSeconds();
    return signed('sa-relay+jwt', {
      aud: 'sa-relay',
      rol: 'tab',
      acct: ACCT,
      hst: HST,
      stg: 'beta',
      iat,
      exp: iat + TAB_TOKEN_SECONDS,
      sid: this.sid,
      cal: this.cal,
    });
  }

  send(frame: Record<string, unknown>): void {
    const keys = present(this.keys, 'the session keys (open first)');
    const event: unknown = JSON.parse(seal(keys.tabToHost, this.counter, this.in, Buffer.from(JSON.stringify(frame))));
    this.counter += 1;
    this.appsync.deliver(this.in, event);
  }

  /** Every frame the host published after its `hello`, opened, in order. */
  frames(): Record<string, unknown>[] {
    const keys = present(this.keys, 'the session keys (open first)');
    const published = this.appsync.publishedOn(this.out);
    const fresh = published.slice(this.seen).map((event) => {
      const envelope = readEnvelope(JSON.parse(event));
      const plain = envelope === undefined ? undefined : openEnvelope(keys.hostToTab, this.out, envelope);
      return {
        frame: JSON.parse(plain?.toString('utf8') ?? 'null') as Record<string, unknown>,
        counter: envelope?.counter ?? -1,
      };
    });
    this.seen = published.length;
    this.decoded.push(...fresh.map((each) => each.frame));
    this.counters.push(...fresh.map((each) => each.counter));
    return this.decoded;
  }

  /** The envelope counter of the first frame that `matches`: what the page's `again` names for it. */
  counterOf(matches: (frame: Record<string, unknown>) => boolean): number {
    const at = this.frames().findIndex(matches);
    return present(this.counters[at], 'the counter of a frame that matches');
  }

  /** How many envelopes the host has published to this tab, its `hello` and every repeat counted. */
  published(): number {
    return this.appsync.publishedOn(this.out).length;
  }

  /** A mark: how many frames the host has sent so far. */
  mark(): number {
    return this.frames().length;
  }

  /** The first frame from `from` on that `matches`, waited for. */
  next(what: string, matches: (frame: Record<string, unknown>) => boolean, from = 0): Promise<Record<string, unknown>> {
    return this.waitOn(`${what} on ${this.sid}`, () => this.frames().slice(from).find(matches));
  }

  /** One `api_req`, the page's API call: its id is new. */
  api(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    target: string,
    extra: { body?: unknown; after?: string } = {},
  ): ApiCall {
    this.calls += 1;
    const id = `c${String(this.calls)}`;
    this.send({
      k: 'api_req',
      id,
      method,
      target,
      ...(extra.body === undefined ? {} : { body: extra.body }),
      ...(extra.after === undefined ? {} : { after: extra.after }),
    });
    return new ApiCall(this, id);
  }

  /** An `app_req`; its `app_res` is for {@link next} to wait on, where one comes. */
  appReq(rid: string, op: 'state' | 'launch', app: string): void {
    this.send({ k: 'app_req', rid, op, app });
  }

  /** A `ch_action`, then its `ch_reply`. */
  async act(id: number, action: Record<string, unknown>): Promise<Record<string, unknown>> {
    const from = this.mark();
    this.send({ k: 'ch_action', id, ...action });
    return this.next(
      `the ch_reply to action ${String(id)}`,
      (frame) => frame['k'] === 'ch_reply' && frame['id'] === id,
      from,
    );
  }

  /** The page's `bye`: its tab closed. */
  bye(): void {
    this.send({ k: 'bye' });
    this.stop();
  }

  /** Its heartbeats stopped: nothing more is sent. */
  stop(): void {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }
}

/**
 * The Image Generation application in a fixture tree, as an older page knows it: its manifest and a bundle, and no team,
 * so the daemon lists it as an application without an API. It is never launched here.
 */
async function putImageGeneration(root: string): Promise<void> {
  const put = async (path: string, text: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  };
  await mkdir(join(root, 'modules', 'app_image_generation'), { recursive: true });
  await cp(
    join(REPO, 'modules', 'app_image_generation', 'module.json'),
    join(root, 'modules', 'app_image_generation', 'module.json'),
  );
  const page = 'export function mount() {}\n';
  const files = { 'app.js': createHash('sha256').update(page).digest('hex') };
  const bundle = join(root, 'dist', 'apps', 'image-generation');
  await put(join(bundle, 'ui', 'app.js'), page);
  await put(
    join(bundle, 'bundle.json'),
    JSON.stringify({
      slug: 'image-generation',
      version: '0.1.0',
      contract: { major: 1, minMinor: 0 },
      entry: 'app.js',
      id: bundleIdOf(files),
      files,
    }),
  );
}

/** What a test may set at the machine, each as its own command writes it. */
export interface Switches {
  readonly mode: 'on' | 'watch' | 'off';
  readonly apps: boolean;
  readonly sharing: boolean;
}

/** The applications' world bound to a stand-in cloud, its relay live, its tabs the test's. */
export class RelayWorld {
  private readonly tabs: RelayTab[] = [];
  private sids = 0;
  private notices = 0;
  private constructor(
    readonly world: AppsWorld,
    readonly logger: WaitingLogger,
    readonly appsync: LoopbackAppSync,
    readonly cloud: StandInCloud,
    private readonly bucket: StandInBucket,
  ) {}

  /** A world holding `apps` (and Image Generation, when asked), its home bound, its daemon not yet started. */
  static async make(
    agents: BuiltAgents,
    apps: readonly TestApp[],
    options: { readonly imageGeneration?: boolean } = {},
  ): Promise<RelayWorld> {
    allowLoopbackCloud(true);
    const logger = new WaitingLogger();
    const appsync = await LoopbackAppSync.start();
    const cloud = await StandInCloud.start();
    const bucket = await StandInBucket.start();
    const world = await AppsWorld.make(agents, apps, undefined, {
      logger,
      dependencies: {
        // The stage's real-time name, opened on the stand-in instead; the bucket's name taken to the stand-in bucket.
        relaySocket: (url, protocols) =>
          openRelaySocket(url.replace(`wss://${HOSTS.realtime}`, `ws://127.0.0.1:${String(appsync.port)}`), protocols),
        uploadAgent: () => bucket.agent(),
      },
    });
    const made = new RelayWorld(world, logger, appsync, cloud, bucket);
    if (options.imageGeneration === true) await putImageGeneration(world.root);
    await made.bind();
    return made;
  }

  /**
   * A world as {@link make} makes it, shared with `sharedWith`, its daemon started and its relay's first read of the switches
   * logged: until then the website's access is off and every call refused. A world that does not come up is closed, so
   * that its processes and folders are not left to a test that never holds it.
   */
  static async started(
    agents: BuiltAgents,
    apps: readonly TestApp[],
    options: { readonly sharedWith?: readonly string[]; readonly imageGeneration?: boolean } = {},
  ): Promise<RelayWorld> {
    const made = await RelayWorld.make(agents, apps, options);
    try {
      (options.sharedWith ?? [SHARED_CAL]).forEach((cal) => {
        made.share(cal);
      });
      await made.start();
      await made.logger.next('cloud.web_access', (fields) => fields['access'] === 'on');
    } catch (error) {
      await made.close();
      throw error;
    }
    return made;
  }

  private async bind(): Promise<void> {
    const { paths } = this.world;
    await mkdir(paths.home, { recursive: true, mode: PRIVATE_FOLDER });
    await bindingStore(paths, new RecordingLogger(), process.pid, isAlive, insideGitTree).save(
      {
        cloud: this.cloud.base,
        hostId: HOST_ID,
        name: 'api-rights',
        userName: 'api-rights-account',
        tokenExpiresAt: new Date(Date.now() + DAY_MS).toISOString(),
        boundAt: new Date().toISOString(),
      },
      HOST_KEY.privateKey,
      'host.token.api-rights',
    );
    await this.set({ mode: 'on', apps: true, sharing: true });
  }

  /** Writes the switches at the machine as `asha --cloud channels|apps|sharing` write them. */
  async set(switches: Partial<Switches>): Promise<void> {
    const { cloudDir } = this.world.paths;
    if (switches.sharing !== undefined)
      await new RelayFiles(cloudDir).writeSettings({
        hostId: HOST_ID,
        live: true,
        telemetry: false,
        sharing: switches.sharing,
      });
    if (switches.mode !== undefined)
      await new ChannelFiles(cloudDir).write({
        hostId: HOST_ID,
        mode: switches.mode,
        agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: new Date().toISOString(), how: 'terminal' },
        user: STORED_USER,
      });
    if (switches.apps !== undefined) await new AppsFiles(cloudDir).write({ hostId: HOST_ID, on: switches.apps });
  }

  /** Telemetry turned on or off at the machine, as `asha --cloud telemetry on|off` writes it; live and sharing stay on. */
  async setTelemetry(on: boolean): Promise<void> {
    await new RelayFiles(this.world.paths.cloudDir).writeSettings({
      hostId: HOST_ID,
      live: true,
      telemetry: on,
      sharing: true,
    });
  }

  /** The hardware notice agreed (or not) for this binding, as `host-facts.json` holds it after `--login`. */
  async agreeHardware(agreed: boolean): Promise<void> {
    await new HostFactsFile(this.world.paths.cloudDir).recordNotice(HOST_ID, agreed);
  }

  /** `host-facts.json` damaged: a file no command writes. */
  async damageHostFacts(): Promise<void> {
    await writeFile(join(this.world.paths.cloudDir, 'host-facts.json'), '{"hostId": ');
  }

  /** `channels.json` damaged: a file no command writes. */
  async damageChannels(): Promise<void> {
    await writeFile(join(this.world.paths.cloudDir, 'channels.json'), '{"hostId": ');
  }

  /** The server unbound: the binding gone from the home, and the mint answering `unbound` from now on. */
  async unbind(): Promise<void> {
    this.cloud.unbound = true;
    await bindingStore(this.world.paths, new RecordingLogger(), process.pid, isAlive, insideGitTree).remove();
  }

  /** Starts the daemon and waits for its doorbell. */
  async start(): Promise<void> {
    await this.world.start();
    await waitFor(
      'the doorbell subscription',
      (wake) => this.appsync.onChange(wake),
      () => (this.appsync.subscribed(BELL) ? true : undefined),
    );
  }

  /** Shares the server with `cal`, as the website's grant does: the next token the mint gives lists it. */
  share(cal: string): void {
    this.cloud.grants = [
      ...this.cloud.grants.filter((each) => each.cal !== cal),
      { cal, role: 'operator', userName: `person-${cal.slice(0, NAME_CAL_CHARS)}` },
    ];
  }

  /**
   * A share removed or left, as the cloud does it: the grants list no longer names `cal`, and an `end` of its scope is
   * rung on the doorbell.
   */
  unshare(cal: string): void {
    this.cloud.grants = this.cloud.grants.filter((each) => each.cal !== cal);
    this.end({ scp: 'cal', cal });
  }

  /** An `end` notice on the doorbell: the cloud's sign-out (`sid` or `cal`), or of every session (`all`). */
  end(
    scope:
      | { readonly scp: 'all' }
      | { readonly scp: 'cal'; readonly cal: string }
      | { readonly scp: 'sid'; readonly sid: string },
  ): void {
    const iat = nowSeconds();
    this.notices += 1;
    this.appsync.deliver(
      BELL,
      signed('sa-relay-notice+jwt', {
        aud: 'sa-relay-notice',
        stg: 'beta',
        acct: ACCT,
        hst: HST,
        iat,
        exp: iat + NOTICE_SECONDS,
        jti: `e${this.notices.toString(HEX).padStart(SID_DIGITS - 1, '0')}`,
        knd: 'end',
        ...scope,
      }),
    );
  }

  /** A new session, opened: the owner's by default, or that of the person `cal`, who must be shared with for it to open. */
  async tab(role: 'owner' | 'operator' = 'owner', cal = role === 'owner' ? OWNER_CAL : SHARED_CAL): Promise<RelayTab> {
    const tab = this.ring(role, cal);
    await tab.open();
    return tab;
  }

  /** A new session that only rings: for a ring that is never answered. */
  ring(role: 'owner' | 'operator', cal: string): RelayTab {
    this.sids += 1;
    const tab = new RelayTab(this.appsync, this.sids.toString(HEX).padStart(SID_DIGITS, '0'), role, cal);
    this.tabs.push(tab);
    return tab;
  }

  /**
   * Every container's start held until the returned function is called, so a start's prompts stay held while its request
   * has gone on to its stream: an event the test gives, never a time. Held at the container and not at the runtime's
   * ensure, which a start's own check of the application also waits on (a page's request held there has not yet reached
   * the point where the prompt is the daemon's alone, and a closed tab there lets it go, R131).
   */
  holdLaunches(): () => void {
    const gate = Promise.withResolvers<undefined>();
    const { runtime } = this.world;
    const start = runtime.onStart;
    const later = async (spec: ContainerSpec): Promise<void> => {
      await gate.promise;
      start(spec);
    };
    runtime.onStart = (spec) => {
      void later(spec);
    };
    return () => {
      runtime.onStart = start;
      gate.resolve(undefined);
    };
  }

  /**
   * Waits until the daemon holds exactly `count` timers of `ms`: each API call in flight holds one of API_CALL_MAX_MS
   * (its 15 s bound), scheduled as the call is made and cancelled as it ends, so this is the daemon's own count of the
   * calls it has taken, waited for at each change of its timers, never for time.
   */
  async timersOf(ms: number, count: number, what: string): Promise<void> {
    const { timers } = this.world;
    await waitFor(
      what,
      (wake) => timers.onChange(wake),
      () => (timers.pending().filter((each) => each === ms).length === count ? true : undefined),
    );
  }

  /**
   * Every launch held at its wait for the container runtime (`ensureReady`) until `release` is called: a start is then in
   * its launch, which goes on if its caller goes. `reached` settles when the first launch comes to it.
   */
  holdRuntime(): { readonly release: () => void; readonly reached: Promise<undefined> } {
    const gate = Promise.withResolvers<undefined>();
    const reached = Promise.withResolvers<undefined>();
    const { runtime } = this.world;
    runtime.onEnsureReady = () => {
      reached.resolve(undefined);
      return gate.promise;
    };
    return {
      release: () => {
        runtime.onEnsureReady = () => Promise.resolve(undefined);
        gate.resolve(undefined);
      },
      reached: reached.promise,
    };
  }

  /**
   * Every checkpoint's copy held at its end, as the runtime's `afterCopy` allows, until the returned function is called:
   * a change of Counter's or Notes' waits for its checkpoint before it is answered (R12), so its call stays in flight.
   */
  holdCheckpoints(): () => void {
    const gate = Promise.withResolvers<undefined>();
    const { runtime } = this.world;
    runtime.afterCopy = () => gate.promise;
    return () => {
      runtime.afterCopy = () => Promise.resolve(undefined);
      gate.resolve(undefined);
    };
  }

  /**
   * Every container the runtime starts from now writes `line` into its log and exits 1 before it comes online: a start
   * that fails with a line of its own in the log (R135).
   */
  failStarts(line: string): void {
    const { runtime } = this.world;
    const fail = async (spec: ContainerSpec): Promise<void> => {
      await appendFile(spec.logFile, `${line}\n`);
      runtime.exit(spec.name, 1);
    };
    runtime.onStart = (spec) => {
      void fail(spec);
    };
  }

  /**
   * An unsaved input of `user`'s for the member `member` of `team` on `channel`, from a run before this one, as a crash
   * leaves it: the next launch re-sends it (agent-persistence R9; persistence.test.ts's plantedResend).
   */
  async plantResend(
    where: { readonly channel: string; readonly team: string; readonly member: string },
    user: string,
    text: string,
  ): Promise<void> {
    const dir = join(this.world.paths.home, 'state', 'agents', where.channel, where.team, where.member);
    await mkdir(dir, { recursive: true, mode: PRIVATE_FOLDER });
    await writeFile(
      join(dir, 'pending.json'),
      JSON.stringify({
        entries: [
          {
            messageId: 'orig1',
            conversation: 'conv1',
            deliveryId: 'd1',
            daemonStartedAt: '2026-01-01T00:00:00.000Z',
            afterGeneration: 0,
            attempts: 0,
            savedAt: '2026-01-01T00:00:01.000Z',
            kind: 'input',
            user,
            text,
            to: null,
          },
        ],
      }),
      { mode: PRIVATE_FILE },
    );
  }

  /** Leaves nothing behind: the tabs quiet, the world closed, the stand-ins stopped. */
  async close(): Promise<void> {
    this.tabs.forEach((tab) => {
      tab.stop();
    });
    try {
      await this.world.close();
    } finally {
      await this.appsync.stop();
      await this.cloud.close();
      await this.bucket.close();
      allowLoopbackCloud(false);
    }
  }
}
