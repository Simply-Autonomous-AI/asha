// What the daemon's own routes write to a page, captured over a real socket, for tests/fixtures/app-shell/host-event-vectors.json
// (chat step 12a, T12a). Two worlds: the answers and streams of an application's API (`/v1/apps/chat/api/...`, docs/plans/chat.md
// steps 7 to 9, R36, R40) from the real server of tests/helpers/api-route-world.ts with an agent that is a test's own,
// `counterDocument` as its API; and the run, the launch, the channel's watch and a conversation's first events of an application
// `chat` (steps 5 and 9, R59, R60) from the real server of tests/helpers/server-harness.ts, its channel `app-chat` and its
// `AppRuns` made as tests/unit/apps-run.test.ts makes them. Each capture is one request and what came back, whole or its first
// events: its status, whether the daemon marked it as its own failure (`asha-failure: 1`, R40), its content type and its body's
// bytes. The vectors file holds those bytes (an answer's JSON, a stream's frames) and says by name which capture each came from;
// tests/unit/host-vector-file.test.ts runs the captures again and compares, so that the file cannot say what the daemon no
// longer writes.

import { randomBytes } from 'node:crypto';

import { vi } from 'vitest';

import { ChannelStopFailed, type AgentSupervisor } from '../../src/daemon/agents/index.js';
import { AppsServer, type LoadedApp } from '../../src/daemon/apps/index.js';
import { AppKeys } from '../../src/daemon/apps/keys.js';
import { LicenceOffers } from '../../src/daemon/apps/key-routes.js';
import { AppRuns, type TeamRoster } from '../../src/daemon/apps/run.js';
import { timerSchedule } from '../../src/daemon/refusal-log/index.js';
import type { DaemonServerProps } from '../../src/daemon/server.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes, type AgreementOffer, type LaunchEvent } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { COUNTER, world, type Agent, type World } from './api-route-world.js';
import type { Captured, Sent } from './host-vector-file.js';
import { serverHarness, type ServerHarness } from './server-harness.js';

export type { Captured };

const COUNTERS = '/v1/apps/chat/api/counters';
const ONE_COUNTER = `${COUNTERS}/c1`;
const CHANGES = '/v1/apps/chat/api/changes';
const OPENAPI = '/v1/apps/chat/api/openapi.json';
/** A page's calls at once (design 5.9) and its streams at once (R37): the next of each is `busy`. */
const PAGE_CALLS = 8;
const PAGE_STREAMS = 2;
/** One byte over the 32,768 a request body may hold. */
const TOO_LARGE = 'x'.repeat(32_769);
/** The statuses an application answers with, and the daemon's own that the captures run into. */
const OK = 200;
const CREATED = 201;
const BAD_REQUEST = 400;
const REDIRECT = 302;
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const TOO_MANY = 429;
const SERVER_ERROR = 500;
const UNAVAILABLE = 503;
/** What the captured agents answer a stream with: a wait they ask, and one past the minute the daemon hands on. */
const WAIT_MS = 5_000;
const LONG_WAIT_MS = 90_000;
const LIMIT = 2;
const COUNT = 3;

/** `each` run `n` times, one after the other. */
const sequence = (n: number, each: () => Promise<unknown>): Promise<unknown> =>
  Array.from({ length: n }).reduce<Promise<unknown>>(async (done) => {
    await done;
    await each();
  }, Promise.resolve());

/** A request as the page sent it, in the form a server step of the file expects it. */
function sentOf(path: string, init?: RequestInit): Sent {
  const after = new Headers(init?.headers).get('last-event-id');
  const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  return {
    method: init?.method ?? 'GET',
    target: path,
    ...(after === null ? {} : { after }),
    ...(body === undefined ? {} : { body: body as Sent['body'] }),
  };
}

/** What `response` wrote, whole, to the request `path` and `init` (the page's own). */
async function seen(response: Response, path: string, init?: RequestInit): Promise<Captured> {
  return {
    status: response.status,
    failure: response.headers.get('asha-failure') === '1',
    contentType: response.headers.get('content-type'),
    text: await response.text(),
    request: sentOf(path, init),
  };
}

/** A world with its agent serving, and `fn` run in it; the world closed after. */
async function serving<T>(fn: (w: World, agent: Agent) => Promise<T>): Promise<T> {
  const w = await world();
  try {
    return await fn(w, await w.serve());
  } finally {
    await w.close();
  }
}

/** One call, answered by the agent with `answer`: what the page was given. */
function answered(path: string, answer: unknown, init?: RequestInit): Promise<Captured> {
  return serving(async (w, agent) => {
    const pending = w.page(path, w.key.secret, init);
    const call = await agent.call();
    await agent.post(call.id, answer);
    return seen(await pending, path, init);
  });
}

/** One request the daemon refuses itself, the agent serving and sent nothing. */
function refused(path: string, init?: RequestInit, bearer?: (w: World) => string): Promise<Captured> {
  return serving(async (w) =>
    seen(await w.page(path, bearer === undefined ? w.key.secret : bearer(w), init), path, init),
  );
}

/** A stream opened, `scenario` run once the agent has its call, and what the page read to the stream's end. */
function streamed(
  scenario: (w: World, agent: Agent, id: string) => Promise<void>,
  bearer?: (w: World) => string,
  init?: RequestInit,
): Promise<Captured> {
  return serving(async (w, agent) => {
    const response = await w.page(CHANGES, bearer === undefined ? w.key.secret : bearer(w), init);
    const call = await agent.call();
    await scenario(w, agent, call.id);
    return seen(response, CHANGES, init);
  });
}

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** A stream's batch of events at `at`, and the agent's end. */
const FRAMES = {
  events: [
    { at: 'feed-7.42', event: { kind: 'created', id: 'c1' } },
    { at: 'feed-8.1', reset: true },
    { at: 'feed-8.2', event: { kind: 'changed', id: 'c1' } },
  ],
};

/** The captures, by the name the vectors file gives them. */
const API_CAPTURES: Readonly<Record<string, () => Promise<Captured>>> = {
  // An application's own answers: whatever their status, never marked.
  'list-200': () =>
    answered(`${COUNTERS}?limit=${String(LIMIT)}`, {
      status: OK,
      body: { counters: [{ id: 'c1', name: 'beans', count: COUNT }] },
    }),
  'create-201': () => answered(COUNTERS, { status: CREATED, body: COUNTER }, post({ name: 'beans' })),
  'own-401': () => answered(ONE_COUNTER, { status: UNAUTHORIZED, body: { error: 'sign in to the store first' } }),
  'own-403': () => answered(ONE_COUNTER, { status: FORBIDDEN, body: { error: 'not your counter' } }),
  'own-404': () => answered(ONE_COUNTER, { status: NOT_FOUND, body: { error: 'no counter c1' } }),
  'own-500': () => answered(ONE_COUNTER, { status: SERVER_ERROR, body: { error: 'the store is down' } }),
  'own-empty-200': () => answered('/v1/apps/chat/api/ping', { status: OK }),
  'own-empty-200-post': () => answered(COUNTERS, { status: OK }, post({ name: 'beans' })),
  'own-429': () => answered(ONE_COUNTER, { status: TOO_MANY, body: { error: 'slow down' } }),
  // The daemon's own failures: marked, and in design 5.11's form.
  openapi: () => serving(async (w) => seen(await w.page(OPENAPI, w.key.secret), OPENAPI)),
  'unknown-operation': () => refused('/v1/apps/chat/api/nothing'),
  'bad-request': () => refused(`${COUNTERS}?limit=0`),
  'too-large': () => refused(COUNTERS, post({ name: TOO_LARGE })),
  'not-running': async () => {
    const w = await world();
    try {
      return await seen(await w.page(ONE_COUNTER, w.key.secret), ONE_COUNTER);
    } finally {
      await w.close();
    }
  },
  'key-ended': () =>
    serving(async (w) => {
      w.keys.end(w.key.key.id);
      return seen(await w.page(ONE_COUNTER, w.key.secret), ONE_COUNTER);
    }),
  'busy-ninth': () =>
    serving(async (w, agent) => {
      const held = Array.from({ length: PAGE_CALLS }, () => w.page(ONE_COUNTER, w.key.secret));
      await sequence(PAGE_CALLS, () => agent.call());
      const ninth = await seen(await w.page(ONE_COUNTER, w.key.secret), ONE_COUNTER);
      agent.close();
      await Promise.all(held);
      return ninth;
    }),
  'timeout-15s': () =>
    serving(async (w, agent) => {
      const pending = w.page(ONE_COUNTER, w.key.secret);
      await agent.call();
      w.fire();
      return seen(await pending, ONE_COUNTER);
    }),
  'agent-left': () =>
    serving(async (w, agent) => {
      const pending = w.page(ONE_COUNTER, w.key.secret);
      await agent.call();
      agent.close();
      return seen(await pending, ONE_COUNTER);
    }),
  'answer-refused': () => answered(ONE_COUNTER, { status: REDIRECT, body: COUNTER }),
  // A stream: 200 text/event-stream, a frame for each event and each reset, one last end.
  'stream-frames': () =>
    streamed(async (_w, agent, id) => {
      await agent.postEvents(id, FRAMES);
      await agent.postEvents(id, { events: [], end: true });
    }),
  'stream-empty-end': () =>
    streamed(async (_w, agent, id) => {
      await agent.postEvents(id, { events: [], end: true });
    }),
  'stream-failure-not-found': () =>
    streamed(async (_w, agent, id) => {
      await agent.post(id, {
        status: NOT_FOUND,
        body: { code: 'not_found', message: 'no such chat', retryable: false },
      });
    }),
  'stream-failure-retryable': () =>
    streamed(async (_w, agent, id) => {
      await agent.postEvents(id, { events: [{ at: 'feed-9.1', event: { kind: 'created', id: 'c2' } }] });
      await agent.post(id, {
        status: UNAVAILABLE,
        body: { code: 'warming_up', message: 'the store is loading', retryable: true, retryAfterMs: WAIT_MS },
      });
    }),
  'stream-failure-long-wait': () =>
    streamed(async (_w, agent, id) => {
      await agent.post(id, {
        status: UNAVAILABLE,
        body: { code: 'warming_up', message: 'the store is loading', retryable: true, retryAfterMs: LONG_WAIT_MS },
      });
    }),
  'stream-key-ended': () =>
    streamed(async (w, agent, id) => {
      await agent.postEvents(id, { events: [{ at: 'feed-9.1', event: { kind: 'created', id: 'c2' } }] });
      w.keys.end(w.key.key.id);
      await Promise.resolve(id);
    }),
  'stream-agent-left': () =>
    streamed(async (_w, agent, id) => {
      await agent.postEvents(id, { events: [{ at: 'feed-9.1', event: { kind: 'created', id: 'c2' } }] });
      agent.close();
      await Promise.resolve(id);
    }),
  'stream-third-busy': () =>
    serving(async (w, agent) => {
      await sequence(PAGE_STREAMS, async () => {
        await w.page(CHANGES, w.key.secret);
        await agent.call();
      });
      return seen(await w.page(CHANGES, w.key.secret), CHANGES);
    }),
  // A position the agent does not know: the daemon passes the agent's refusal on, marked.
  'stream-position-refused': () =>
    streamed(
      async (_w, agent, id) => {
        await agent.post(id, {
          status: BAD_REQUEST,
          body: { code: 'bad_request', message: 'no position feed-1 in the feed', retryable: false },
        });
      },
      undefined,
      { headers: { 'last-event-id': 'feed-1' } },
    ),
  'stream-not-running': async () => {
    const w = await world();
    try {
      return await seen(await w.page(CHANGES, w.key.secret), CHANGES);
    } finally {
      await w.close();
    }
  },
};

// ------------------------------------------------------------------------------------------------------ the run and the channel

/** A fixed time for what the channel stamps: nothing of a capture depends on the clock. */
const NOW = '2026-12-01T09:00:00.000Z';
const CHANNEL = 'app-chat';
const HEX = 64;
const DELIVERY_MS = 60_000;
/** What a launch that needs a licence the person has not agreed to offers: one licence with one model, and one pack's notice. */
const AGREEMENT: AgreementOffer = {
  licences: [
    {
      id: 'apache-2.0',
      models: [{ id: 'chat-model', source: 'https://example.org/licences/chat-model', fingerprint: 'e'.repeat(HEX) }],
    },
  ],
  notices: [
    {
      pack: 'image_generation',
      text: 'This pack bundles a model that is shown as it is.',
      fingerprint: 'f'.repeat(HEX),
    },
  ],
  digest: 'd'.repeat(HEX),
};

const CHAT: LoadedApp = {
  application: {
    slug: 'chat',
    title: 'Chat',
    summary: 'Talk to a team.',
    entry: 'app.js',
    teams: ['chat_team'],
    contract: { major: 1, minMinor: 0 },
    // Chat serves an API (docs/plans/chat.md R5): a page's key is held to its own user's messages on the channel.
    api: { member: 'director', major: 1 },
  },
  version: '0.1.0',
  bundle: 'b'.repeat(HEX),
  intact: true,
};

/** The page: the user the file's cases are for, and the key of `chat` the page holds (a page reaches the daemon with nothing else). */
const USER = 'alice';

/** A harness whose requests are the page's: with the key of an application, from the real store, and an application that serves an API. */
interface PageHarness extends ServerHarness {
  readonly keys: AppKeys;
  readonly key: { readonly id: string; readonly secret: string };
  /** A request the page sends, with its key. */
  page(path: string, init?: RequestInit): Promise<Response>;
}

async function pageHarness(
  supervisor: Parameters<typeof serverHarness>[0],
  overrides: Partial<DaemonServerProps> = {},
): Promise<PageHarness> {
  const keys = new AppKeys({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => timerSchedule(run, ms),
    onError: (error) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
  });
  const traded = present(keys.trade(keys.openingCode('chat', USER)), 'the page’s key');
  const none = AppsServer.none();
  const h = await serverHarness(supervisor, {
    appKeys: keys,
    licenceOffers: new LicenceOffers(keys),
    apps: { file: none.file.bind(none), get: (slug) => (slug === 'chat' ? CHAT : undefined) },
    ...overrides,
  });
  return {
    ...h,
    keys,
    key: { id: traded.key.id, secret: traded.secret },
    page: (path, init = {}) =>
      fetch(`${h.base}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${traded.secret}`, ...(init.headers as Record<string, string> | undefined) },
      }),
  };
}

/** What the page's request `path` with `init` was answered, whole. */
async function asked(h: PageHarness, path: string, init?: RequestInit): Promise<Captured> {
  return seen(await h.page(path, init), path, init);
}

const ROSTER: TeamRoster = {
  members: [
    { member: 'director', entry: true, model: 'chat-model' },
    { member: 'writer', entry: false, model: 'chat-model' },
  ],
  tools: [{ module: 'notes', tool: 'add', model: 'chat-model', rungs: ['small', 'large'] }],
};

const ALL_UP = [{ handle: 'director-1' }, { handle: 'writer-1' }];
const ONLY_ENTRY = [{ handle: 'director-1' }];

/** What the run's route is given of the daemon: who is online, the history, and what a launch does. */
interface RunWorld {
  /** The applications the run's logic knows (the daemon's own list has `chat`; one that was removed has none). */
  apps: readonly LoadedApp[];
  online: readonly { readonly handle: string }[];
  history: readonly unknown[];
  installed: boolean;
  launch: (write: (event: LaunchEvent) => void) => Promise<void>;
}

const START_EVENTS: readonly LaunchEvent[] = [
  { type: 'member', name: 'director', recipe: 'director' },
  { type: 'phase', phase: 'container_runtime', detail: 'director-1' },
  { type: 'member', name: 'writer', recipe: 'writer' },
  { type: 'phase', phase: 'model', detail: 'writer-1' },
  { type: 'team_launched', team: 'chat_team', agents: [] },
];

const inputOf = (id: string, text: string, extra: object = {}): object => ({
  type: 'message',
  id,
  channel: CHANNEL,
  from: 'alice',
  to: 'director-1',
  kind: 'input',
  text,
  at: NOW,
  conversation: id,
  user: 'alice',
  ...extra,
});

const outputOf = (id: string, conversation: string, text: string, extra: object = {}): object => ({
  type: 'message',
  id,
  channel: CHANNEL,
  from: 'director-1',
  to: 'alice',
  kind: 'output',
  text,
  at: NOW,
  conversation,
  user: 'alice',
  ...extra,
});

/**
 * What the transcript holds: the conversation of `watch-conversation` (its input `id2`, its reply `id6` that asks) and a
 * second one with a file, as the channel's transcript day files hold them (oldest first).
 */
const TRANSCRIPT = [
  { type: 'agent_joined', agent: 'director-1' },
  inputOf('id2', 'Add beans.', { thread: 'week-42' }),
  outputOf('id6', 'id2', 'Which day?', { thread: 'week-42', asks: true }),
  inputOf('id7', 'Show the counters.'),
  outputOf('id8', 'id7', 'Two: beans and rice.', {
    files: [{ id: 'f1', name: 'counters.png', size: 10, sha256: 'a'.repeat(HEX) }],
  }),
];

async function withRuns<T>(state: RunWorld, fn: (h: PageHarness) => Promise<T>): Promise<T> {
  const runs = new AppRuns({
    apps: () => state.apps,
    teamInstalled: () => Promise.resolve(state.installed),
    roster: () => Promise.resolve(ROSTER),
    online: (channel) => (channel === CHANNEL ? state.online : []),
    history: () => Promise.resolve(state.history),
    launch: (_team, _channel, write) => state.launch(write),
    stopping: () => undefined,
    version: '9.9.9',
    build: 'build-1',
  });
  const h = await pageHarness({}, { appRuns: runs });
  try {
    return await fn(h);
  } finally {
    await h.close();
  }
}

const quiet: RunWorld['launch'] = () => Promise.resolve();
const runWorld = (change: Partial<RunWorld> = {}): RunWorld => ({
  apps: [CHAT],
  online: [],
  history: [],
  installed: true,
  launch: quiet,
  ...change,
});

/** The start's own events, then every member online. */
const starting =
  (state: RunWorld): RunWorld['launch'] =>
  (write) => {
    START_EVENTS.forEach(write);
    state.online = ALL_UP;
    return Promise.resolve();
  };

const RUN = `${Routes.appsRun}?app=chat`;
/** `GET /v1/apps/run?app=chat` as the page reads it. */
const readRun = (change: Partial<RunWorld>): Promise<Captured> =>
  withRuns(runWorld(change), async (h) => asked(h, RUN));

/** `POST /v1/apps/run` as the page's launch asks it, read to its end. */
const LAUNCH = post({ app: 'chat' });
const launchRequest = (h: PageHarness): Promise<Captured> => asked(h, Routes.appsRun, LAUNCH);

const launched = (change: Partial<RunWorld>): Promise<Captured> =>
  withRuns(runWorld(change), async (h) => launchRequest(h));

/** What a stream gave for its first `count` events, cut after the last of them, then hung up on. */
async function head(response: Response, count: number, path: string, init?: RequestInit): Promise<Captured> {
  const reader = (present(response.body, 'the stream') as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const sse = new SseDecoder();
  const read = async (text: string, events: number): Promise<string> => {
    if (events >= count) return text;
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`the stream ended after ${String(events)} of ${String(count)} events`);
    const more = decoder.decode(chunk.value, { stream: true });
    return read(text + more, events + sse.push(more).length);
  };
  const text = await read('', 0);
  await reader.cancel();
  const frames = text.split('\n\n').slice(0, count);
  return {
    status: response.status,
    failure: response.headers.get('asha-failure') === '1',
    contentType: response.headers.get('content-type'),
    text: `${frames.join('\n\n')}\n\n`,
    request: sentOf(path, init),
  };
}

/** The channel `app-chat` with the entry agent on it, the clock at NOW, and `fn` run; all let go after. */
async function onChannel<T>(
  fn: (
    h: PageHarness,
    channel: ServerHarness['channels'] extends { get(name: string): infer C } ? C : never,
  ) => Promise<T>,
): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
  const h = await pageHarness({});
  try {
    const channel = h.channels.get(CHANNEL);
    channel.join('director', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    return await fn(h, channel);
  } finally {
    await h.close();
    vi.useRealTimers();
  }
}

const SECONDS = 3;
const TOTAL = 9;
const ELAPSED_MS = 3_000;

const sayRequest = (h: PageHarness, body: object): Promise<Response> => h.page(Routes.conversations, post(body));

/** `POST /v1/conversations` with the page's body, the first events read. */
const said = (body: object, count: number): Promise<Captured> =>
  onChannel(async (h) => head(await sayRequest(h, body), count, Routes.conversations, post(body)));

/** `POST /v1/channel/stop` as the page's stop sends it, with the supervisor's stop a stand-in: two agents on `app-chat`. */
async function stopped(
  stop?: AgentSupervisor['stopChannel'],
  channel = CHANNEL,
  agents = true,
  ended = false,
): Promise<Captured> {
  const stand: Partial<AgentSupervisor> = {
    hasAgentsOn: (name: string) => agents && name === CHANNEL,
    agentsOn: (name: string) => (agents && name === CHANNEL ? ['director-1', 'writer-1'] : []),
    stopChannel:
      stop ??
      ((_name, _source, told) => {
        told('director-1');
        told('writer-1');
        return Promise.resolve(['director-1', 'writer-1']);
      }),
  };
  const h = await pageHarness(stand, { stopIdleModels: () => Promise.resolve([]) });
  try {
    if (ended) h.keys.end(h.key.id);
    return await asked(h, Routes.channelStop, post({ channel, source: 'portal' }));
  } finally {
    await h.close();
  }
}

const AGENT_SPAN = 'b'.repeat(16);
const CALL = 'c1';
const TOOL_CALL = 'c2';
const ESTIMATE_SECONDS = 12;
const STEP_MS = 900;
const LEFT_MS = 1_800;
const TOOL_MS = 2_700;
const COUNTED = 13;
/** An upload's id is this many hex characters (src/daemon/uploads). */
const UPLOAD_ID_LENGTH = 32;

const watched = `${Routes.channel}?name=${CHANNEL}`;

const DAEMON_CAPTURES: Readonly<Record<string, () => Promise<Captured>>> = {
  'run-down': () => readRun({}),
  'run-up-history': () => readRun({ online: ALL_UP, history: TRANSCRIPT }),
  'run-partly-up': () => readRun({ online: ONLY_ENTRY }),
  // The application was taken off while the page was open: its key is still good, the daemon no longer knows it.
  'run-unknown-app': () => readRun({ apps: [] }),
  'run-not-ready': () => readRun({ installed: false }),
  'launch-stream': () => {
    const state = runWorld();
    state.launch = starting(state);
    return withRuns(state, async (h) => launchRequest(h));
  },
  'launch-not-ready': () => withRuns(runWorld({ installed: false }), async (h) => launchRequest(h)),
  'launch-up-already': () => launched({ online: ALL_UP }),
  'launch-partly-up': () => launched({ online: ONLY_ENTRY }),
  'launch-licences': () =>
    launched({
      launch: (write) => {
        write({ type: 'member', name: 'director', recipe: 'director' });
        write({ type: 'error', reason: 'licences_not_agreed', detail: 'agree first', agreement: AGREEMENT });
        return Promise.resolve();
      },
    }),
  'launch-agent-start-failed': () =>
    launched({
      launch: (write) => {
        write({ type: 'member', name: 'director', recipe: 'director' });
        write({ type: 'error', reason: 'agent_start', detail: 'director did not start' });
        return Promise.resolve();
      },
    }),
  'stop-stopped': () => stopped(),
  'stop-failed': () =>
    stopped(() => Promise.reject(new ChannelStopFailed(CHANNEL, 'director-1 still running after the stop'))),
  'stop-nothing-to-stop': () => stopped(undefined, CHANNEL, false),
  'stop-forbidden': () => stopped(undefined, 'quiet'),
  // The channel's watch: what a watcher is told at its start (the tool call running now), then what the channel publishes.
  'watch-opening': () =>
    onChannel(async (h, channel) => {
      // A page's key is told of a call only when it belongs to a conversation of its user's.
      channel.claimUser(USER);
      const question = channel.postToConversation({ from: USER, kind: 'input', text: 'Add beans.', to: 'director-1' });
      const IDS = { handle: 'director-1', conversation: question.conversation, module: 'notes', tool: 'add' };
      channel.publishTool({ type: 'tool_start', ...IDS, call: CALL, summary: 'beans', at: NOW });
      channel.publishTool({
        type: 'tool_progress',
        ...IDS,
        call: CALL,
        step: SECONDS,
        total: TOTAL,
        elapsedMs: ELAPSED_MS,
        at: NOW,
      });
      return head(await h.page(watched), SECONDS, watched);
    }),
  'watch-conversation': () =>
    onChannel(async (h, channel) => {
      const response = await h.page(watched);
      channel.join('writer', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
      channel.post({ from: 'director-1', kind: 'status', text: 'Hi' });
      channel.claimUser(USER);
      const question = channel.postToConversation({
        from: 'alice',
        kind: 'input',
        text: 'Add beans.',
        to: 'director-1',
        thread: 'week-42',
      });
      const ids = { handle: 'director-1', conversation: question.conversation };
      const tool = { ...ids, module: 'notes', tool: 'add', call: TOOL_CALL };
      channel.publishModelStart({ type: 'model_start', ...ids, call: CALL, model: 'chat-model' });
      const delta = { type: 'model_delta', ...ids, call: CALL } as const;
      channel.publishModel({ ...delta, seq: 0, text: 'Let me see.', part: 'thinking' });
      channel.publishModel({ ...delta, seq: 1, text: 'Which ', part: 'text' });
      channel.publishModel({ ...delta, seq: 2, text: 'day?', part: 'text' });
      channel.publishModel({ ...delta, seq: 3, text: '{"day"', part: 'tool_args', index: 0, name: 'add' });
      channel.publishTool({
        type: 'tool_start',
        ...tool,
        summary: 'beans',
        at: NOW,
        rung: 'small',
        estimateSeconds: ESTIMATE_SECONDS,
      });
      channel.publishTool({
        type: 'tool_progress',
        ...tool,
        step: 1,
        total: SECONDS,
        elapsedMs: STEP_MS,
        leftMs: LEFT_MS,
        at: NOW,
      });
      channel.publishTool({ type: 'tool_done', ...tool, at: NOW, durationMs: TOOL_MS, outcome: 'ok' });
      channel.publishModel({ type: 'model_done', ...ids, call: CALL, outcome: 'ok', model: 'chat-model' });
      channel.postToConversation({
        from: 'director-1',
        kind: 'output',
        conversation: question.conversation,
        text: 'Which day?',
        asks: true,
        parentSpanId: AGENT_SPAN,
      });
      return head(response, COUNTED, watched);
    }),
  'watch-agent-left': () =>
    onChannel(async (h, channel) => {
      const response = await h.page(watched);
      channel.leave('director-1', 'stopped');
      return head(response, 2, watched);
    }),
  // A conversation's first event, as the page's say is told it was posted (R5), and the 400 and 409 a say can be refused with.
  'say-key-reused': () =>
    onChannel(async (h) => {
      const body = { channel: CHANNEL, user: USER, to: 'director-1', key: 'k1' };
      await head(await sayRequest(h, { ...body, message: 'Add beans.' }), 1, Routes.conversations, post(body));
      return asked(h, Routes.conversations, post({ ...body, message: 'Add rice.' }));
    }),
  'say-refused-400': () =>
    onChannel(async (h) =>
      asked(
        h,
        Routes.conversations,
        post({ channel: CHANNEL, user: USER, to: 'director-1', message: 'Add beans.', key: 'bad key!' }),
      ),
    ),
  'say-agent-not-on-channel': () =>
    onChannel(async (h) => {
      const body = { channel: CHANNEL, user: USER, to: 'ghost-1', message: 'Hello.' };
      return head(await sayRequest(h, body), 1, Routes.conversations, post(body));
    }),
  // A conversation's first event, as the page's say is told it was posted (R5).
  'say-posted': () =>
    said({ channel: CHANNEL, user: USER, to: 'director-1', message: 'Add beans.', thread: 'week-42', key: 'k1' }, 1),
  'say-posted-plain': () => said({ channel: CHANNEL, user: USER, to: 'director-1', message: 'Add beans.' }, 1),
  // What a page's key is refused with, route by route: a key that ended, and another application's, user's and channel's.
  'run-key-ended': () =>
    withRuns(runWorld(), async (h) => {
      h.keys.end(h.key.id);
      return asked(h, RUN);
    }),
  'launch-key-ended': () =>
    withRuns(runWorld(), async (h) => {
      h.keys.end(h.key.id);
      return launchRequest(h);
    }),
  'say-key-ended': () =>
    onChannel(async (h) => {
      h.keys.end(h.key.id);
      return asked(
        h,
        Routes.conversations,
        post({ channel: CHANNEL, user: USER, to: 'director-1', message: 'Add beans.' }),
      );
    }),
  'stop-key-ended': () => stopped(undefined, CHANNEL, true, true),
  'watch-key-ended': () =>
    onChannel(async (h) => {
      h.keys.end(h.key.id);
      return asked(h, watched);
    }),
  // An upload the server keeps no more (applications R82): 400 `upload_gone`, nothing posted.
  'say-upload-gone': () =>
    onChannel(async (h) =>
      asked(
        h,
        Routes.conversations,
        post({
          channel: CHANNEL,
          user: USER,
          to: 'director-1',
          message: 'Look.',
          attachments: 'f'.repeat(UPLOAD_ID_LENGTH),
        }),
      ),
    ),
  'run-forbidden': () => withRuns(runWorld(), async (h) => asked(h, `${Routes.appsRun}?app=other`)),
  'say-forbidden': () =>
    onChannel(async (h) =>
      asked(h, Routes.conversations, post({ channel: CHANNEL, user: 'bob', to: 'director-1', message: 'Hello.' })),
    ),
};

/** The captures, by the name the vectors file gives them. */
export const CAPTURES: Readonly<Record<string, () => Promise<Captured>>> = { ...API_CAPTURES, ...DAEMON_CAPTURES };
