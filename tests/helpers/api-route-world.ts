// The world of the API route's tests (docs/plans/chat.md, steps 7 and 8): the real server on loopback with a fake agent on
// its own stream, an application `chat` that serves an API and `other` that serves none, the keys, a registry of calls
// and the streams over it, on a clock and timers the test holds, and the counts of what is left. Moved out of
// tests/unit/apps-api-route.test.ts so the streams' route tests (tests/unit/apps-api-stream-route.test.ts) share it.

import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';

import { afterEach, expect, vi } from 'vitest';

import { ApiCalls } from '../../src/daemon/apps/api-calls.js';
import { ApiStreams } from '../../src/daemon/apps/api-streams.js';
import { SessionWrites } from '../../src/daemon/apps/session-writes.js';
import { type ApiRouteProps } from '../../src/daemon/apps/api-route.js';
import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { AppKeys, type AppKey } from '../../src/daemon/apps/keys.js';
import { LicenceOffers } from '../../src/daemon/apps/key-routes.js';
import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { type DaemonServerProps } from '../../src/daemon/server.js';
import { present } from '../../src/shared/assert-present.js';
import type { AgentStreamEvent, ApiCallEvent } from '../../src/shared/protocol.js';
import { counterDocument } from './api-documents.js';
import { RecordingLogger } from './fakes.js';
import { serverHarness, type ServerHarness } from './server-harness.js';

/** An arbitrary start for the keys' and the calls' clock, in milliseconds. */
export const START = 1_800_000_000_000;
export const MAIN = 'c'.repeat(64);
export const RELAY = 'e'.repeat(64);
export const AGENT_TOKEN = 'a'.repeat(64);
export const OTHER_AGENT_TOKEN = 'b'.repeat(64);
/** The agent the daemon's own restart of the serving one starts: a token of its own, under the handle it had. */
export const RESTART_TOKEN = 'd'.repeat(64);
export const WRONG = 'f'.repeat(64);
export const LOGIN_USER = 'mac-user';
/** What the design's limits are, written out here and not read from the code. */
export const CALL_MS = 15_000;
export const BODY_MAX = 32_768;
export const PAGE_LIMIT = 8;
export const APP_LIMIT = 32;

/** What a page's path and query carry that no log line, answer or event but the call's own may hold. */
export const SECRET_QUERY = 'q7m-secret-value';
export const SECRET_NAME = 'beans-secret-name';
export const SECRET_ID = 'c-secret-id';

/** The applications the harness knows: `chat` with an API served by its member `chat`, `other` with none. */
function loaded(slug: string, api?: { readonly member: string; readonly major: number }): LoadedApp {
  return {
    application: {
      slug,
      title: slug,
      summary: `The ${slug} application.`,
      entry: 'app.js',
      teams: [`${slug}_team`],
      contract: { major: 1, minMinor: 0 },
      ...(api === undefined ? {} : { api }),
    },
    version: '0.1.0',
    bundle: 'b'.repeat(64),
    intact: true,
  };
}

interface Timer {
  readonly ms: number;
  readonly run: () => void;
  cancelled: boolean;
  ran: boolean;
}

/** What `fetch` of an agent's stream gives a test: its events one by one, and the posts it makes as that agent. */
export interface Agent {
  /** The next event of the stream, or the end of it. */
  next(): Promise<AgentStreamEvent | undefined>;
  /** The next `api_call`, of whatever operation. */
  call(): Promise<ApiCallEvent>;
  /** POST `/agent/v1/api/<id>` as this agent. */
  post(id: string, body: unknown, token?: string): Promise<Response>;
  /** The same, with the body as the text it is on the wire: one a test could not build as a value. */
  postText(id: string, text: string, token?: string): Promise<Response>;
  /** POST `/agent/v1/api/<id>/events` as this agent: a batch of a stream's events (step 8). */
  postEvents(id: string, body: unknown, token?: string): Promise<Response>;
  /** The same, with the body as the text it is on the wire. */
  postEventsText(id: string, text: string, token?: string): Promise<Response>;
  close(): void;
}

export interface World {
  readonly h: ServerHarness;
  /** What the route needs of the daemon, as the server was given it, for a test that calls the route itself. */
  readonly route: ApiRouteProps;
  readonly calls: ApiCalls;
  /** What the registry logged, apart from the server. */
  readonly callsLog: RecordingLogger;
  /**
   * What the daemon says of the application's channel: whether its team has members on it, which handles are members
   * of it now (an agent's connection joins it; its stream's close leaves it, unless its restart is under way), and the
   * handles whose restart is under way, which a close of their stream suspends and does not leave.
   */
  readonly team: { runs: boolean; handles: string[]; restarting: Set<string> };
  readonly timers: Timer[];
  readonly key: { readonly secret: string; readonly key: AppKey };
  readonly keys: AppKeys;
  /** The clock the keys, the registry and the route read, in milliseconds: a test moves it, and no timer runs for it. */
  readonly clock: { now: number };
  /** Opens an agent's stream as `token`, an agent of the application's team named `handle`. */
  open(token?: string, handle?: string, channel?: string): Promise<Agent>;
  /** The agent that serves `chat`, joined and its document answered. */
  serve(token?: string, document?: unknown): Promise<Agent>;
  /** A key of `chat` for `user`. */
  issue(user: string): { readonly secret: string; readonly key: AppKey };
  /** A request to the API as `bearer`. */
  page(path: string, bearer: string | undefined, init?: RequestInit): Promise<Response>;
  /** The server's end listeners on keys not yet told or taken back. */
  listeners(): number;
  waiting(): number;
  fire(): void;
  close(): Promise<void>;
}

export const opened: (() => void)[] = [];
afterEach(() => {
  opened.splice(0).forEach((close) => {
    close();
  });
});

export async function world(
  options: {
    readonly supervisor?: Partial<AgentSupervisor>;
    readonly overrides?: Partial<DaemonServerProps>;
    readonly heartbeatMs?: number;
  } = {},
): Promise<World> {
  let draws = 0;
  const clock = { now: START };
  const keys = new AppKeys({
    now: () => clock.now,
    random: (bytes) => Buffer.alloc(bytes, ++draws),
    setTimer: () => () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  const live = new Set<object>();
  const countedKeys: DaemonServerProps['appKeys'] = {
    openingCode: (slug, user) => keys.openingCode(slug, user),
    trade: (code) => keys.trade(code),
    find: (secret) => keys.find(secret),
    end: (id) => {
      keys.end(id);
    },
    onEnd: (id, fn) => {
      const listener = {};
      live.add(listener);
      const off = keys.onEnd(id, () => {
        live.delete(listener);
        fn();
      });
      return () => {
        live.delete(listener);
        off();
      };
    },
  };
  const timers: Timer[] = [];
  const team = { runs: false, handles: [] as string[], restarting: new Set<string>() };
  const callsLog = new RecordingLogger();
  let drawn = 0;
  const calls = new ApiCalls({
    now: () => clock.now,
    random: (bytes) => Buffer.alloc(bytes, ++drawn),
    setTimer: (ms, run) => {
      const timer: Timer = { ms, run, cancelled: false, ran: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    teamRuns: () => team.runs,
    // The channel of `chat` holds `team.handles`; another application's holds none; a handle is `<member>-<n>`.
    memberHandles: (slug, member) =>
      slug === 'chat' ? team.handles.filter((handle) => handle.startsWith(`${member}-`)) : [],
    logger: callsLog,
  });
  const apiStreams = new ApiStreams({ calls, logger: callsLog });
  // One for the server and the route a test calls itself, the test's own when it gives one.
  const sessionWrites = options.overrides?.sessionWrites ?? new SessionWrites();
  const apps = new Map([
    ['chat', loaded('chat', { member: 'chat', major: 1 })],
    ['other', loaded('other')],
  ]);
  const agents = new Map<string, { handle: string; channel: string }>();
  const connect = vi.fn((token: string) => {
    const agent = present(agents.get(token), 'the agent the test opened');
    // It joins its channel, or rejoins the handle its restart suspended.
    if (!team.handles.includes(agent.handle)) team.handles.push(agent.handle);
    return {
      ...agent,
      tools: [],
      recipe: { prompt: 'You serve.' },
      guidance: [],
      modules: [],
    } as unknown as ReturnType<AgentSupervisor['connect']>;
  });
  const h = await serverHarness(
    {
      isAgentToken: (token) => token === AGENT_TOKEN || token === OTHER_AGENT_TOKEN || token === RESTART_TOKEN,
      connect,
      // Its stream has closed: it leaves its channel, or stays on it suspended when its restart is under way.
      disconnect: (token: string) => {
        const handle = agents.get(token)?.handle;
        if (handle !== undefined && !team.restarting.has(handle))
          team.handles = team.handles.filter((h) => h !== handle);
      },
      boundsFor: () => ({ bytes: 1, entries: 1, fileBytes: 1, returnMs: 1 }),
      ...options.supervisor,
    },
    {
      credential: MAIN,
      relayCredential: RELAY,
      loginUser: LOGIN_USER,
      appKeys: countedKeys,
      licenceOffers: new LicenceOffers(keys),
      apps: { file: () => undefined, get: (slug) => apps.get(slug) },
      apiCalls: calls,
      apiStreams,
      heartbeatMs: options.heartbeatMs ?? 600_000,
      sessionWrites,
      ...options.overrides,
    },
  );
  const open = async (token = AGENT_TOKEN, handle = 'chat-1', channel = 'app-chat'): Promise<Agent> => {
    agents.set(token, { handle, channel });
    const controller = new AbortController();
    opened.push(() => {
      controller.abort();
    });
    const response = await fetch(`${h.base}/agent/v1/channel?name=chat`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    const reader = present(response.body, 'the agent stream').getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    const next = async (): Promise<AgentStreamEvent | undefined> => {
      for (;;) {
        const newline = buffered.indexOf('\n');
        if (newline >= 0) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          return JSON.parse(line) as AgentStreamEvent;
        }
        // A stream the test closed ends its read with the abort: that is the end of the stream here.
        const read = await reader.read().then(
          (result) => result,
          () => ({ done: true as const, value: undefined }),
        );
        if (read.done) return undefined;
        buffered += decoder.decode(read.value as Uint8Array, { stream: true });
      }
    };
    return {
      next,
      call: async () => {
        for (;;) {
          const event = await next();
          if (event === undefined) throw new Error('the stream ended before an api_call');
          if (event.type === 'api_call') return event;
        }
      },
      post: (id, body, as = token) =>
        fetch(`${h.base}/agent/v1/api/${id}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      postEvents: (id, body, as = token) =>
        fetch(`${h.base}/agent/v1/api/${id}/events`, {
          method: 'POST',
          headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      postEventsText: (id, text, as = token) =>
        fetch(`${h.base}/agent/v1/api/${id}/events`, {
          method: 'POST',
          headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json' },
          body: text,
        }),
      postText: (id, text, as = token) =>
        fetch(`${h.base}/agent/v1/api/${id}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json' },
          body: text,
        }),
      close: () => {
        controller.abort();
      },
    };
  };
  const serve = async (token = AGENT_TOKEN, document: unknown = counterDocument()): Promise<Agent> => {
    const agent = await open(token);
    const ask = await agent.call();
    expect(ask.operation).toBe('openapi');
    expect((await agent.post(ask.id, { status: 200, body: document }, token)).status).toBe(200);
    return agent;
  };
  const issue = (user: string): { readonly secret: string; readonly key: AppKey } =>
    present(keys.trade(keys.openingCode('chat', user)), 'the key of the test');
  return {
    h,
    route: {
      apps: { get: (slug) => apps.get(slug) },
      appKeys: countedKeys,
      apiCalls: calls,
      apiStreams,
      heartbeatMs: options.heartbeatMs ?? 600_000,
      webAccess: () => 'on',
      sessionWrites,
      logger: h.logger,
      // No secret: a local key's answers pass as they are whatever this holds (chat part 2, T7).
      secrets: () => [],
    },
    calls,
    callsLog,
    team,
    timers,
    key: issue('olga'),
    keys,
    clock,
    open,
    serve,
    issue,
    page: (path, bearer, init = {}) =>
      fetch(`${h.base}${path}`, {
        ...init,
        headers: {
          ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
          ...(init.headers as Record<string, string> | undefined),
        },
      }),
    listeners: () => live.size,
    waiting: () => timers.filter((each) => !each.cancelled && !each.ran).length,
    fire: () => {
      timers
        .filter((each) => !each.cancelled && !each.ran)
        .forEach((timer) => {
          timer.ran = true;
          timer.run();
        });
    },
    close: () => h.close(),
  };
}

export const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

export async function failureOf(response: Response): Promise<{ readonly status: number; readonly body: unknown }> {
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : (JSON.parse(text) as unknown) };
}

export const COUNTER = { id: 'c1', name: 'beans', count: 0 };

/** Nothing of any call, timer or listener is left. */
export async function expectNothingLeft(w: World): Promise<void> {
  await vi.waitFor(() => {
    expect(w.calls.counts().calls).toBe(0);
  });
  expect(w.listeners()).toBe(0);
  expect(w.waiting()).toBe(0);
}

/** A request whose body the test sends in parts, over a connection of its own: what `fetch` cannot be made to leave half sent. */
export interface SlowPost {
  /** The answer, once there is one; it rejects if the connection went before it. */
  readonly response: Promise<{
    readonly status: number;
    readonly headers: IncomingHttpHeaders;
    readonly body: unknown;
  }>;
  /** Sends the rest of the body, and ends it. A server that answered already and closed is no error of the test's. */
  finish(rest: string): void;
  /** The client goes away with the body half sent. */
  hangUp(): void;
}

export function slowPost(w: World, path: string, bearer: string, first: string): SlowPost {
  const url = new URL(w.h.base);
  const request = httpRequest({
    host: url.hostname,
    port: Number(url.port),
    method: 'POST',
    path,
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
  });
  const response = new Promise<Awaited<SlowPost['response']>>((resolve, reject) => {
    request.on('response', (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: incoming.statusCode ?? 0,
          headers: incoming.headers,
          body: text === '' ? undefined : (JSON.parse(text) as unknown),
        });
      });
    });
    request.on('error', reject);
  });
  // A hang-up of the test's own is no failure of anything else: whoever awaits `response` is told.
  response.catch(() => undefined);
  request.write(first);
  opened.push(() => {
    request.destroy();
  });
  return {
    response,
    finish: (rest) => {
      request.end(rest);
    },
    hangUp: () => {
      request.destroy();
    },
  };
}

/** What the server logged of each call, by status. */
export function callStatuses(w: World): unknown[] {
  return w.h.logger.entries.filter((entry) => entry.event === 'api.call').map((entry) => entry.fields['status']);
}
