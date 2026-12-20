// A3 (docs/plans/chat.md R4, R5; step 4): who the user is, and whose messages an application key receives, for an
// application with an API. Two users on one channel through the real server, real channels, real application keys and
// the real AppRuns: each key receives its own user's messages, live text, tool events and history and none of the
// other's, at connect and live, with a fixed marker event last so a stream is read to a known end; the main key and
// the relay still receive everything; an application without an API is unchanged. An event of a kind the filter does
// not know is dropped at the one place events are sent to a watcher, for a key and not for the main key. Who may state
// a user, on `POST /v1/conversations` and `POST /v1/apps/open` alike: the main key and an application key never name
// another than the Mac account's (403 `forbidden`, nothing posted, no code made; the main key is told why), a user that
// is no user ID is 400 on both, a login name that is none is 400 naming it and offering no `user=`, the relay's own
// credential may name another and must (none is 400, never the Mac account: R18), and an application without an API
// keeps `user=` as it is. Each message kind reaches its own user alone: an agent's message to another agent, a question
// and an output with files among them.

import { randomBytes } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { LicenceOffers } from '../../src/daemon/apps/key-routes.js';
import { AppKeys } from '../../src/daemon/apps/keys.js';
import { AppRuns, watchedBy } from '../../src/daemon/apps/run.js';
import type { Channel } from '../../src/daemon/channel/index.js';
import { timerSchedule } from '../../src/daemon/refusal-log/index.js';
import type { AppHistoryMessage, WatchEvent } from '../../src/shared/protocol.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes, USER_ID_REASONS } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { ROSTER } from '../helpers/apps-roster.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

const OK = 200;
const BAD_REQUEST = 400;
const FORBIDDEN_STATUS = 403;
const NOT_FOUND = 404;
/** A key's or credential's length in hex characters, and a span id's. */
const SECRET_CHARS = 64;
const SPAN_CHARS = 16;
const MAIN = 'c'.repeat(SECRET_CHARS);
const RELAY = 'e'.repeat(SECRET_CHARS);
const BUNDLE = 'b'.repeat(SECRET_CHARS);
/** The Mac account's user: what the daemon derives from the login name. */
const MAC = 'mac-user';
const SPAN = 'a'.repeat(SPAN_CHARS);
const DELIVERY_MS = 60_000;
const FORBIDDEN_BODY = { error: 'forbidden: this credential does not reach that' };
/** What the main key is told when it names another than the Mac account's for an application with an API (R4, fix 4c). */
const MAC_ONLY = "forbidden: an application with an API always uses this Mac's account";
/** What the relay is told when it names no user for an application with an API (R18). */
const RELAY_NEEDS_USER = 'user: the relay must state the user of an application with an API';
/** A login name that converts to no user ID: its space is no character of one. */
const BAD_LOGIN_USER = 'olga smith';
const NOT_A_USER = `user: ${USER_ID_REASONS.pattern}`;
/** The history's window, and a crowd of one user's messages larger than it. */
const WINDOW = 50;
const CROWD = 60;
/** A tool call's progress and the numbers of a call's end. */
const STEPS = 2;
const ELAPSED_MS = 5;
const PROGRESS = { step: 1, total: STEPS, elapsedMs: ELAPSED_MS };
const DONE_AFTER_MS = 9;
const FILE_SIZE = 10;
/** The streams a test opens before it drives a watcher itself, and the opening codes made by two accepted requests. */
const WATCHERS = 2;
const CODES_MADE = 2;

/** A loaded application as AppsServer holds one: `api` when it declares one. */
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
    bundle: BUNDLE,
    intact: true,
  };
}

const APPS = new Map([
  ['chat', loaded('chat', { member: 'director', major: 1 })],
  ['plain', loaded('plain')],
]);

/** A transcript record of a message, as the history reader gives it: a user's input, or an agent's presence. */
function record(id: string, user: string | null, text: string): Record<string, unknown> {
  return {
    type: 'message',
    id,
    from: user ?? 'chat-1',
    to: null,
    kind: user === null ? 'status' : 'input',
    text,
    at: '2026-12-15T10:00:00.000Z',
    conversation: user === null ? null : `c-${id}`,
    ...(user === null ? {} : { user }),
  };
}

interface World {
  readonly h: ServerHarness;
  readonly keys: AppKeys;
  readonly history: Map<string, unknown[]>;
  readonly lab: Channel;
  /** A key of `slug` for `user`: its secret. */
  keyFor(slug: string, user: string): string;
  request(path: string, bearer: string, init?: RequestInit): Promise<Response>;
}

const worlds: ServerHarness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(worlds.splice(0).map((h) => h.close()));
});

async function world(loginUser = MAC): Promise<World> {
  const keys = new AppKeys({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => timerSchedule(run, ms),
    onError: (error) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
  });
  const history = new Map<string, unknown[]>();
  const appRuns = new AppRuns({
    apps: () => [...APPS.values()],
    teamInstalled: () => Promise.resolve(true),
    roster: () => Promise.resolve(ROSTER),
    online: () => [],
    history: (channel) => Promise.resolve(history.get(channel) ?? []),
    launch: () => Promise.reject(new Error('no launch here')),
    stopping: () => undefined,
    version: 't',
    build: 't',
  });
  const h = await serverHarness(
    { isAgentToken: () => false, hasAgentsOn: () => false, list: () => [], spend: () => [] },
    {
      credential: MAIN,
      relayCredential: RELAY,
      loginUser,
      appKeys: keys,
      licenceOffers: new LicenceOffers(keys),
      apps: { file: () => undefined, get: (slug) => APPS.get(slug) },
      appRuns,
    },
  );
  worlds.push(h);
  return {
    h,
    keys,
    history,
    lab: h.channels.get('app-chat'),
    keyFor: (slug, user) => present(keys.trade(keys.openingCode(slug, user)), `${slug}'s key`).secret,
    request: (path, bearer, init = {}) =>
      fetch(`${h.base}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${bearer}`, ...(init.headers as Record<string, string> | undefined) },
      }),
  };
}

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** A stream read in order: events as they come, up to a type, and what is left once it ends. */
function reading(response: Response) {
  const reader = (present(response.body, 'the stream') as ReadableStream<Uint8Array>).getReader();
  const text = new TextDecoder();
  const sse = new SseDecoder();
  const queued: unknown[] = [];
  const more = async (): Promise<boolean> => {
    const chunk = await reader.read();
    if (chunk.done) return false;
    queued.push(...sse.push(text.decode(chunk.value, { stream: true })));
    return true;
  };
  /** Every event up to and including the first of `type` that satisfies `matches`. */
  const until = async (
    type: string,
    matches: (event: Record<string, unknown>) => boolean = () => true,
  ): Promise<unknown[]> => {
    const at = queued.findIndex((e) => {
      const event = e as Record<string, unknown>;
      return event['type'] === type && matches(event);
    });
    if (at >= 0) return queued.splice(0, at + 1);
    if (!(await more())) throw new Error(`the stream ended before ${type}`);
    return until(type, matches);
  };
  return { until, hangUp: () => reader.cancel() };
}

type Stream = ReturnType<typeof reading>;

/** A short line for an event: its kind, the conversation it names as `label` says, and what it carries. */
function brief(event: unknown, label: (conversation: string) => string): string {
  const e = event as Record<string, unknown> & {
    message?: { conversation: string | null; kind: string; text: string; asks?: boolean; files?: unknown[] };
  };
  const conversation = typeof e['conversation'] === 'string' ? label(e['conversation']) : '';
  const lines: Record<string, () => string> = {
    message: () => {
      const m = present(e.message, 'the message');
      const where = m.conversation === null ? 'of none' : label(m.conversation);
      const asking = m.asks === true ? ' asking' : '';
      const files = (m.files ?? []).length > 0 ? ' with files' : '';
      return `message ${where} ${m.kind}${asking}${files} ${m.text}`;
    },
    model_delta: () => `model_delta ${conversation} ${String(e['text'])}`,
    tool_start: () => `tool_start ${conversation} ${String(e['summary'])}`,
    agent_joined: () => `agent_joined ${String(e['agent'])}`,
    watching: () => `watching ${(e['agents'] as string[]).join(',')}`,
  };
  return (lines[String(e['type'])] ?? (() => `${String(e['type'])} ${conversation}`.trimEnd()))();
}

describe('two users on one channel: each key receives its own and none of the other’s (R5)', () => {
  it('the live stream, at connect and after: messages, live text, tool events; the main key receives everything', async () => {
    const w = await world();
    const { lab } = w;
    lab.join('chat', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    lab.join('helper', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    lab.claimUser('olga');
    lab.claimUser('ana');
    const names = new Map<string, string>();
    const label = (conversation: string): string => present(names.get(conversation), `a name for ${conversation}`);
    const input = (user: string, text: string, name: string): string => {
      const { conversation } = lab.postToConversation({ from: user, kind: 'input', text, to: 'chat-1' });
      names.set(conversation, name);
      return conversation;
    };
    const model = (conversation: string, call: string, text: string): void => {
      const ids = { handle: 'chat-1', conversation, call };
      lab.publishModelStart({ type: 'model_start', ...ids, model: 'chat-model' });
      lab.publishModel({ type: 'model_delta', ...ids, seq: 0, text, part: 'text' });
      lab.publishModel({ type: 'model_done', ...ids, outcome: 'ok', model: 'chat-model' });
    };
    const searching = (conversation: string, call: string) => ({
      handle: 'chat-1',
      conversation,
      call,
      module: 'web',
      tool: 'search',
    });
    const toolStart = (conversation: string, call: string, summary: string): void => {
      lab.publishTool({
        type: 'tool_start',
        ...searching(conversation, call),
        summary,
        at: '2026-12-15T10:00:00.000Z',
      });
    };
    // Before anyone watches: each user's first conversation, and Ana's tool call still running.
    const olga1 = input('olga', 'olga: first question', 'olga-1');
    const ana1 = input('ana', 'ana: first question', 'ana-1');
    toolStart(ana1, 't-ana', 'ana searches her first question');
    // Each of three streams opens: the key's own, the other's, and the main key's.
    const olga = reading(await w.request(`${Routes.channel}?name=app-chat`, w.keyFor('chat', 'olga')));
    const ana = reading(await w.request(`${Routes.channel}?name=app-chat`, w.keyFor('chat', 'ana')));
    const main = reading(await w.request(`${Routes.channel}?name=app-chat`, MAIN));
    const watching = { type: 'watching', channel: 'app-chat', agents: ['chat-1', 'helper-1'] };
    expect(await olga.until('watching')).toEqual([watching]);
    expect(await ana.until('watching')).toEqual([watching]);
    expect(await main.until('watching')).toEqual([watching]);
    // Live, the two users interleaved.
    const olga2 = input('olga', 'olga: second question', 'olga-2');
    const ana2 = input('ana', 'ana: second question', 'ana-2');
    model(ana2, 'k-ana', 'ana-only words');
    model(olga2, 'k-olga', 'olga-only words');
    toolStart(olga2, 't-olga', 'olga searches her second question');
    lab.publishTool({
      type: 'tool_done',
      ...searching(ana1, 't-ana'),
      at: '2026-12-15T10:00:01.000Z',
      durationMs: DONE_AFTER_MS,
      outcome: 'ok',
    });
    lab.publishTool({
      type: 'tool_progress',
      ...searching(olga2, 't-olga'),
      ...PROGRESS,
      at: '2026-12-15T10:00:00.500Z',
    });
    lab.post({ from: 'chat-1', kind: 'output', text: 'an answer for ana', conversation: ana1, parentSpanId: SPAN });
    lab.post({ from: 'chat-1', kind: 'output', text: 'an answer for olga', conversation: olga1, parentSpanId: SPAN });
    // The harness's own words in a conversation, and an agent's presence outside any.
    lab.notice('a notice for olga', olga1);
    // An agent's message to another agent, a question it asks, and an output that returns files: each is its own
    // conversation's, so its own user's alone.
    lab.post({
      from: 'chat-1',
      to: 'helper-1',
      kind: 'internal',
      text: 'olga: a note',
      conversation: olga1,
      parentSpanId: SPAN,
    });
    lab.post({
      from: 'chat-1',
      kind: 'output',
      text: 'which size, ana?',
      conversation: ana1,
      asks: true,
      parentSpanId: SPAN,
    });
    lab.post({
      from: 'chat-1',
      kind: 'output',
      text: 'olga: here is the picture',
      conversation: olga1,
      files: [{ id: 'f1', name: 'p.png', size: FILE_SIZE, sha256: BUNDLE }],
      parentSpanId: SPAN,
    });
    lab.post({ from: 'chat-1', kind: 'status', text: 'online' });
    lab.notice('a notice for the channel');
    // The marker every stream receives: a team event, last.
    lab.join('marker', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    const end = (stream: Stream): Promise<unknown[]> => stream.until('agent_joined', (e) => e['agent'] === 'marker-1');
    const seen = {
      olga: (await end(olga)).map((e) => brief(e, label)),
      ana: (await end(ana)).map((e) => brief(e, label)),
      main: (await end(main)).map((e) => brief(e, label)),
    };
    // Olga's tool call at connect is not Ana's to see, and Ana's is hers: the replayed start comes first for her.
    expect(seen.olga).toEqual([
      'message olga-2 input olga: second question',
      'model_start olga-2',
      'model_delta olga-2 olga-only words',
      'model_done olga-2',
      'tool_start olga-2 olga searches her second question',
      'tool_progress olga-2',
      'message olga-1 output an answer for olga',
      'message olga-1 status a notice for olga',
      'message olga-1 internal olga: a note',
      'message olga-1 output with files olga: here is the picture',
      'agent_joined marker-1',
    ]);
    expect(seen.ana).toEqual([
      'tool_start ana-1 ana searches her first question',
      'message ana-2 input ana: second question',
      'model_start ana-2',
      'model_delta ana-2 ana-only words',
      'model_done ana-2',
      'tool_done ana-1',
      'message ana-1 output an answer for ana',
      'message ana-1 output asking which size, ana?',
      'agent_joined marker-1',
    ]);
    // The main key receives all of it, and the presence messages no key does.
    expect(seen.main).toEqual([
      'tool_start ana-1 ana searches her first question',
      'message olga-2 input olga: second question',
      'message ana-2 input ana: second question',
      'model_start ana-2',
      'model_delta ana-2 ana-only words',
      'model_done ana-2',
      'model_start olga-2',
      'model_delta olga-2 olga-only words',
      'model_done olga-2',
      'tool_start olga-2 olga searches her second question',
      'tool_done ana-1',
      'tool_progress olga-2',
      'message ana-1 output an answer for ana',
      'message olga-1 output an answer for olga',
      'message olga-1 status a notice for olga',
      'message olga-1 internal olga: a note',
      'message ana-1 output asking which size, ana?',
      'message olga-1 output with files olga: here is the picture',
      'message of none status online',
      'message of none status a notice for the channel',
      'agent_joined marker-1',
    ]);
    // The other user's words are in no frame a key received, whatever kind carried them.
    expect(JSON.stringify(seen.olga)).not.toContain('ana');
    expect(JSON.stringify(seen.ana)).not.toContain('olga');
    await Promise.all([olga.hangUp(), ana.hangUp(), main.hangUp()]);
  });

  it('an event of a kind the filter does not know is dropped for a key and reaches the main key', async () => {
    const w = await world();
    const { lab } = w;
    lab.claimUser('olga');
    const { conversation } = lab.postToConversation({ from: 'olga', kind: 'input', text: 'hello' });
    const watchAll = vi.spyOn(lab, 'watchAll');
    const olga = reading(await w.request(`${Routes.channel}?name=app-chat`, w.keyFor('chat', 'olga')));
    const main = reading(await w.request(`${Routes.channel}?name=app-chat`, MAIN));
    await olga.until('watching');
    await main.until('watching');
    // A kind added to the channel later: sent to every watcher the streams registered, naming Olga's own conversation.
    const future = { type: 'future_kind', conversation, text: 'olga’s own conversation, a kind nobody decided on' };
    expect(watchAll.mock.calls).toHaveLength(WATCHERS);
    watchAll.mock.calls.forEach(([watcher]) => {
      watcher(future as never);
    });
    lab.join('marker', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    const marker = (e: Record<string, unknown>): boolean => e['agent'] === 'marker-1';
    expect(await olga.until('agent_joined', marker)).toEqual([{ type: 'agent_joined', agent: 'marker-1' }]);
    expect(await main.until('agent_joined', marker)).toEqual([future, { type: 'agent_joined', agent: 'marker-1' }]);
    await Promise.all([olga.hangUp(), main.hangUp()]);
  });

  it('the relay receives everything, as the main key does', async () => {
    const w = await world();
    const { lab } = w;
    lab.claimUser('olga');
    lab.claimUser('ana');
    const relay = reading(await w.request(`${Routes.channel}?name=app-chat`, RELAY));
    await relay.until('watching');
    lab.postToConversation({ from: 'olga', kind: 'input', text: 'olga says' });
    lab.postToConversation({ from: 'ana', kind: 'input', text: 'ana says' });
    const events = (await relay.until('message', (e) => (e['message'] as { user: string }).user === 'ana')) as {
      message: { text: string };
    }[];
    expect(events.map((e) => e.message.text)).toEqual(['olga says', 'ana says']);
    await relay.hangUp();
  });

  it('an application without an API: its key receives everyone’s, as it did', async () => {
    const w = await world();
    const plain = w.h.channels.get('app-plain');
    plain.join('chat', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    plain.claimUser('olga');
    plain.claimUser('ana');
    const stream = reading(await w.request(`${Routes.channel}?name=app-plain`, w.keyFor('plain', 'olga')));
    await stream.until('watching');
    plain.postToConversation({ from: 'ana', kind: 'input', text: 'ana says' });
    plain.post({ from: 'chat-1', kind: 'status', text: 'online' });
    const events = (await stream.until('message', (e) => (e['message'] as { kind: string }).kind === 'status')) as {
      message: { text: string };
    }[];
    expect(events.map((e) => e.message.text)).toEqual(['ana says', 'online']);
    await stream.hangUp();
  });
});

describe('the history of GET /v1/apps/run (R5)', () => {
  const ownRun = async (w: World, slug: string, bearer: string): Promise<AppHistoryMessage[]> => {
    const answer = await w.request(`${Routes.appsRun}?app=${slug}`, bearer);
    expect(answer.status).toBe(OK);
    return ((await answer.json()) as { history: AppHistoryMessage[] }).history;
  };
  const texts = (messages: readonly AppHistoryMessage[]): string[] => messages.map((m) => m.text);

  it('gives each key its own user’s messages in order, and the main key and the relay all of them', async () => {
    const w = await world();
    const lines = [
      record('m1', 'olga', 'olga one'),
      record('m2', 'ana', 'ana one'),
      record('m3', null, 'online'),
      record('m4', 'olga', 'olga two'),
      record('m5', 'ana', 'ana two'),
    ];
    w.history.set('app-chat', lines);
    w.history.set('app-plain', lines);
    expect(texts(await ownRun(w, 'chat', w.keyFor('chat', 'olga')))).toEqual(['olga one', 'olga two']);
    expect(texts(await ownRun(w, 'chat', w.keyFor('chat', 'ana')))).toEqual(['ana one', 'ana two']);
    expect(texts(await ownRun(w, 'chat', w.keyFor('chat', 'nobody')))).toEqual([]);
    const all = ['olga one', 'ana one', 'online', 'olga two', 'ana two'];
    expect(texts(await ownRun(w, 'chat', MAIN))).toEqual(all);
    expect(texts(await ownRun(w, 'chat', RELAY))).toEqual(all);
    // No API: every message, as before.
    expect(texts(await ownRun(w, 'plain', w.keyFor('plain', 'olga')))).toEqual(all);
  });

  it('takes the user’s newest 50 from their own messages, not from the channel’s', async () => {
    const w = await world();
    const crowd = Array.from({ length: CROWD }, (_, i) => record(`a${String(i)}`, 'ana', `ana ${String(i)}`));
    w.history.set('app-chat', [record('o0', 'olga', 'olga old'), ...crowd, record('o1', 'olga', 'olga new')]);
    expect(texts(await ownRun(w, 'chat', w.keyFor('chat', 'olga')))).toEqual(['olga old', 'olga new']);
    const ana = texts(await ownRun(w, 'chat', w.keyFor('chat', 'ana')));
    expect([ana.length, ana[0], ana.at(-1)]).toEqual([
      WINDOW,
      `ana ${String(CROWD - WINDOW)}`,
      `ana ${String(CROWD - 1)}`,
    ]);
  });

  it('gives the run itself, which holds no one’s words, to every key alike', async () => {
    const w = await world();
    const body = async (bearer: string): Promise<unknown> =>
      ((await (await w.request(`${Routes.appsRun}?app=chat`, bearer)).json()) as { run: unknown }).run;
    const own = await body(w.keyFor('chat', 'olga'));
    expect(await body(w.keyFor('chat', 'ana'))).toEqual(own);
    expect(await body(MAIN)).toEqual(own);
  });
});

describe('what the filter decides for each kind of event (R5)', () => {
  const owners: Readonly<Record<string, string>> = { c1: 'olga', c2: 'ana' };
  const askerOf = (conversation: string): string | undefined => owners[conversation];
  const ids = { handle: 'chat-1', call: 'k1' };
  const message = (user: string): WatchEvent => ({
    type: 'message',
    message: {
      id: 'm',
      channel: 'app-chat',
      from: user,
      to: null,
      kind: 'input',
      text: 't',
      at: 'x',
      conversation: 'c1',
      user,
    },
  });
  const presence: WatchEvent = {
    type: 'message',
    message: {
      id: 'p',
      channel: 'c',
      from: 'chat-1',
      to: null,
      kind: 'status',
      text: 'online',
      at: 'x',
      conversation: null,
    },
  };
  const tool = { module: 'web', tool: 'search', at: 'x' };
  const deltaOf = (conversation: string): WatchEvent => ({
    type: 'model_delta',
    ...ids,
    conversation,
    seq: 0,
    text: 't',
    part: 'text',
  });

  it.each<[string, WatchEvent, boolean]>([
    [
      'watching: names the channel and the team’s handles, no person',
      { type: 'watching', channel: 'c', agents: [] },
      true,
    ],
    ['agent_joined: a handle, no person', { type: 'agent_joined', agent: 'chat-1' }, true],
    [
      'agent_left: a handle and the harness’s reason, no person',
      { type: 'agent_left', agent: 'chat-1', detail: 'd' },
      true,
    ],
    ["a message of the user's own conversation", message('olga'), true],
    ["a message of another user's conversation", message('ana'), false],
    ['a message of no conversation (an agent’s presence)', presence, false],
    ["model_start of the user's conversation", { type: 'model_start', ...ids, conversation: 'c1', model: 'm' }, true],
    ["model_start of another's", { type: 'model_start', ...ids, conversation: 'c2', model: 'm' }, false],
    ["model_delta of the user's", deltaOf('c1'), true],
    ["model_delta of another's", deltaOf('c2'), false],
    ["model_done of the user's", { type: 'model_done', ...ids, conversation: 'c1', outcome: 'ok', model: 'm' }, true],
    ["model_done of another's", { type: 'model_done', ...ids, conversation: 'c2', outcome: 'ok', model: 'm' }, false],
    ["tool_start of the user's", { type: 'tool_start', ...ids, ...tool, conversation: 'c1', summary: 's' }, true],
    ["tool_start of another's", { type: 'tool_start', ...ids, ...tool, conversation: 'c2', summary: 's' }, false],
    ["tool_progress of the user's", { type: 'tool_progress', ...ids, ...tool, conversation: 'c1', ...PROGRESS }, true],
    ["tool_progress of another's", { type: 'tool_progress', ...ids, ...tool, conversation: 'c2', ...PROGRESS }, false],
    [
      "tool_done of the user's",
      { type: 'tool_done', ...ids, ...tool, conversation: 'c1', durationMs: DONE_AFTER_MS, outcome: 'ok' },
      true,
    ],
    [
      "tool_done of another's",
      { type: 'tool_done', ...ids, ...tool, conversation: 'c2', durationMs: DONE_AFTER_MS, outcome: 'ok' },
      false,
    ],
    ['a model event of a conversation the channel does not hold', deltaOf('gone'), false],
    [
      'an error: the channel publishes none to a watcher, so none is known to be the user’s',
      { type: 'error', reason: 'internal', detail: 'd' },
      false,
    ],
    [
      'a kind nobody decided on, naming the user’s own conversation',
      { type: 'future', conversation: 'c1' } as never,
      false,
    ],
    ['a kind named like an inherited property', { type: 'constructor', conversation: 'c1' } as never, false],
  ])('%s', (_name, event, expected) => {
    expect(watchedBy(event, 'olga', askerOf)).toBe(expected);
  });
});

describe('who may state a user on POST /v1/conversations, for an application with an API (R4, R12)', () => {
  /** The `from` of the message a conversation request posted, or the refusal's status. */
  async function sent(
    w: World,
    bearer: string,
    body: Record<string, unknown>,
  ): Promise<{ readonly status: number; readonly from?: string; readonly error?: string }> {
    const response = await w.request(Routes.conversations, bearer, post({ message: 'hi', ...body }));
    if (response.status !== OK) {
      const { error } = (await response.json()) as { error: string };
      return { status: response.status, error };
    }
    const stream = reading(response);
    const [posted] = (await stream.until('posted')) as { message: { from: string } }[];
    await stream.hangUp();
    return { status: OK, from: present(posted, 'posted').message.from };
  }
  const nothingPosted = (w: World): unknown => [w.lab.lastMessageAt(), w.lab.users()];

  it('the main key: the Mac account when it names none, and when it names it; another is 403 saying why, a user that is no user ID 400, nothing posted', async () => {
    const w = await world();
    expect(await sent(w, MAIN, { channel: 'app-chat', user: 'ana' })).toEqual({
      status: FORBIDDEN_STATUS,
      error: MAC_ONLY,
    });
    // The same status and words as POST /v1/apps/open gives it (fix 4b).
    expect(await sent(w, MAIN, { channel: 'app-chat', user: 'Bad User' })).toEqual({
      status: BAD_REQUEST,
      error: NOT_A_USER,
    });
    expect(nothingPosted(w)).toEqual([null, []]);
    expect(await sent(w, MAIN, { channel: 'app-chat' })).toEqual({ status: OK, from: MAC });
    expect(await sent(w, MAIN, { channel: 'app-chat', user: MAC })).toEqual({ status: OK, from: MAC });
  });

  it('an application key: its own user; another named is 403, nothing posted', async () => {
    const w = await world();
    const key = w.keyFor('chat', MAC);
    expect(await sent(w, key, { channel: 'app-chat', user: 'ana' })).toEqual({
      status: FORBIDDEN_STATUS,
      error: FORBIDDEN_BODY.error,
    });
    expect(nothingPosted(w)).toEqual([null, []]);
    expect(await sent(w, key, { channel: 'app-chat' })).toEqual({ status: OK, from: MAC });
    expect(await sent(w, key, { channel: 'app-chat', user: MAC })).toEqual({ status: OK, from: MAC });
  });

  it('the relay’s own credential states any user, and with none stated it is 400, nothing claimed or posted (R18)', async () => {
    const w = await world();
    expect(await sent(w, RELAY, { channel: 'app-chat' })).toEqual({ status: BAD_REQUEST, error: RELAY_NEEDS_USER });
    expect(await sent(w, RELAY, { channel: 'app-chat', user: 'Bad User' })).toEqual({
      status: BAD_REQUEST,
      error: NOT_A_USER,
    });
    expect(nothingPosted(w)).toEqual([null, []]);
    expect(await sent(w, RELAY, { channel: 'app-chat', user: 'ana' })).toEqual({ status: OK, from: 'ana' });
  });

  it('a login name that is no user ID: the main key naming none is 400 naming the login name and offering no user=, nothing claimed or posted (fix 3, 4b)', async () => {
    const w = await world(BAD_LOGIN_USER);
    const refused = await sent(w, MAIN, { channel: 'app-chat' });
    expect(refused).toEqual({
      status: BAD_REQUEST,
      error: `user: this Mac's login name, converted to "${BAD_LOGIN_USER}", cannot be a user ID: ${USER_ID_REASONS.pattern}`,
    });
    expect(refused.error).not.toContain('user=');
    expect(nothingPosted(w)).toEqual([null, []]);
    // An application without an API is not held to it.
    expect(await sent(w, MAIN, { channel: 'app-plain', user: 'ana' })).toEqual({ status: OK, from: 'ana' });
  });

  it('an application without an API, and a channel that is no application’s: user= as it was', async () => {
    const w = await world();
    expect(await sent(w, MAIN, { channel: 'app-plain', user: 'ana' })).toEqual({ status: OK, from: 'ana' });
    expect(await sent(w, MAIN, { channel: 'app-plain' })).toEqual({ status: OK, from: 'user-1' });
    expect(await sent(w, MAIN, { channel: 'main', user: 'ana' })).toEqual({ status: OK, from: 'ana' });
    expect(await sent(w, MAIN, { channel: 'app-unknown', user: 'ana' })).toEqual({ status: OK, from: 'ana' });
  });
});

describe('who may state a user on POST /v1/apps/open, for an application with an API (R4)', () => {
  /** The user of the key an opening code gives, or the refusal's status. */
  async function opened(
    w: World,
    bearer: string,
    body: Record<string, unknown>,
  ): Promise<{ readonly status: number; readonly user?: string; readonly error?: string }> {
    const answer = await w.request(Routes.appsOpen, bearer, post(body));
    if (answer.status !== OK)
      return { status: answer.status, error: ((await answer.json()) as { error: string }).error };
    const { code } = (await answer.json()) as { code: string };
    const traded = await w.request(Routes.appsKey, code, { method: 'POST' });
    return { status: OK, user: ((await traded.json()) as { user: string }).user };
  }

  it('the main key: the Mac account whether it names it or not; another is 403, and no code is made', async () => {
    const w = await world();
    const made = vi.spyOn(w.keys, 'openingCode');
    expect(await opened(w, MAIN, { app: 'chat', user: 'ana' })).toEqual({ status: FORBIDDEN_STATUS, error: MAC_ONLY });
    expect(made).not.toHaveBeenCalled();
    expect(await opened(w, MAIN, { app: 'chat' })).toEqual({ status: OK, user: MAC });
    expect(await opened(w, MAIN, { app: 'chat', user: MAC })).toEqual({ status: OK, user: MAC });
    expect(made).toHaveBeenCalledTimes(CODES_MADE);
  });

  it('the refusal is a 403 forbidden saying why, and an unknown application and a user that is no user ID are as they were', async () => {
    const w = await world();
    const refused = await w.request(Routes.appsOpen, MAIN, post({ app: 'chat', user: 'ana' }));
    expect([refused.status, await refused.json()]).toEqual([FORBIDDEN_STATUS, { error: MAC_ONLY }]);
    expect((await w.request(Routes.appsOpen, MAIN, post({ app: 'nope', user: 'ana' }))).status).toBe(NOT_FOUND);
    expect((await w.request(Routes.appsOpen, MAIN, post({ app: 'chat', user: 'Bad User' }))).status).toBe(BAD_REQUEST);
  });

  it('the relay’s own credential states any user, and with none stated it is 400 and no code is made (R18); an application key reaches no opening at all', async () => {
    const w = await world();
    const made = vi.spyOn(w.keys, 'openingCode');
    expect(await opened(w, RELAY, { app: 'chat', user: 'ana' })).toEqual({ status: OK, user: 'ana' });
    expect(made).toHaveBeenCalledTimes(1);
    expect(await opened(w, RELAY, { app: 'chat' })).toEqual({ status: BAD_REQUEST, error: RELAY_NEEDS_USER });
    expect(made).toHaveBeenCalledTimes(1);
    expect(await opened(w, w.keyFor('chat', MAC), { app: 'chat' })).toEqual({
      status: FORBIDDEN_STATUS,
      error: FORBIDDEN_BODY.error,
    });
  });

  it('a login name that is no user ID: the main key naming none is 400 naming the login name and offering no user=, and no code is made (fix 3, 4b)', async () => {
    const w = await world(BAD_LOGIN_USER);
    const made = vi.spyOn(w.keys, 'openingCode');
    const refused = await opened(w, MAIN, { app: 'chat' });
    expect(refused).toEqual({
      status: BAD_REQUEST,
      error: `user: this Mac's login name, converted to "${BAD_LOGIN_USER}", cannot be a user ID: ${USER_ID_REASONS.pattern}`,
    });
    expect(refused.error).not.toContain('user=');
    expect(made).not.toHaveBeenCalled();
  });

  it('an application without an API keeps user= as it was', async () => {
    const w = await world();
    expect(await opened(w, MAIN, { app: 'plain', user: 'ana' })).toEqual({ status: OK, user: 'ana' });
    expect(await opened(w, MAIN, { app: 'plain' })).toEqual({ status: OK, user: MAC });
  });
});
