// A world for the applications' integration test (docs/plans/chat.md, step 12a): a real daemon on a fixture tree holding
// the test-only applications (tests/helpers/test-apps.ts), a container runtime whose containers are real `node` processes
// running the images' compiled agents (tests/helpers/child-process-runtime.ts), a home of its own, and the means to speak
// to the daemon as a page does: an application key from an opening code, the API under `/v1/apps/<slug>/api/`, its streams
// as frames, a prompt that starts the team, the run, the stop. No browser, no model, no Docker; nothing of the real home.
//
// `close()` is what leaves nothing behind: the daemon stopped (its containers drained), every child process gone (killed if
// not), the home's staged files, the tree and the folders removed, and the daemon's port refusing connections. A test that
// fails still closes (its `afterEach`), and a world that cannot close fails there, naming what was left.

import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DaemonDependencies, RunningDaemon } from '../../src/daemon/compose.js';
import { removeStagedTree } from '../../src/daemon/images/index.js';
import type { PortalFolders } from '../../src/daemon/portal/index.js';
import { present } from '../../src/shared/assert-present.js';
import { harnessPaths, type HarnessPaths } from '../../src/shared/paths.js';
import type { StateListResponse } from '../../src/shared/protocol.js';
import { sseEvents } from '../../src/shared/sse.js';
import { startDaemon } from './agreed-daemon.js';
import type { BuiltAgents } from './agent-process-build.js';
import { ChildProcessRuntime } from './child-process-runtime.js';
import {
  FAKE_VM,
  FakeModelServer,
  FakeStore,
  NO_DATASET_HOST,
  REAL_PROCESSES,
  REAL_STATE,
  TEST_LIFETIME,
  fixtureRoot,
} from './daemon-fakes.js';
import { ManualSchedule, RecordingLogger } from './fakes.js';
import { portalStub } from './portal-folders.js';
import { putTestApp, type PutApp, type TestApp } from './test-apps.js';

/** The most any wait of this file takes before it fails naming what it waited for. */
const WAIT_MS = 30_000;
/** How often a wait looks again. */
const POLL_MS = 20;
const HTTP_OK = 200;
/** The daemon's heartbeat and its chat bound in a test, as the other integration tests give them. */
const HEARTBEAT_MS = 1_000;
const CHAT_TIMEOUT_MS = 5_000;
/** How long a probe of a closed port waits for its refusal. */
const PROBE_MS = 2_000;
/** The size of a credential, in bytes, as the daemon makes its own. */
const CREDENTIAL_BYTES = 32;

/** An answer of an application's API: its status and JSON body, and whether the daemon wrote it itself (`asha-failure: 1`). */
export interface Answer {
  readonly status: number;
  readonly body: unknown;
  readonly daemons: boolean;
  readonly headers: Headers;
}

/** One person's application key. */
export interface AppKey {
  readonly secret: string;
  readonly user: string;
}

function timeoutAfter<T>(ms: number, what: string): { readonly bound: Promise<T>; readonly clear: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<T>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`gave up after ${String(ms)} ms waiting for ${what}`));
    }, ms);
  });
  return {
    bound,
    clear: () => {
      clearTimeout(timer);
    },
  };
}

/** `work`, failing with `what` named when it has not settled in `ms`. */
export async function within<T>(work: Promise<T>, what: string, ms = WAIT_MS): Promise<T> {
  const { bound, clear } = timeoutAfter<T>(ms, what);
  try {
    return await Promise.race([work, bound]);
  } finally {
    clear();
  }
}

/** Polls `check` until it returns a value that is not undefined, failing naming `what` after `ms`. */
export async function until<T>(
  what: string,
  check: () => T | undefined | Promise<T | undefined>,
  ms = WAIT_MS,
): Promise<T> {
  const poll = async (): Promise<T> => {
    const found = await check();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    return poll();
  };
  return within(poll(), what, ms);
}

/**
 * An SSE answer read as it comes: every frame, kept, and waits for the one a test wants. `close()` hangs the connection up,
 * as a page that leaves does.
 */
export class Frames {
  readonly status: number;
  readonly headers: Headers;
  readonly frames: unknown[] = [];
  private readonly abort: AbortController;
  private readonly response: Response;
  private ended = false;
  private failure: Error | undefined;
  private reading: Promise<void> = Promise.resolve();

  private constructor(response: Response, abort: AbortController) {
    this.response = response;
    this.abort = abort;
    this.status = response.status;
    this.headers = response.headers;
  }

  /** The frames of `response`, read as they come. */
  static open(response: Response, abort: AbortController): Frames {
    const frames = new Frames(response, abort);
    frames.reading = frames.read();
    return frames;
  }

  private async read(): Promise<void> {
    if (this.response.body === null || this.response.status !== HTTP_OK) {
      this.ended = true;
      return;
    }
    try {
      for await (const frame of sseEvents(this.response.body, () => undefined)) this.frames.push(frame);
    } catch (error) {
      // A hang-up of our own is no failure; any other break of the stream is kept, and a wait for the end says it.
      if (!this.abort.signal.aborted) this.failure = error instanceof Error ? error : new Error('the stream broke');
    } finally {
      this.ended = true;
    }
  }

  /** The body of an answer that is no stream (a refusal's JSON). */
  json(): Promise<unknown> {
    return this.response.json();
  }

  /** The first frame, from the `from`-th on, that `matches`, waited for. */
  async frame(what: string, matches: (frame: unknown) => boolean, from = 0, ms = WAIT_MS): Promise<unknown> {
    return until(
      `${what} (frames so far: ${JSON.stringify(this.frames)})`,
      () => {
        if (this.failure !== undefined) throw new Error(`the stream broke: ${this.failure.message}`);
        const found = this.frames.slice(from).find(matches);
        if (found !== undefined) return found;
        if (this.ended) throw new Error(`the stream ended without ${what}; frames: ${JSON.stringify(this.frames)}`);
        return undefined;
      },
      ms,
    );
  }

  /** The stream's end, waited for. */
  async end(what = 'the stream to end', ms = WAIT_MS): Promise<void> {
    await until(what, () => (this.ended ? true : undefined), ms);
  }

  /** The frames so far whose `type` is `type`. */
  ofType(type: string): Record<string, unknown>[] {
    return this.frames.filter((frame): frame is Record<string, unknown> => isRecord(frame) && frame['type'] === type);
  }

  /** Hangs the connection up and waits for the read to be over. */
  async close(): Promise<void> {
    this.abort.abort();
    await this.reading;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What a world is made with besides its applications: the logger the daemon writes to (one a test can wait on), and the
 * daemon's relay socket and upload agent, for a world whose home is bound to a stand-in cloud (relay-world.ts).
 */
export interface WorldOptions {
  readonly logger?: RecordingLogger;
  readonly dependencies?: Partial<Pick<DaemonDependencies, 'relaySocket' | 'uploadAgent'>>;
}

/** What the daemon is composed with: one daemon at a time on one home, and the same home, tree and runtime across restarts. */
export class AppsWorld {
  readonly home: string;
  readonly root: string;
  readonly paths: HarnessPaths;
  readonly runtime: ChildProcessRuntime;
  readonly apps: ReadonlyMap<TestApp, PutApp>;
  readonly logger: RecordingLogger;
  /**
   * The timers of the running daemon (its keys', calls', held prompts' and streams'), none of which runs by itself: a test
   * runs the ones it means with `timers.fire(ms)`. A daemon that is started has a new set.
   */
  timers = new ManualSchedule();
  /** The relay's credential, given to the daemon: the one that may state another person than this Mac's login. */
  readonly relay = randomBytes(CREDENTIAL_BYTES).toString('hex');
  private daemon: RunningDaemon | undefined;
  private control = '';
  private lastPort: number | undefined;
  private readonly portal: PortalFolders | undefined;
  private readonly open = new Set<Frames>();
  /** What the daemon is given besides the world's own, at every start: a relay's socket and upload agent (relay-world.ts). */
  private readonly extra: Partial<Pick<DaemonDependencies, 'relaySocket' | 'uploadAgent'>>;

  private constructor(
    home: string,
    root: string,
    runtime: ChildProcessRuntime,
    apps: ReadonlyMap<TestApp, PutApp>,
    portal: PortalFolders | undefined,
    options: WorldOptions,
  ) {
    this.logger = options.logger ?? new RecordingLogger();
    this.extra = options.dependencies ?? {};
    this.home = home;
    this.root = root;
    this.paths = harnessPaths({ ASHA_HOME: home });
    this.runtime = runtime;
    this.apps = apps;
    this.portal = portal;
  }

  /**
   * A world holding `apps`, its daemon not yet started. `portal` is the folders of the page's own stylesheet and logo
   * (`builtPortal()`), for a test whose browser loads the page; without it the daemon is given stubs, which a test that
   * never loads a page does not read.
   */
  static async make(
    agents: BuiltAgents,
    apps: readonly TestApp[],
    portal?: PortalFolders,
    options: WorldOptions = {},
  ): Promise<AppsWorld> {
    const root = await fixtureRoot();
    const home = await mkdtemp(join(tmpdir(), 'asha-apps-api-'));
    try {
      const put = new Map<TestApp, PutApp>(
        await Promise.all(apps.map(async (app): Promise<[TestApp, PutApp]> => [app, await putTestApp(root, app)])),
      );
      return new AppsWorld(home, root, await ChildProcessRuntime.make(agents), put, portal, options);
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
      throw error;
    }
  }

  /** The application's own facts. */
  app(app: TestApp): PutApp {
    return present(this.apps.get(app), `the application ${app}`);
  }

  get port(): number {
    return present(this.daemon, 'a started daemon').port;
  }

  get base(): string {
    return `http://127.0.0.1:${String(this.port)}`;
  }

  /** Starts the daemon on the world's home and tree, and waits for its boot work to settle. */
  async start(): Promise<void> {
    if (this.daemon !== undefined) throw new Error('AppsWorld: the daemon is started already');
    this.timers = new ManualSchedule();
    this.daemon = await startDaemon({
      paths: this.paths,
      root: this.root,
      version: '0.0.0-test',
      build: 'test-build-1',
      pid: process.pid,
      logger: this.logger,
      dependencies: {
        ...REAL_PROCESSES,
        datasetHost: NO_DATASET_HOST,
        runtime: this.runtime,
        modelServer: new FakeModelServer('http://127.0.0.1:1'),
        store: new FakeStore(),
        ...REAL_STATE,
        ...FAKE_VM,
        fetch: globalThis.fetch,
        relayCredential: this.relay,
        ...this.extra,
      },
      heartbeatMs: HEARTBEAT_MS,
      chatTimeoutMs: CHAT_TIMEOUT_MS,
      schedule: this.timers.schedule,
      lifetime: TEST_LIFETIME,
      portal: this.portal ?? (await portalStub()),
    });
    this.lastPort = this.daemon.port;
    await this.daemon.bootEnsured;
    this.control = (JSON.parse(await readFile(this.paths.daemonFile, 'utf8')) as { credential: string }).credential;
  }

  /**
   * The daemon's stop, as a person's `asha --stop` ends it: every team drained, then the server. The pages that are open
   * are hung up first, as a test that is over leaves them; with `pagesStay` they stay open and are read through the stop,
   * as a page open at the moment of a person's stop is (`close()` hangs them up after).
   */
  async stop(options: { readonly pagesStay?: true } = {}): Promise<void> {
    const daemon = present(this.daemon, 'a started daemon');
    if (options.pagesStay !== true) {
      await Promise.all([...this.open].map((frames) => frames.close()));
      this.open.clear();
    }
    await daemon.stop();
    this.daemon = undefined;
  }

  /** Stops the daemon and starts a new one on the same home, tree and runtime. */
  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /**
   * Leaves nothing behind: the daemon stopped, every child gone, the staged tree, the tree, the home and the
   * containers' folder removed (the built agents are the test file's own to remove), and the port refusing connections. Throws, naming what was left, after removing all it can.
   */
  async close(): Promise<void> {
    const left: string[] = [];
    try {
      if (this.daemon !== undefined) await this.stop();
    } catch (error) {
      left.push(`the daemon did not stop: ${String(error)}`);
    }
    await Promise.all([...this.open].map((frames) => frames.close()));
    const alive = this.runtime.names.filter((name) => this.runtime.alive(name));
    if (alive.length > 0) left.push(`processes alive: ${alive.join(', ')}`);
    await this.runtime.remove();
    await removeStagedTree(this.home);
    await rm(this.root, { recursive: true, force: true });
    await rm(this.home, { recursive: true, force: true });
    if (this.lastPort !== undefined && (await accepts(this.lastPort)))
      left.push(`port ${String(this.lastPort)} still accepts`);
    if (left.length > 0) throw new Error(`AppsWorld left behind: ${left.join('; ')}`);
  }

  /**
   * Waits until the daemon lists no unsaved delivery of the application's agents (`GET /v1/state`, `pending`). A message
   * stays in that record until a checkpoint that follows its acknowledgement is promoted, and the generation that checkpoint
   * replaced is removed before the record is cleared (src/daemon/state/store.ts, `promote`; persisted.ts, `save`): so what
   * is on the home is then what the daemon means to keep, and a test that reads the home reads it now. Read before that, a
   * file may be there when it is listed and gone, replaced by the next generation, when it is read, and what it held may be
   * in the next one under another name.
   */
  async settled(app: TestApp): Promise<void> {
    const identity = `app-${this.app(app).slug}/`;
    await until(`the daemon to hold no unsaved delivery of ${app}`, async () => {
      const listed = (await (await this.controlFetch('/v1/state')).json()) as StateListResponse;
      return listed.pending.some((entry) => entry.identity.startsWith(identity)) ? undefined : true;
    });
  }

  /** A request with the control credential: `settled` and the state listing of apps-api.test.ts ask `GET /v1/state` with it. */
  controlFetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.control}`, ...(init.headers as Record<string, string> | undefined) },
    });
  }

  /**
   * An application key for `user`, got as a page's shell gets it: an opening code asked for with a credential that may ask
   * for this person (the control credential for this Mac's login, the relay's for another), traded for the key.
   */
  async keyOf(app: TestApp, user?: string): Promise<AppKey> {
    const { slug } = this.app(app);
    const asker = user === undefined ? this.control : this.relay;
    const opened = await fetch(`${this.base}/v1/apps/open`, {
      method: 'POST',
      headers: { authorization: `Bearer ${asker}`, 'content-type': 'application/json' },
      body: JSON.stringify(user === undefined ? { app: slug } : { app: slug, user }),
    });
    const code = ((await opened.json()) as { code?: string }).code;
    if (opened.status !== HTTP_OK || code === undefined)
      throw new Error(`POST /v1/apps/open answered ${String(opened.status)}`);
    const traded = await fetch(`${this.base}/v1/apps/key`, {
      method: 'POST',
      headers: { authorization: `Bearer ${code}` },
    });
    const key = (await traded.json()) as { key?: string; user?: string };
    if (traded.status !== HTTP_OK || key.key === undefined || key.user === undefined)
      throw new Error(`POST /v1/apps/key answered ${String(traded.status)}`);
    return { secret: key.key, user: key.user };
  }

  /** One call of the application's API, as a page's `host.api.request` makes it. */
  async call(
    app: TestApp,
    key: AppKey,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options: { readonly query?: Readonly<Record<string, string>>; readonly body?: unknown } = {},
  ): Promise<Answer> {
    const response = await this.apiFetch(app, key, method, path, options, undefined);
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? undefined : (JSON.parse(text) as unknown),
      daemons: response.headers.get('asha-failure') === '1',
      headers: response.headers,
    };
  }

  /** One stream of the API, opened as a page's `host.api.stream` opens it, from `after` when given. */
  async stream(app: TestApp, key: AppKey, path: string, after?: string): Promise<Frames> {
    const abort = new AbortController();
    const response = await this.apiFetch(
      app,
      key,
      'GET',
      path,
      {},
      after === undefined ? {} : { 'last-event-id': after },
      abort,
    );
    return this.track(Frames.open(response, abort));
  }

  private apiFetch(
    app: TestApp,
    key: AppKey,
    method: string,
    path: string,
    options: { readonly query?: Readonly<Record<string, string>>; readonly body?: unknown },
    extra: Record<string, string> | undefined,
    abort?: AbortController,
  ): Promise<Response> {
    const query = options.query === undefined ? '' : `?${new URLSearchParams(options.query).toString()}`;
    return fetch(`${this.base}/v1/apps/${this.app(app).slug}/api${path}${query}`, {
      method,
      headers: {
        authorization: `Bearer ${key.secret}`,
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(abort === undefined ? {} : { signal: abort.signal }),
    });
  }

  private track(frames: Frames): Frames {
    this.open.add(frames);
    return frames;
  }

  /** A prompt sent as the page's `say` sends it with `start: true`: the conversation's stream, its first frames the start's. */
  async say(
    app: TestApp,
    key: AppKey,
    options: { readonly message: string; readonly key: string; readonly thread?: string; readonly start?: true },
  ): Promise<Frames> {
    const abort = new AbortController();
    const response = await fetch(`${this.base}/v1/conversations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: `app-${this.app(app).slug}`,
        user: key.user,
        message: options.message,
        key: options.key,
        ...(options.thread === undefined ? {} : { thread: options.thread }),
        ...(options.start === undefined ? {} : { start: true }),
      }),
      signal: abort.signal,
    });
    return this.track(Frames.open(response, abort));
  }

  /** `POST /v1/apps/run`: the team started (or found up), the stream read to its end. */
  async run(app: TestApp, key: AppKey): Promise<Frames> {
    const abort = new AbortController();
    const response = await fetch(`${this.base}/v1/apps/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ app: this.app(app).slug }),
      signal: abort.signal,
    });
    const frames = this.track(Frames.open(response, abort));
    await frames.end('the run stream to end');
    return frames;
  }

  /** `POST /v1/channel/stop` for the application's channel: the stop read to its end. */
  async stopTeam(app: TestApp, key: AppKey): Promise<Frames> {
    const abort = new AbortController();
    const response = await fetch(`${this.base}/v1/channel/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ channel: `app-${this.app(app).slug}`, source: 'cli' }),
      signal: abort.signal,
    });
    const frames = this.track(Frames.open(response, abort));
    await frames.end('the stop stream to end');
    return frames;
  }

  /** `GET /v1/channel`: what happens on the application's channel, as the key's person may see it. */
  async watch(app: TestApp, key: AppKey): Promise<Frames> {
    const abort = new AbortController();
    const response = await fetch(`${this.base}/v1/channel?name=app-${this.app(app).slug}`, {
      headers: { authorization: `Bearer ${key.secret}` },
      signal: abort.signal,
    });
    return this.track(Frames.open(response, abort));
  }

  /** `GET /v1/apps/run?app=`: the run as the key's person sees it, with the newest messages. */
  async runState(
    app: TestApp,
    key: AppKey,
  ): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
    const response = await fetch(`${this.base}/v1/apps/run?app=${this.app(app).slug}`, {
      headers: { authorization: `Bearer ${key.secret}` },
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
}

/** Whether something accepts a connection on the loopback's `port`. */
async function accepts(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${String(port)}/`, { signal: AbortSignal.timeout(PROBE_MS) });
    return true;
  } catch {
    return false;
  }
}
