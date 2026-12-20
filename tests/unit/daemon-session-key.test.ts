// Chat part 2, T7 (docs/plans/chat.md, design 5.5, 5.8a, 5.11; R5, R122, R131, R135, N3, N5): what a website session's key
// is answered on the routes it may use, through the real server, real channels, the real AppRuns, the session keys of
// T6 and the local keys behind one KeyView. A session key's channel stream holds its own person's events alone, built
// field by field, a secret in none of them; it is open past a microtask and ends with the session. The relay's key and
// a page's of one session see the same events. `GET /v1/apps/run` answers the key's user, `POST /v1/apps/run` writes
// none of the conversations a launch re-sends, and a session that ends between the key's finding and the answer ends
// the answer. An API call is counted under the session's page, whichever of its keys calls; its answer, its stream's
// events and its failure hold no secret, and an answer that is no JSON once they are out is `api_failed`. Every
// refusal a session key is given is one of the fixed sentences, and none of the server's own words, a stopping daemon's
// included. Every stream under a session key (the channel's, the launch's, the stop's, an API stream) and every call in
// flight end within a second of the session's end (Privacy Policy 1.14 promises 5). The local key is answered on each
// of these as before.

import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';

import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { LicenceOffers } from '../../src/daemon/apps/key-routes.js';
import { KeyView } from '../../src/daemon/apps/key-view.js';
import { AppKeys, type AppKey } from '../../src/daemon/apps/keys.js';
import { AppRuns } from '../../src/daemon/apps/run.js';
import { SessionKeys } from '../../src/daemon/apps/session-keys.js';
import {
  SESSION_SENTENCES,
  INPUT_OFF_IN_FLIGHT,
  SWITCH_OFF_IN_FLIGHT,
  webAccessChanged,
  webInputOn,
  type SessionKey,
} from '../../src/daemon/apps/session-rules.js';
import { SessionWrites } from '../../src/daemon/apps/session-writes.js';
import { sharedUserOf } from '../../src/daemon/cloud/channel-content.js';
import { AGREEMENT_NUMBER, storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import { webAccessOf, type ChannelSettings, type WebAccess } from '../../src/daemon/cloud/channel-settings.js';
import type { Channel } from '../../src/daemon/channel/index.js';
import { ChannelStopFailed, type AgentSupervisor } from '../../src/daemon/agents/index.js';
import { HeldPrompts } from '../../src/daemon/apps/held.js';
import type { DaemonServerProps, HeldRequest } from '../../src/daemon/server.js';
import { timerSchedule } from '../../src/daemon/refusal-log/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes, type AppRunEvent, type AppRunState } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { ROSTER } from '../helpers/apps-roster.js';
import {
  COUNTER,
  expectNothingLeft,
  failureOf,
  world as apiWorld,
  type World as ApiWorld,
} from '../helpers/api-route-world.js';
import { counterDocument } from '../helpers/api-documents.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

const OK = 200;
const BAD_REQUEST_STATUS = 400;
const FORBIDDEN_STATUS = 403;
const CONFLICT_STATUS = 409;
const UNAUTHENTICATED = 401;
const TOO_MANY = 429;
const SERVICE_UNAVAILABLE = 503;
const SECRET_CHARS = 64;
const MAIN = 'c'.repeat(SECRET_CHARS);
const RELAY = 'e'.repeat(SECRET_CHARS);
const BUNDLE = 'b'.repeat(SECRET_CHARS);
const MAC = 'mac-user';
/** Two website sessions' ids and their accounts' `cal`s: 32 and 40 lowercase hex digits. */
const SID = '0123456789abcdef0123456789abcdef';
const OTHER_SID = 'fedcba9876543210fedcba9876543210';
const CAL_CHARS = 40;
const CAL = '1'.repeat(CAL_CHARS);
const OTHER_CAL = '2'.repeat(CAL_CHARS);
const DELIVERY_MS = 60_000;
/** An upload's id, 32 hex in 16 pairs; a file's sha256, 64 hex; the two people of a session test. */
const UPLOAD_PAIRS = 16;
const SHA_HEX = 64;
const BOTH_PEOPLE = 2;
const SPAN = 'a'.repeat(16);
/** A secret of the server's, and what stands for it once it is taken out. */
const SECRET = 'q9-server-secret-7';
const REDACTED = '[redacted]';
/**
 * Secrets whose JSON text is not their own text: a quote, a backslash, a newline (a PEM-shaped key), a non-ASCII
 * character. A redaction of an answer's JSON text would miss each of them (security review 1, issue 1).
 */
/** A secret of digits alone, which an answer may hold as a JSON number (security review 2). */
const DIGITS_SECRET = '73519046';
const ESCAPED_SECRETS: readonly string[] = [
  'hunter"2\\pass',
  '-----BEGIN KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAUEw\n-----END KEY-----',
  'clé-sécrète-über-長い',
];
/** The most bytes of an application's own failure message a session key is given (R122). */
const MESSAGE_BYTES = 200;

/** The guard's own fixed refusal: the guard is T10's, its sentences as they were. */
const GUARD_FORBIDDEN = 'forbidden: this credential does not reach that';
/** What a page's calls in flight at once may be, as design 5.9 says. */
const PAGE_CALLS = 8;
const CALL_MS = 15_000;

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

/** A transcript record of a user's input. */
function record(id: string, user: string, text: string): Record<string, unknown> {
  return {
    type: 'message',
    id,
    from: user,
    to: null,
    kind: 'input',
    text,
    at: '2026-12-15T10:00:00.000Z',
    conversation: `c-${id}`,
    user,
  };
}

/** A session key with its secret, as it is given once when it is made. */
type Secreted = SessionKey & { readonly secret: string };

interface World {
  readonly h: ServerHarness;
  readonly keys: AppKeys;
  readonly sessions: SessionKeys;
  readonly history: Map<string, unknown[]>;
  readonly lab: Channel;
  readonly access: { now: WebAccess };
  readonly origin: string;
  /** The relay's own key of `sid` for `slug`, its account `cal` in `role`. */
  relayKey(options?: { sid?: string; cal?: string; role?: 'owner' | 'operator'; slug?: string }): Secreted;
  /** A page's key of the same session, traded from its own origin. */
  pageKey(options?: { sid?: string; cal?: string; role?: 'owner' | 'operator' }): Secreted;
  /** A local key of `slug` for `user`. */
  localKey(slug: string, user: string): AppKey & { readonly secret: string };
  /** A request as `key` (its own Origin for a page key), or as a bearer. */
  request(
    path: string,
    as: { readonly secret: string; readonly session?: unknown } | string,
    init?: RequestInit,
  ): Promise<Response>;
}

const worlds: ServerHarness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(worlds.splice(0).map((h) => h.close()));
});

async function world(
  overrides: {
    readonly appRuns?: (real: AppRuns) => Partial<AppRuns>;
    readonly server?: Partial<DaemonServerProps>;
    readonly supervisor?: Partial<AgentSupervisor>;
  } = {},
): Promise<World> {
  const keys = new AppKeys({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => timerSchedule(run, ms),
    onError: (error) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
  });
  const sessions = new SessionKeys({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => timerSchedule(run, ms),
    onError: (error) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
    hasApi: (slug) => APPS.get(slug)?.application.api !== undefined,
    loginUser: MAC,
  });
  const view = new KeyView(keys, sessions);
  const history = new Map<string, unknown[]>();
  const real = new AppRuns({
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
  const access: { now: WebAccess } = { now: 'on' };
  const appRuns = {
    list: () => real.list(),
    run: (slug: string, user?: string) => real.run(slug, user),
    check: (slug: string) => real.check(slug),
    start: (app: LoadedApp, write: (event: AppRunEvent) => void) => real.start(app, write),
    cancel: (slug: string) => real.cancel(slug),
    ...overrides.appRuns?.(real),
  };
  const h = await serverHarness(
    { isAgentToken: () => false, hasAgentsOn: () => false, list: () => [], spend: () => [], ...overrides.supervisor },
    {
      credential: MAIN,
      relayCredential: RELAY,
      loginUser: MAC,
      appKeys: {
        openingCode: (slug, user) => keys.openingCode(slug, user),
        trade: (code) => keys.trade(code),
        find: (secret, origin) => view.find(secret, origin),
        onEnd: (id, ended) => view.onEnd(id, ended),
        end: (id) => {
          view.end(id);
        },
      },
      licenceOffers: new LicenceOffers(view),
      apps: { file: () => undefined, get: (slug) => APPS.get(slug) },
      appRuns,
      webAccess: () => access.now,
      secrets: () => [SECRET],
      ...overrides.server,
    },
  );
  worlds.push(h);
  const origin = new URL(h.base).origin;
  const made = (issued: { ok: boolean }, what: string): Secreted => {
    if (!('secret' in issued) || !('key' in issued)) throw new Error(`${what} was not made`);
    const { secret, key } = issued as { secret: string; key: AppKey };
    return { ...(key as SessionKey), secret };
  };
  return {
    h,
    keys,
    sessions,
    history,
    lab: h.channels.get('app-chat'),
    access,
    origin,
    relayKey: ({ sid = SID, cal = CAL, role = 'owner', slug = 'chat' } = {}) =>
      made(sessions.issue({ sid, cal, role, origin: null }, slug), "the relay's key"),
    pageKey: ({ sid = SID, cal = CAL, role = 'owner' } = {}) => {
      const code = sessions.openingCode({ sid, cal, role, origin }, 'chat');
      if (!code.ok) throw new Error('no opening code');
      return made(sessions.trade(code.code, origin), "the page's key");
    },
    localKey: (slug, user) => {
      const traded = present(keys.trade(keys.openingCode(slug, user)), `${slug}'s key`);
      return { ...traded.key, secret: traded.secret };
    },
    request: (path, as, init = {}) => {
      const secret = typeof as === 'string' ? as : as.secret;
      const session = typeof as === 'string' ? undefined : (as as Partial<SessionKey>).session;
      return fetch(`${h.base}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${secret}`,
          ...(session?.origin === undefined || session.origin === null ? {} : { origin: session.origin }),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
    },
  };
}

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** A stream read in order: events as they come, up to a type, and whether it has ended. */
function reading(response: Response) {
  const reader = (present(response.body, 'the stream') as ReadableStream<Uint8Array>).getReader();
  const text = new TextDecoder();
  const sse = new SseDecoder();
  const queued: unknown[] = [];
  let ended = false;
  const more = async (): Promise<boolean> => {
    const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }));
    if (chunk.done) {
      ended = true;
      return false;
    }
    queued.push(...sse.push(text.decode(chunk.value, { stream: true })));
    return true;
  };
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
  /** Everything to the stream's end. */
  const rest = async (): Promise<unknown[]> => {
    while (await more());
    return queued.splice(0);
  };
  return { until, rest, ended: () => ended, hangUp: () => reader.cancel() };
}

/** Well inside the 5 seconds the settings promise for a page's connection to end (Privacy Policy 1.14). */
const ENDS_WITHIN_MS = 1_000;

/** What a stream still sent before its end, or 'still open' when it has not ended within {@link ENDS_WITHIN_MS}. */
async function endedWithin(stream: ReturnType<typeof reading>): Promise<unknown[] | 'still open'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'still open'>((resolve) => {
    timer = setTimeout(() => {
      resolve('still open');
    }, ENDS_WITHIN_MS);
  });
  try {
    return await Promise.race([stream.rest(), late]);
  } finally {
    clearTimeout(timer);
  }
}

const marker = (lab: Channel, name: string): ((e: Record<string, unknown>) => boolean) => {
  lab.join(name, { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
  return (e) => e['agent'] === `${name}-1`;
};

describe("a session key's channel stream (R5, R122, N3)", () => {
  it('is open after a microtask and a turn of the timers, has its events, and ends when the session ends', async () => {
    const w = await world();
    const key = w.relayKey();
    const local = w.localKey('chat', MAC);
    const stream = reading(await w.request(`${Routes.channel}?name=app-chat`, key));
    const localStream = reading(await w.request(`${Routes.channel}?name=app-chat`, local.secret));
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const joined = marker(w.lab, 'early');
    expect(await stream.until('agent_joined', joined)).toEqual([{ type: 'agent_joined', agent: 'early-1' }]);
    w.sessions.endSession(SID);
    expect(await endedWithin(stream)).toEqual([]);
    // A local key is no session's: its stream goes on.
    const later = marker(w.lab, 'later');
    await localStream.until('agent_joined', later);
    await localStream.hangUp();
  });

  it("gives each person their own conversations alone, and the relay's key and a page's of one session the same events", async () => {
    const w = await world();
    const { lab } = w;
    lab.join('chat', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    const shared = sharedUserOf(OTHER_CAL);
    lab.claimUser(MAC);
    lab.claimUser(shared);
    const relay = reading(await w.request(`${Routes.channel}?name=app-chat`, w.relayKey()));
    const page = reading(await w.request(`${Routes.channel}?name=app-chat`, w.pageKey()));
    const operator = reading(
      await w.request(
        `${Routes.channel}?name=app-chat`,
        w.relayKey({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' }),
      ),
    );
    const mine = lab.postToConversation({ from: MAC, kind: 'input', text: 'the owner asks', to: 'chat-1' });
    lab.postToConversation({ from: shared, kind: 'input', text: 'the shared person asks', to: 'chat-1' });
    lab.post({
      from: 'chat-1',
      kind: 'output',
      text: 'for the owner',
      conversation: mine.conversation,
      parentSpanId: SPAN,
    });
    const end = marker(lab, 'end');
    const owners = await relay.until('agent_joined', end);
    const texts = (events: unknown[]): string[] =>
      events.flatMap((e) =>
        (e as { type: string }).type === 'message' ? [(e as { message: { text: string } }).message.text] : [],
      );
    expect(texts(owners)).toEqual(['the owner asks', 'for the owner']);
    expect(await page.until('agent_joined', end)).toEqual(owners);
    expect(texts(await operator.until('agent_joined', end))).toEqual(['the shared person asks']);
    await Promise.all([relay.hangUp(), page.hangUp(), operator.hangUp()]);
  });

  it('writes no secret, no reasoning, no tool arguments and no kind nobody decided on; a local key as before', async () => {
    const w = await world();
    const { lab } = w;
    lab.join('chat', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    lab.claimUser(MAC);
    const { conversation } = lab.postToConversation({ from: MAC, kind: 'input', text: 'hello', to: 'chat-1' });
    const watchAll = vi.spyOn(lab, 'watchAll');
    const stream = reading(await w.request(`${Routes.channel}?name=app-chat`, w.relayKey()));
    const local = reading(await w.request(`${Routes.channel}?name=app-chat`, w.localKey('chat', MAC).secret));
    await local.until('watching');
    const ids = { handle: 'chat-1', conversation, call: 'k1' };
    lab.publishModel({ type: 'model_delta', ...ids, seq: 0, text: 'thinking it over', part: 'thinking' });
    lab.publishModel({
      type: 'model_delta',
      ...ids,
      seq: 1,
      text: '{"q":1',
      part: 'tool_args',
      index: 0,
      name: 'search',
    });
    lab.publishModel({ type: 'model_delta', ...ids, seq: 2, text: `the secret is ${SECRET} indeed`, part: 'text' });
    lab.publishModel({ type: 'model_done', ...ids, outcome: 'ok', model: 'chat-model' });
    const future = { type: 'future_kind', conversation, text: 'a kind nobody decided on' };
    watchAll.mock.calls.forEach(([watcher]) => {
      watcher(future as never);
    });
    const end = marker(lab, 'end');
    const written = await stream.until('agent_joined', end);
    const text = JSON.stringify(written);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('thinking it over');
    expect(text).not.toContain('"q"');
    expect(text).not.toContain('future_kind');
    expect(text).toContain(REDACTED);
    // The local key is given the events as before: the reasoning and the kind nobody decided on among them.
    const before = JSON.stringify(await local.until('agent_joined', end));
    expect(before).toContain('thinking it over');
    expect(before).toContain(SECRET);
    await Promise.all([stream.hangUp(), local.hangUp()]);
  });
});

describe('GET /v1/apps/run under a session key (R5, R122, N5)', () => {
  it("answers the key's user and that person's own history; a local key is answered with no user, as before", async () => {
    const w = await world();
    const shared = sharedUserOf(OTHER_CAL);
    w.history.set('app-chat', [record('m1', MAC, 'the owner one'), record('m2', shared, 'shared one')]);
    const run = async (as: Parameters<World['request']>[1]): Promise<Record<string, unknown>> =>
      (await (await w.request(`${Routes.appsRun}?app=chat`, as)).json()) as Record<string, unknown>;
    const owner = await run(w.relayKey());
    expect(owner['user']).toBe(MAC);
    expect((owner['history'] as { text: string }[]).map((m) => m.text)).toEqual(['the owner one']);
    const operator = await run(w.relayKey({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' }));
    expect(operator['user']).toBe(shared);
    expect((operator['history'] as { text: string }[]).map((m) => m.text)).toEqual(['shared one']);
    const local = await run(w.localKey('chat', MAC).secret);
    expect(Object.hasOwn(local, 'user')).toBe(false);
    expect(Object.keys(local)).toEqual(['run', 'history', 'prompts']);
  });

  it('gives no answer when the session ends after the key was found and before the answer was ready', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asked = { count: 0 };
    const w = await world({
      appRuns: (real) => ({
        run: async (slug: string, user?: string) => {
          asked.count += 1;
          await gate;
          return real.run(slug, user);
        },
      }),
    });
    const answer = w.request(`${Routes.appsRun}?app=chat`, w.relayKey()).then(
      (response) => response.status,
      () => 'no answer',
    );
    await vi.waitFor(() => {
      expect(asked.count).toBe(1);
    });
    w.sessions.endSession(SID);
    release();
    expect(await answer).toBe('no answer');
    // A local key whose answer is ready after the same wait is answered.
    expect((await w.request(`${Routes.appsRun}?app=chat`, w.localKey('chat', MAC).secret)).status).toBe(OK);
  });
});

describe('POST /v1/apps/run under a session key (R122, R133)', () => {
  const RUN: AppRunState = {
    app: 'chat',
    team: 'chat_team',
    channel: 'app-chat',
    up: true,
    roster: [],
    tools: [],
    agents: [{ handle: 'director-1', member: 'director' }],
  };
  /** A launch that re-sends the owner's conversation from before a restart: none of it is a session key's to see. */
  const RESENDING: readonly AppRunEvent[] = [
    { type: 'member', name: 'director', recipe: 'chat-director' },
    { type: 'phase', phase: 'modules', detail: '~/private/folder: 3 of the owner records' },
    { type: 'resending', conversation: 'c-owner', savedAt: '2026-12-15T10:00:00.000Z' },
    {
      type: 'model_delta',
      handle: 'director-1',
      conversation: 'c-owner',
      call: 'k1',
      seq: 0,
      text: 'the owner’s re-sent words',
      part: 'text',
    },
    { type: 'settled', conversation: 'c-owner' },
    { type: 'run', run: RUN },
  ];
  /** A kind of the daemon's tomorrow, which no builder names. */
  const FUTURE = { type: 'future_kind', detail: 'the owner’s words' } as unknown as AppRunEvent;

  it('writes the member, the phase with no detail and the run, none of the re-sent conversation, and counts what it drops; a local key all of it', async () => {
    const w = await world({
      appRuns: () => ({
        check: (slug: string) => Promise.resolve(present(APPS.get(slug), slug)),
        start: (_app: LoadedApp, write: (event: AppRunEvent) => void) => {
          [FUTURE, ...RESENDING].forEach(write);
          return Promise.resolve();
        },
      }),
    });
    const events = async (as: Parameters<World['request']>[1]): Promise<unknown[]> => {
      const response = await w.request(Routes.appsRun, as, post({ app: 'chat' }));
      expect(response.status).toBe(OK);
      return reading(response).until('run');
    };
    expect(await events(w.relayKey({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' }))).toEqual([
      { type: 'member', name: 'director', recipe: 'chat-director' },
      { type: 'phase', phase: 'modules', detail: '' },
      { type: 'run', run: RUN },
    ]);
    // What it could not build is counted, and logged once the response is over: never written to the stream.
    await vi.waitFor(() => {
      expect(w.h.logger.entries.filter((entry) => entry.event === 'session.content_dropped')).toEqual([
        expect.objectContaining({ fields: { route: Routes.appsRun, channel: 'app-chat', dropped: 1 } }),
      ]);
    });
    expect(await events(w.localKey('chat', MAC).secret)).toEqual([FUTURE, ...RESENDING]);
  });
});

describe("a session key's start whose caller goes before its launch (T9 fix round 1; R237)", () => {
  it('is never launched when its request is cut while the application is checked, and says so in the log', async () => {
    const checking = Promise.withResolvers<undefined>();
    const checked = Promise.withResolvers<undefined>();
    const started: string[] = [];
    const w = await world({
      appRuns: () => ({
        check: async (slug: string) => {
          checking.resolve(undefined);
          await checked.promise;
          return present(APPS.get(slug), slug);
        },
        start: (app: LoadedApp) => {
          started.push(app.application.slug);
          return Promise.resolve();
        },
      }),
    });
    // The daemon learns the caller went when its connection closes: the test waits for that, never for time.
    const closed = Promise.withResolvers<undefined>();
    w.h.server.once('connection', (socket) => {
      socket.once('close', () => {
        closed.resolve(undefined);
      });
    });
    const cut = new AbortController();
    const answer = w.request(Routes.appsRun, w.relayKey(), { ...post({ app: 'chat' }), signal: cut.signal }).then(
      () => 'answered',
      () => 'cut',
    );
    await checking.promise;
    cut.abort();
    expect(await answer).toBe('cut');
    await closed.promise;
    checked.resolve(undefined);
    await vi.waitFor(() => {
      expect(
        w.h.logger.entries.filter((entry) => entry.event === 'apps.start_unsent').map((each) => each.fields),
      ).toEqual([{ app: 'chat' }]);
    });
    expect(started).toEqual([]);
  });
});

describe('what a session key is refused, and in which words (R2, R135)', () => {
  it("refuses another application's run and channel, the user it does not hold and an API user it states, with the guard's own words", async () => {
    const w = await world();
    const key = w.relayKey();
    const refused = async (path: string, init?: RequestInit): Promise<unknown> => {
      const response = await w.request(path, key, init);
      return { status: response.status, body: await response.json() };
    };
    const forbidden = { status: FORBIDDEN_STATUS, body: { error: GUARD_FORBIDDEN } };
    expect(await refused(`${Routes.appsRun}?app=plain`)).toEqual(forbidden);
    expect(await refused(`${Routes.channel}?name=app-plain`)).toEqual(forbidden);
    expect(await refused(Routes.conversations, post({ channel: 'app-chat', message: 'hi', user: 'ana' }))).toEqual(
      forbidden,
    );
    // The refusal's own words go to the main key alone (leftovers fix round 1, I2), never to a session key.
    const stated = { headers: { 'asha-user': 'ana' } };
    expect(await refused('/v1/apps/chat/api/counters', stated)).toEqual({
      status: FORBIDDEN_STATUS,
      body: { code: 'forbidden', message: GUARD_FORBIDDEN, retryable: false },
    });
    const local = await w.request('/v1/apps/chat/api/counters', w.localKey('chat', MAC).secret, stated);
    expect(((await local.json()) as { message: string }).message).toBe(GUARD_FORBIDDEN);
    const main = await w.request('/v1/apps/chat/api/counters', MAIN, stated);
    expect(((await main.json()) as { message: string }).message).toBe(
      'forbidden: only the relay states the user of a call',
    );
  });

  it("answers every session route's refusal with a fixed sentence, none of the server's own words", async () => {
    const w = await world({
      appRuns: (real) => ({
        run: (slug: string) =>
          slug === 'chat'
            ? Promise.resolve({
                refused: {
                  status: 404,
                  body: { error: 'unknown application "chat" in ~/apps/chat', reason: 'unknown_app' },
                },
              } as never)
            : real.run(slug),
        check: () => Promise.resolve({ status: 409, body: { error: 'team chat_team not installed' } } as never),
      }),
    });
    const key = w.relayKey();
    const cases: [string, RequestInit | undefined][] = [
      [`${Routes.appsRun}?app=chat`, undefined],
      [Routes.appsRun, post({ app: 'chat' })],
      [Routes.appsRun, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' }],
      [Routes.appsRun, post({ app: 'chat', extra: '~/a/host/path' })],
      [Routes.channelStop, post({ channel: 'app-chat', source: 'portal' })],
      [Routes.channelStop, post({ channel: 7 })],
      [Routes.conversations, post({ channel: 'app-chat' })],
      [Routes.conversations, post({ channel: 'app-chat', message: 'hi', attachments: 'no' })],
      [Routes.portalErrors, post({ reason: 'not-a-reason' })],
    ];
    const answers: { status: number; error: string }[] = [];
    for (const [path, init] of cases) {
      const response = await w.request(path, key, init);
      answers.push({ status: response.status, error: ((await response.json()) as { error: string }).error });
    }
    const sentences = new Set([...SESSION_SENTENCES, GUARD_FORBIDDEN]);
    expect(answers.filter((answer) => !sentences.has(answer.error))).toEqual([]);
    expect(answers.every((answer) => answer.status >= 400)).toBe(true);
    const all = JSON.stringify(answers);
    ['~/', 'chat_team', 'app-chat', 'not-a-reason', 'attachments', '"chat"'].forEach((word) => {
      expect(all).not.toContain(word);
    });
  });
});

describe("the team's stop is the owner's alone (R255)", () => {
  it("refuses a shared person's relay key, page key and local key on POST /v1/channel/stop with the guard's words, and cancels and stops nothing; the owner's keys stop it", async () => {
    const stops: string[] = [];
    const cancels: string[] = [];
    const w = await world({
      appRuns: (real) => ({
        cancel: (slug: string) => {
          cancels.push(slug);
          return real.cancel(slug);
        },
      }),
      supervisor: {
        hasAgentsOn: () => true,
        agentsOn: () => ['director-1'],
        stopChannel: (channel: string) => {
          stops.push(channel);
          return Promise.resolve(['director-1']);
        },
      },
      server: { stopIdleModels: () => Promise.resolve([]) },
    });
    const shared = { sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' as const };
    const stop = post({ channel: 'app-chat', source: 'portal' });
    const theirs = [w.relayKey(shared), w.pageKey(shared), w.localKey('chat', sharedUserOf(OTHER_CAL))];
    const answers: unknown[] = [];
    for (const key of theirs) {
      const response = await w.request(Routes.channelStop, key, stop);
      answers.push({ status: response.status, body: await response.json() });
    }
    expect(answers).toEqual(theirs.map(() => ({ status: FORBIDDEN_STATUS, body: { error: GUARD_FORBIDDEN } })));
    expect({ stops, cancels }).toEqual({ stops: [], cancels: [] });
    // The owner's session key and this Mac's local key stop the team, as before.
    for (const key of [w.relayKey(), w.localKey('chat', MAC)]) {
      const stream = reading(await w.request(Routes.channelStop, key, stop));
      expect((await stream.until('stopped')).at(-1)).toMatchObject({ type: 'stopped', channel: 'app-chat' });
    }
    expect({ stops, cancels }).toEqual({ stops: ['app-chat', 'app-chat'], cancels: ['chat', 'chat'] });
  });
});

describe('a licence agreement on the website is the owner\'s alone (docs/plans/chat.md, "First run on the website")', () => {
  const OFFER = {
    licences: [{ id: 'apache-2.0', models: [{ id: 'm', source: 'https://example.org/LICENSE', fingerprint: 'f' }] }],
    notices: [],
    digest: 'd'.repeat(SHA_HEX),
  };
  const REFUSED: AppRunEvent = {
    type: 'error',
    reason: 'licences_not_agreed',
    detail: 'not agreed',
    agreement: OFFER,
  };

  /** A world whose every start is refused for OFFER, and whose agreement records each yes it is given. */
  async function agreeing(
    answer: unknown = { ok: true, file: { agreements: [{ how: 'website', secret: SECRET }] } },
  ): Promise<{ readonly w: World; readonly agreed: unknown[] }> {
    const agreed: unknown[] = [];
    const w = await world({
      appRuns: () => ({
        start: (_app: LoadedApp, write: (event: AppRunEvent) => void) => {
          write(REFUSED);
          return Promise.resolve();
        },
      }),
      supervisor: {
        licences: {
          agree: (request: unknown) => {
            agreed.push(request);
            return Promise.resolve(answer);
          },
        },
      } as unknown as Partial<AgentSupervisor>,
    });
    return { w, agreed };
  }

  /** A start under `key`, read to its end: what records the offer to that key. */
  const started = async (w: World, key: Secreted): Promise<void> => {
    await reading(await w.request(Routes.appsRun, key, post({ app: 'chat' }))).rest();
  };

  it("takes the owner's yes to what its own start showed it, recorded as the website's, and answers only that it was saved", async () => {
    const { w, agreed } = await agreeing();
    const owner = w.relayKey();
    await started(w, owner);
    // As the relay sends it: the application named in the query, the body closed.
    const response = await w.request(`${Routes.licences}?app=chat`, owner, post({ how: 'portal', agreement: OFFER }));
    expect({ status: response.status, body: await response.json() }).toEqual({ status: OK, body: { ok: true } });
    expect(agreed).toEqual([{ how: 'website', agreement: OFFER }]);
    // Who agreed, for an audit: the session's account, as the relay's own call line names it (the review's Minor 3).
    expect(
      w.h.logger.entries.filter((entry) => entry.event === 'licences.website_agreed').map((e) => e.fields),
    ).toEqual([{ cal: CAL, app: 'chat', digest: OFFER.digest }]);
  });

  it("tells the owner's session a 409 in its fixed sentence and reason, never the lists to ask again (R135; the review's Minor 4)", async () => {
    const { w } = await agreeing({
      ok: false,
      conflict: { error: 'the lists changed', reason: 'agreement_changed', agreement: OFFER },
    });
    const owner = w.relayKey();
    await started(w, owner);
    const response = await w.request(`${Routes.licences}?app=chat`, owner, post({ how: 'website', agreement: OFFER }));
    const body = (await response.json()) as Record<string, unknown>;
    expect([response.status, body['reason'], Object.hasOwn(body, 'agreement')]).toEqual([
      CONFLICT_STATUS,
      'agreement_changed',
      false,
    ]);
    expect(SESSION_SENTENCES).toContain(body['error']);
  });

  it("refuses a shared person's key before its body is read: a body that is no agreement is 403 too, never 400 (the review's Minor 8)", async () => {
    const { w, agreed } = await agreeing();
    const response = await w.request(
      `${Routes.licences}?app=chat`,
      w.relayKey({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' }),
      post({ nonsense: true }),
    );
    expect([response.status, await response.json()]).toEqual([FORBIDDEN_STATUS, { error: GUARD_FORBIDDEN }]);
    expect(agreed).toEqual([]);
  });

  it("refuses the owner's key that names another application in the query, and records nothing", async () => {
    const { w, agreed } = await agreeing();
    const owner = w.relayKey();
    await started(w, owner);
    const response = await w.request(`${Routes.licences}?app=notes`, owner, post({ how: 'website', agreement: OFFER }));
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: FORBIDDEN_STATUS,
      body: { error: GUARD_FORBIDDEN },
    });
    expect(agreed).toEqual([]);
  });

  it("refuses a shared person's relay key and page key with the guard's words, even for what their own start showed them, and records nothing", async () => {
    const { w, agreed } = await agreeing();
    const shared = { sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' as const };
    const theirs = [w.relayKey(shared), w.pageKey(shared)];
    const answers: unknown[] = [];
    for (const key of theirs) {
      await started(w, key);
      const response = await w.request(Routes.licences, key, post({ how: 'website', agreement: OFFER }));
      answers.push({ status: response.status, body: await response.json() });
    }
    expect(answers).toEqual(theirs.map(() => ({ status: FORBIDDEN_STATUS, body: { error: GUARD_FORBIDDEN } })));
    expect(agreed).toEqual([]);
  });

  it("refuses the owner's key an agreement its own start did not show it", async () => {
    const { w, agreed } = await agreeing();
    const response = await w.request(Routes.licences, w.relayKey(), post({ how: 'website', agreement: OFFER }));
    expect(response.status).toBe(FORBIDDEN_STATUS);
    expect(agreed).toEqual([]);
  });

  it("tells the owner's page on GET /v1/apps/run that it may agree, and a shared person's page and a local key nothing of it", async () => {
    const w = await world();
    const run = async (as: Parameters<World['request']>[1]): Promise<Record<string, unknown>> =>
      (await (await w.request(`${Routes.appsRun}?app=chat`, as)).json()) as Record<string, unknown>;
    expect((await run(w.relayKey()))['agree']).toBe(true);
    expect((await run(w.pageKey()))['agree']).toBe(true);
    const operator = await run(w.relayKey({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' }));
    expect(Object.hasOwn(operator, 'agree')).toBe(false);
    expect(Object.hasOwn(await run(w.localKey('chat', MAC).secret), 'agree')).toBe(false);
  });
});

describe('the API under a session key (R122, S3)', () => {
  /** The API's world with a session's keys in its view, the server's secret being SECRET. */
  async function sessionWorld(): Promise<{
    readonly w: ApiWorld;
    readonly writes: SessionWrites;
    readonly sessions: SessionKeys;
    readonly relay: string;
    readonly page: { readonly secret: string; readonly origin: string };
    readonly local: string;
    /** The relay's key of a shared person's session (R255). */
    readonly shared: string;
  }> {
    const local = new AppKeys({
      now: () => Date.now(),
      random: (bytes) => randomBytes(bytes),
      setTimer: () => () => undefined,
      onError: (error) => {
        throw error;
      },
    });
    const sessions = new SessionKeys({
      now: () => Date.now(),
      random: (bytes) => randomBytes(bytes),
      setTimer: () => () => undefined,
      onError: (error) => {
        throw error;
      },
      hasApi: (slug) => slug === 'chat',
      loginUser: MAC,
    });
    const view = new KeyView(local, sessions);
    const writes = new SessionWrites();
    const w = await apiWorld({
      overrides: {
        sessionWrites: writes,
        appKeys: {
          openingCode: (slug, user) => local.openingCode(slug, user),
          trade: (code) => local.trade(code),
          find: (secret, origin) => view.find(secret, origin),
          onEnd: (id, ended) => view.onEnd(id, ended),
          end: (id) => {
            view.end(id);
          },
        },
        licenceOffers: new LicenceOffers(view),
        secrets: () => [SECRET, ...ESCAPED_SECRETS, DIGITS_SECRET],
      },
    });
    const origin = new URL(w.h.base).origin;
    const relay = sessions.issue({ sid: SID, cal: CAL, role: 'owner', origin: null }, 'chat');
    const code = sessions.openingCode({ sid: SID, cal: CAL, role: 'owner', origin }, 'chat');
    if (!relay.ok || !code.ok) throw new Error('no session keys');
    const page = sessions.trade(code.code, origin);
    if (!page.ok) throw new Error('no page key');
    const traded = present(local.trade(local.openingCode('chat', MAC)), 'the local key');
    const shared = sessions.issue({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator', origin: null }, 'chat');
    if (!shared.ok) throw new Error("no shared person's key");
    return {
      w,
      writes,
      sessions,
      relay: relay.secret,
      page: { secret: page.secret, origin },
      local: traded.secret,
      shared: shared.secret,
    };
  }

  it("lets a shared person stop their own reply through the application's API, while their stop of the team is refused (R255)", async () => {
    const { w, shared } = await sessionWorld();
    try {
      const counter = counterDocument();
      const document = {
        ...counter,
        paths: {
          ...(counter['paths'] as Record<string, unknown>),
          '/sessions/{id}/stop': {
            post: {
              operationId: 'stopReply',
              summary: "Stops the chat's reply that is being written.",
              parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', minLength: 1 } }],
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { reply: { type: 'string', minLength: 1 } } },
                  },
                },
              },
              responses: {
                '200': {
                  description: 'The answer.',
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: { stopped: { type: 'boolean' } },
                        required: ['stopped'],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      };
      const agent = await w.serve(undefined, document);
      const team = await w.page(Routes.channelStop, shared, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'app-chat', source: 'portal' }),
      });
      expect({ status: team.status, body: await team.json() }).toEqual({
        status: FORBIDDEN_STATUS,
        body: { error: GUARD_FORBIDDEN },
      });
      const reply = w.page('/v1/apps/chat/api/sessions/s1/stop', shared, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reply: 'r1' }),
      });
      const call = await agent.call();
      expect(call).toMatchObject({
        operation: 'stopReply',
        user: sharedUserOf(OTHER_CAL),
        params: { id: 's1' },
        body: { reply: 'r1' },
      });
      await agent.post(call.id, { status: 200, body: { stopped: true } });
      const answered = await reply;
      expect({ status: answered.status, body: await answered.json() }).toEqual({ status: OK, body: { stopped: true } });
      agent.close();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("cuts a website session's writes in flight, the page key's and the relay key's, told they may have run and the agent told to cancel; a read and a local key's write go on (T11 fix round, R237)", async () => {
    const { w, writes, relay, page, local } = await sessionWorld();
    try {
      const agent = await w.serve();
      const create = (bearer: string, init: RequestInit = {}): Promise<Response> =>
        w.page('/v1/apps/chat/api/counters', bearer, {
          ...init,
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
          body: JSON.stringify({ name: 'x' }),
        });
      const pageWrite = create(page.secret, { headers: { origin: page.origin } });
      const pageCall = await agent.call();
      const relayWrite = create(relay);
      const relayCall = await agent.call();
      const read = w.page('/v1/apps/chat/api/counters/c1', relay);
      const readCall = await agent.call();
      const localWrite = create(local);
      const localCall = await agent.call();
      writes.cutAll(INPUT_OFF_IN_FLIGHT);
      expect([await failureOf(await pageWrite), await failureOf(await relayWrite)]).toEqual([
        { status: FORBIDDEN_STATUS, body: INPUT_OFF_IN_FLIGHT },
        { status: FORBIDDEN_STATUS, body: INPUT_OFF_IN_FLIGHT },
      ]);
      const cancelled = [await agent.next(), await agent.next()].map((event) =>
        event?.type === 'api_cancel' ? event.id : String(event?.type),
      );
      expect(cancelled.toSorted(byCodeUnit)).toEqual([pageCall.id, relayCall.id].toSorted(byCodeUnit));
      await agent.post(readCall.id, { status: 200, body: COUNTER });
      await agent.post(localCall.id, { status: 200, body: COUNTER });
      expect([(await read).status, (await localWrite).status]).toEqual([OK, OK]);
      expect(writes.count()).toBe(0);
      agent.close();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("counts the relay's key and the page's of one session as one page: the ninth call is busy, a local key goes on", async () => {
    const { w, relay, page, local } = await sessionWorld();
    try {
      const agent = await w.serve();
      const held = Array.from({ length: PAGE_CALLS }, (_, i) =>
        i % 2 === 0
          ? w.page('/v1/apps/chat/api/counters/c1', relay)
          : w.page('/v1/apps/chat/api/counters/c1', page.secret, { headers: { origin: page.origin } }),
      );
      const ids: string[] = [];
      for (let i = 0; i < PAGE_CALLS; i += 1) ids.push((await agent.call()).id);
      // The ninth is answered at once, and never sent to the agent: which of the two comes first is the test.
      const ninthAnswer = w.page('/v1/apps/chat/api/counters/c1', relay);
      const toAgent = agent.call();
      const first = await Promise.race([ninthAnswer.then(() => 'answered'), toAgent.then(() => 'sent to the agent')]);
      expect(first).toBe('answered');
      const ninth = await failureOf(await ninthAnswer);
      expect(ninth).toEqual({
        status: TOO_MANY,
        body: {
          code: 'busy',
          message: present(
            SESSION_SENTENCES.find((each) => each.startsWith('Too many calls')),
            'the busy sentence',
          ),
          retryable: true,
          retryAfterMs: CALL_MS,
        },
      });
      const elsewhere = w.page('/v1/apps/chat/api/counters/c1', local);
      const sent = await toAgent;
      await agent.post(sent.id, { status: 200, body: COUNTER });
      expect((await elsewhere).status).toBe(OK);
      await Promise.all(ids.map((id) => agent.post(id, { status: 200, body: COUNTER })));
      await Promise.all(held);
      agent.close();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("takes the secrets out of an answer, escaped ones and a cut one's end too; a local key as before", async () => {
    const { w, relay, local } = await sessionWorld();
    try {
      const agent = await w.serve();
      const answered = async (bearer: string, body: unknown, status = 200): Promise<unknown> => {
        const pending = w.page('/v1/apps/chat/api/counters/c1', bearer);
        const call = await agent.call();
        await agent.post(call.id, { status, body });
        return failureOf(await pending);
      };
      const holding = { id: 'c1', name: `named ${SECRET}`, count: 0 };
      expect(await answered(relay, holding)).toEqual({
        status: OK,
        body: { id: 'c1', name: `named ${REDACTED}`, count: 0 },
      });
      expect(await answered(local, holding)).toEqual({ status: OK, body: holding });
      const own = {
        code: 'beans_gone',
        message: `the beans of ${SECRET} are gone ${'x'.repeat(300)}`,
        retryable: false,
      };
      // An application's answer of a failure status is its own answer: its secret taken out, its words its own.
      const told = (await answered(relay, own, 409)) as { status: number; body: { message: string; code: string } };
      expect(told.body.code).toBe('beans_gone');
      expect(told.body.message).toBe(own.message.replace(SECRET, REDACTED));
      // A secret of digits alone as a JSON number: no string holds it, and it is taken out all the same.
      expect(await answered(relay, { id: 'c1', name: 'n', count: Number(DIGITS_SECRET) })).toEqual({
        status: OK,
        body: { id: 'c1', name: 'n', count: REDACTED },
      });
      // A secret whose JSON text is escaped, in a value and at a string's end: taken out of the value itself.
      for (const secret of ESCAPED_SECRETS) {
        const escaped = { id: 'c1', name: `named ${secret} here`, count: 0 };
        expect(await answered(relay, escaped)).toEqual({
          status: OK,
          body: { id: 'c1', name: `named ${REDACTED} here`, count: 0 },
        });
        const cut = { id: 'c1', name: `ends with ${secret.slice(0, -2)}`, count: 0 };
        expect(await answered(relay, cut)).toEqual({
          status: OK,
          body: { id: 'c1', name: `ends with ${REDACTED}`, count: 0 },
        });
        expect(await answered(local, escaped)).toEqual({ status: OK, body: escaped });
      }

      agent.close();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('answers a call in flight 401 in its fixed sentence and ends a stream when every session key ends, as apps off does', async () => {
    const { w, sessions, relay, page } = await sessionWorld();
    try {
      const agent = await w.serve();
      const call = w.page('/v1/apps/chat/api/counters/c1', relay);
      await agent.call();
      const stream = w.page('/v1/apps/chat/api/changes', page.secret, { headers: { origin: page.origin } });
      await agent.call();
      const streamed = reading(await stream);
      sessions.endAll();
      const ended = await failureOf(await call);
      expect(ended).toEqual({
        status: UNAUTHENTICATED,
        body: {
          code: 'unauthenticated',
          message: present(
            SESSION_SENTENCES.find((each) => each.startsWith('The key is not valid')),
            'the sentence',
          ),
          retryable: false,
        },
      });
      expect(await endedWithin(streamed)).toEqual([{ type: 'end', failure: ended.body }]);
      agent.close();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("gives a container's own failure of a stream its code and words cleaned and cut to 200 bytes at a character's edge, with nothing after", async () => {
    const { w, relay } = await sessionWorld();
    try {
      const agent = await w.serve();
      const failed = async (message: string): Promise<{ code: string; message: string } | undefined> => {
        const response = w.page('/v1/apps/chat/api/changes', relay);
        const call = await agent.call();
        const reader = reading(await response);
        await agent.post(call.id, { status: 409, body: { code: 'beans_gone', message, retryable: false } });
        const [end] = (await reader.until('end')) as { failure?: { code: string; message: string } }[];
        return end?.failure;
      };
      const long = await failed(`the beans of ${SECRET} are gone ${'x'.repeat(300)}`);
      expect(long?.code).toBe('beans_gone');
      expect(long?.message.startsWith(`the beans of ${REDACTED} are gone x`)).toBe(true);
      expect(Buffer.byteLength(long?.message ?? '')).toBe(MESSAGE_BYTES);
      expect(await failed('é'.repeat(MESSAGE_BYTES))).toEqual({
        code: 'beans_gone',
        message: 'é'.repeat(MESSAGE_BYTES / 2),
        retryable: false,
      });
      agent.close();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("takes the secrets out of a stream's events, escaped ones too", async () => {
    const { w, relay } = await sessionWorld();
    try {
      const agent = await w.serve();
      const response = w.page('/v1/apps/chat/api/changes', relay);
      const call = await agent.call();
      expect(call.operation).toBe('watchCounters');
      const reader = reading(await response);
      await agent.postEvents(call.id, { events: [{ at: 'a.1', event: { kind: 'created', id: SECRET } }] });
      expect(await reader.until('event')).toEqual([
        { type: 'event', at: 'a.1', event: { kind: 'created', id: REDACTED } },
      ]);
      const escaped = ESCAPED_SECRETS.map((secret, i) => ({
        at: `b.${String(i)}`,
        event: { kind: 'changed', id: `id ${secret} here` },
      }));
      await agent.postEvents(call.id, { events: escaped });
      expect(await reader.until('event', (e) => e['at'] === `b.${String(ESCAPED_SECRETS.length - 1)}`)).toEqual(
        escaped.map(({ at }) => ({ type: 'event', at, event: { kind: 'changed', id: `id ${REDACTED} here` } })),
      );
      await agent.postEvents(call.id, { events: [], end: true });
      expect(await reader.until('end')).toEqual([{ type: 'end' }]);
      agent.close();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("takes the secrets out of a stream line's position and a reset's (security review 2, G4)", async () => {
    const { w, relay } = await sessionWorld();
    try {
      const agent = await w.serve();
      const reader = reading(await w.page('/v1/apps/chat/api/changes', relay));
      const call = await agent.call();
      // A position is printable ASCII: the quoted secret's quote and backslash among it.
      const quoted = present(ESCAPED_SECRETS[0], 'the quoted secret');
      await agent.postEvents(call.id, {
        events: [
          { at: `p.${SECRET}`, event: { kind: 'created', id: 'c1' } },
          { at: `r.${quoted}.1`, reset: true },
        ],
      });
      expect(await reader.until('reset')).toEqual([
        { type: 'event', at: `p.${REDACTED}`, event: { kind: 'created', id: 'c1' } },
        { type: 'reset', at: `r.${REDACTED}.1` },
      ]);
      await agent.postEvents(call.id, { events: [], end: true });
      await reader.until('end');
      agent.close();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('a write admitted just before its session ended does nothing (security review 1, issue 4)', () => {
  /** A gate a test opens: what an await of the daemon's waits on. */
  function gate(): { readonly opened: Promise<void>; open(): void } {
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return {
      opened,
      open: () => {
        open();
      },
    };
  }

  it("starts no team for POST /v1/apps/run when the session ends during the application's check", async () => {
    const checked = gate();
    const asked = { checks: 0, starts: 0 };
    const w = await world({
      appRuns: () => ({
        check: async (slug: string) => {
          asked.checks += 1;
          await checked.opened;
          return present(APPS.get(slug), slug);
        },
        start: () => {
          asked.starts += 1;
          return Promise.resolve();
        },
      }),
    });
    const answer = w.request(Routes.appsRun, w.relayKey(), post({ app: 'chat' })).then(
      (response) => response.status,
      () => 'no answer',
    );
    await vi.waitFor(() => {
      expect(asked.checks).toBe(1);
    });
    w.sessions.endSession(SID);
    checked.open();
    expect(await answer).toBe('no answer');
    expect(asked.starts).toBe(0);
    // A local key's start after the same wait goes on, as before.
    const local = await w.request(Routes.appsRun, w.localKey('chat', MAC).secret, post({ app: 'chat' }));
    await reading(local).rest();
    expect(asked.starts).toBe(1);
  });

  /** What a session key's write is refused, before its answer began, when the website's input goes: its fixed sentence. */
  const INPUT_OFF_REFUSED = {
    code: 'input_off',
    message: present(
      SESSION_SENTENCES.find((each) => each.startsWith("This server's channels are watch only")),
      'the input_off sentence',
    ),
    retryable: false,
  };

  it("refuses a start (POST /v1/apps/run) cut by the website's input while its check runs, in the access's sentence, and launches nothing (R245)", async () => {
    const checked = gate();
    const asked = { checks: 0, starts: 0 };
    const writes = new SessionWrites();
    const w = await world({
      appRuns: () => ({
        check: async (slug: string) => {
          asked.checks += 1;
          await checked.opened;
          return present(APPS.get(slug), slug);
        },
        start: () => {
          asked.starts += 1;
          return Promise.resolve();
        },
      }),
      server: { sessionWrites: writes },
    });
    const answer = w.request(Routes.appsRun, w.relayKey(), post({ app: 'chat' }));
    await vi.waitFor(() => {
      expect(asked.checks).toBe(1);
    });
    // The check returns in the same turn as the cut, before the refused answer's connection has closed.
    writes.cutAll(INPUT_OFF_IN_FLIGHT);
    checked.open();
    const response = await answer;
    expect([response.status, await response.json()]).toEqual([FORBIDDEN_STATUS, INPUT_OFF_REFUSED]);
    // The start's own look after its check: unsent, so no team is started for it.
    await vi.waitFor(() => {
      expect(w.h.logger.events()).toContain('apps.start_unsent');
    });
    expect([asked.starts, writes.count()]).toEqual([0, 0]);
  });

  it("refuses a held start (POST /v1/conversations) cut by the website's input during its check, holding no prompt and starting nothing (R245)", async () => {
    const checked = gate();
    const asked = { checks: 0, starts: 0 };
    const writes = new SessionWrites();
    const heldLog = new RecordingLogger();
    const held = new HeldPrompts<HeldRequest>({
      start: () => {
        asked.starts += 1;
        return new Promise<void>(() => undefined);
      },
      bring: () => Promise.reject(new Error('not this test')),
      post: () => {
        throw new Error('not this test');
      },
      now: () => Date.now(),
      schedule: new ManualSchedule().schedule,
      logger: heldLog,
    });
    const w = await world({
      appRuns: () => ({
        check: async (slug: string) => {
          asked.checks += 1;
          await checked.opened;
          return present(APPS.get(slug), slug);
        },
      }),
      server: { held, sessionWrites: writes },
    });
    const body = { channel: 'app-chat', message: 'hello', key: 'k1', start: true };
    const answer = w.request(Routes.conversations, w.relayKey(), post(body));
    await vi.waitFor(() => {
      expect(asked.checks).toBe(1);
    });
    // The check returns in the same turn as the cut, before the refused answer's connection has closed.
    writes.cutAll(INPUT_OFF_IN_FLIGHT);
    checked.open();
    const response = await answer;
    expect([response.status, await response.json()]).toEqual([FORBIDDEN_STATUS, INPUT_OFF_REFUSED]);
    // The prompt's own end after its check: let go as failed, never started.
    await vi.waitFor(() => {
      expect(heldLog.entries.filter((entry) => entry.event === 'apps.prompt_not_sent')).toHaveLength(1);
    });
    expect([held.of('chat', MAC), asked.starts]).toEqual([[], 0]);
  });

  it("tells a send of the owner and of a shared person whose attachment's copy is held across the input going off not_sent, ends it whole, and posts neither (R245; the second review's I3)", async () => {
    const copied = gate();
    const writes = new SessionWrites();
    const shared = sharedUserOf(OTHER_CAL);
    const upload = 'a1'.repeat(UPLOAD_PAIRS);
    const asked = { copies: 0, used: 0 };
    const w = await world({
      server: {
        sessionWrites: writes,
        // The upload each person named, kept for them on the channel; its bytes are never read here.
        uploads: {
          find: (channel: string, user: string | undefined, id: string) =>
            Promise.resolve({
              id,
              channel,
              user: present(user, 'the user a send names'),
              files: [{ name: 'note.txt', size: 1, sha256: 'b'.repeat(SHA_HEX) }],
              until: '2099-01-01T00:00:00.000Z',
              sent: false,
            }),
          body: () => (async function* () {})(),
          refused: () => Promise.resolve(),
          went: () => Promise.resolve(),
          keep: () => () => undefined,
        } as unknown as DaemonServerProps['uploads'],
        // The copy into the channel's space, held open until the test lets it finish: the window before the post.
        files: {
          exists: () => true,
          upload: async () => {
            asked.copies += 1;
            await copied.opened;
            return { ok: true, answer: { upload: 'p1' } };
          },
          claim: () => ({ ok: true, attachments: [] }),
          used: () => {
            asked.used += 1;
          },
          refused: () => undefined,
        } as unknown as DaemonServerProps['files'],
      },
    });
    w.lab.join('chat', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    const send = async (key: Secreted, user: string, message: string): Promise<ReturnType<typeof reading>> =>
      reading(
        await w.request(Routes.conversations, key, post({ channel: 'app-chat', user, message, attachments: upload })),
      );
    const streams = [
      await send(w.relayKey(), MAC, 'owner-copy-held'),
      await send(w.relayKey({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' }), shared, 'shared-copy-held'),
    ];
    await vi.waitFor(() => {
      expect(asked.copies).toBe(BOTH_PEOPLE);
    });
    writes.cutAll(INPUT_OFF_IN_FLIGHT);
    const told = await Promise.all(streams.map((stream) => stream.rest()));
    expect(told.map((events) => events.at(-1))).toEqual(
      told.map(() => ({ type: 'not_sent', reason: 'switch_off', detail: expect.any(String) as unknown })),
    );
    copied.open();
    await vi.waitFor(() => {
      expect(writes.count()).toBe(0);
    });
    expect([asked.used, w.h.logger.events().filter((event) => event === 'conversation.started')]).toEqual([0, []]);
  });

  it('starts no held prompt for POST /v1/conversations when the session ends during the check', async () => {
    const checked = gate();
    const asked = { checks: 0, starts: 0 };
    const held = new HeldPrompts<HeldRequest>({
      start: () => {
        asked.starts += 1;
        return new Promise<void>(() => undefined);
      },
      bring: () => Promise.reject(new Error('not this test')),
      post: () => {
        throw new Error('not this test');
      },
      now: () => Date.now(),
      schedule: new ManualSchedule().schedule,
      logger: new RecordingLogger(),
    });
    const w = await world({
      appRuns: () => ({
        check: async (slug: string) => {
          asked.checks += 1;
          await checked.opened;
          return present(APPS.get(slug), slug);
        },
      }),
      server: { held },
    });
    const body = { channel: 'app-chat', message: 'hello', key: 'k1', start: true };
    const answer = w.request(Routes.conversations, w.relayKey(), post(body)).then(
      (response) => response.status,
      () => 'no answer',
    );
    await vi.waitFor(() => {
      expect(asked.checks).toBe(1);
    });
    w.sessions.endSession(SID);
    checked.open();
    expect(await answer).toBe('no answer');
    await vi.waitFor(() => {
      expect(held.of('chat', MAC)).toEqual([]);
    });
    expect(asked.starts).toBe(0);
  });

  it('stops nothing for POST /v1/channel/stop when the session ends while its body comes', async () => {
    const asked = { stops: 0 };
    const w = await world({
      supervisor: {
        hasAgentsOn: () => true,
        agentsOn: () => ['director-1'],
        stopChannel: () => {
          asked.stops += 1;
          return Promise.resolve(['director-1']);
        },
      },
      server: { stopIdleModels: () => Promise.resolve([]) },
    });
    const url = new URL(w.h.base);
    const text = JSON.stringify({ channel: 'app-chat', source: 'portal' });
    const request = httpRequest({
      host: url.hostname,
      port: Number(url.port),
      method: 'POST',
      path: Routes.channelStop,
      headers: {
        authorization: `Bearer ${w.relayKey().secret}`,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(text)),
      },
    });
    const closed = new Promise<string>((resolve) => {
      request.on('response', (incoming) => {
        resolve(String(incoming.statusCode));
      });
      request.on('error', () => {
        resolve('no answer');
      });
    });
    request.write(text.slice(0, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    w.sessions.endSession(SID);
    request.end(text.slice(10));
    expect(await closed).toBe('no answer');
    expect(asked.stops).toBe(0);
    // An ordinary end, no defect of the daemon's: said once at info, nothing at error (security review 2).
    await vi.waitFor(() => {
      expect(w.h.logger.entries.filter((entry) => entry.event === 'http.session_ended')).toEqual([
        {
          level: 'info',
          event: 'http.session_ended',
          fields: { method: 'POST', url: Routes.channelStop },
        },
      ]);
    });
    expect(w.h.logger.entries.filter((entry) => entry.level === 'error')).toEqual([]);
  });
});

describe('web search setup on the website is the owner\'s alone (docs/plans/chat.md, "Capabilities")', () => {
  /** A world whose setup records what reached it, and who it was told was asking. */
  async function setting(): Promise<{ readonly w: World; readonly reached: unknown[] }> {
    const reached: unknown[] = [];
    const w = await world({
      server: {
        moduleSetup: {
          status: (slug, owner) => {
            reached.push({ status: slug, owner });
            return Promise.resolve({ status: OK, body: { owner, capabilities: [] } });
          },
          save: (slug, body) => {
            reached.push({ save: slug, body });
            return Promise.resolve({ status: OK, body: { id: 'web-search', on: true, restart: false } });
          },
          test: (slug, body) => {
            reached.push({ test: slug, body });
            return Promise.resolve({ status: OK, body: { ok: true, lines: [] } });
          },
        },
      },
    });
    return { w, reached };
  }
  const SHARED = { sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' as const };
  const KEY_BODY = { capability: 'web-search', values: { TAVILY_API_KEY: 'tvly-test-not-a-real-key' } };

  it("takes the owner's key, limits and test, as the relay sends them, and tells the owner the whole state", async () => {
    const { w, reached } = await setting();
    const owner = w.relayKey();
    expect((await w.request(`${Routes.modulesSetup}?app=chat`, owner)).status).toBe(OK);
    expect((await w.request(`${Routes.modulesSetup}?app=chat`, owner, post(KEY_BODY))).status).toBe(OK);
    expect((await w.request(`${Routes.modulesTest}?app=chat`, owner, post({ capability: 'web-search' }))).status).toBe(
      OK,
    );
    expect(reached).toEqual([
      { status: 'chat', owner: true },
      { save: 'chat', body: KEY_BODY },
      { test: 'chat', body: { capability: 'web-search' } },
    ]);
  });

  it("refuses a shared person's relay key and page key the key and the test before their bodies are read, and tells them on or off alone", async () => {
    const { w, reached } = await setting();
    const theirs = [w.relayKey(SHARED), w.pageKey(SHARED), w.localKey('chat', sharedUserOf(OTHER_CAL))];
    const answers: unknown[] = [];
    for (const key of theirs) {
      for (const route of [Routes.modulesSetup, Routes.modulesTest]) {
        const response = await w.request(`${route}?app=chat`, key, post({ nonsense: true }));
        answers.push({ status: response.status, body: await response.json() });
      }
    }
    expect(answers).toEqual(
      theirs.flatMap(() => [0, 1].map(() => ({ status: FORBIDDEN_STATUS, body: { error: GUARD_FORBIDDEN } }))),
    );
    expect(reached).toEqual([]);
    expect((await w.request(`${Routes.modulesSetup}?app=chat`, w.relayKey(SHARED))).status).toBe(OK);
    expect(reached).toEqual([{ status: 'chat', owner: false }]);
  });

  it("refuses the owner's key that names another application, or none", async () => {
    const { w, reached } = await setting();
    const owner = w.relayKey();
    expect((await w.request(`${Routes.modulesSetup}?app=notes`, owner, post(KEY_BODY))).status).toBe(FORBIDDEN_STATUS);
    expect((await w.request(Routes.modulesSetup, owner, post(KEY_BODY))).status).toBe(BAD_REQUEST_STATUS);
    expect(reached).toEqual([]);
  });
});

describe('what no session key is given of another person or of the daemon (security review 1, issue 2)', () => {
  it('lists its own application alone on GET /v1/apps, and the main key every one, as before', async () => {
    const w = await world();
    const slugs = async (as: Parameters<World['request']>[1]): Promise<string[]> =>
      ((await (await w.request(Routes.apps, as)).json()) as { apps: { slug: string }[] }).apps.map((app) => app.slug);
    expect(await slugs(w.relayKey())).toEqual(['chat']);
    expect(await slugs(MAIN)).toEqual(['chat', 'plain']);
  });

  it("lists the capabilities its key may use: no files for a local key of an application with an API, and no files for a session key, nor the licence for a shared person's; `api.call` for an application with an API alone (final review, Minor 2; review of the Part 1 fix wave, Minor 3)", async () => {
    const w = await world();
    const capabilitiesOf = async (as: Parameters<World['request']>[1]): Promise<unknown> =>
      ((await (await w.request(Routes.apps, as)).json()) as { capabilities: unknown }).capabilities;
    const HOST = [
      'api.call',
      'channels.say',
      'channels.watch',
      'files.attach',
      'files.view',
      'licences.agree',
      'modules.setup',
      'run.launch',
    ];
    // The host's list is as it was for the main key. The key of an application with no API is not told `api.call`, whose
    // calls it would be answered 404 `no_api` (review of the Part 1 fix wave, Minor 3); the rest of the list is as it was.
    expect(await capabilitiesOf(MAIN)).toEqual(HOST);
    const withoutApi = HOST.filter((capability) => capability !== 'api.call');
    expect(await capabilitiesOf(w.localKey('plain', MAC))).toEqual(withoutApi);
    // A local key of an application with an API reaches no files route, and may agree to a licence it was shown.
    expect(await capabilitiesOf(w.localKey('chat', MAC))).toEqual([
      'api.call',
      'channels.say',
      'channels.watch',
      'licences.agree',
      'modules.setup',
      'run.launch',
    ]);
    // A session key's table has no files; the licence offer is the owner's alone (docs/plans/chat.md, "First run on the
    // website"), never a shared person's.
    // `modules.setup` is everyone's: a shared person reads whether web search is on, and is refused the rest.
    const owner = ['api.call', 'channels.say', 'channels.watch', 'licences.agree', 'modules.setup', 'run.launch'];
    expect(await capabilitiesOf(w.relayKey())).toEqual(owner);
    expect(await capabilitiesOf(w.pageKey())).toEqual(owner);
    const shared = { sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' as const };
    const theirs = ['api.call', 'channels.say', 'channels.watch', 'modules.setup', 'run.launch'];
    expect(await capabilitiesOf(w.relayKey(shared))).toEqual(theirs);
    expect(await capabilitiesOf(w.pageKey(shared))).toEqual(theirs);
  });

  it("gives each person their own held prompts on GET /v1/apps/run, never the owner's to a shared person", async () => {
    const shared = sharedUserOf(OTHER_CAL);
    const prompt = (text: string) => ({ key: `k-${text}`, text, state: 'held' as const });
    const waiting = new Map([
      [MAC, ['the owner waits']],
      [shared, ['the shared person waits']],
    ]);
    const unused = (): never => {
      throw new Error('not this test');
    };
    const w = await world({
      server: {
        held: {
          of: (_slug: string, user: string) => (waiting.get(user) ?? []).map(prompt),
          accept: unused,
          follow: unused,
          forget: unused,
          stopped: unused,
        },
      },
    });
    const prompts = async (as: Parameters<World['request']>[1]): Promise<string[]> =>
      (
        (await (await w.request(`${Routes.appsRun}?app=chat`, as)).json()) as { prompts: { text: string }[] }
      ).prompts.map((each) => each.text);
    expect(await prompts(w.relayKey({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' }))).toEqual([
      'the shared person waits',
    ]);
    expect(await prompts(w.relayKey())).toEqual(['the owner waits']);
  });

  it("writes none of a re-sent conversation of the owner's in a shared person's held start, and a local key all of it", async () => {
    const launch = { events: [] as AppRunEvent[] };
    const held = new HeldPrompts<HeldRequest>({
      // A start that says what it re-sends and is never over: the prompt waits, and its stream shows the start.
      start: (_slug, write) => {
        launch.events.forEach(write);
        return new Promise<void>(() => undefined);
      },
      bring: () => Promise.reject(new Error('not this test')),
      post: () => {
        throw new Error('not this test');
      },
      now: () => Date.now(),
      schedule: new ManualSchedule().schedule,
      logger: new RecordingLogger(),
    });
    const w = await world({
      appRuns: () => ({ check: (slug: string) => Promise.resolve(present(APPS.get(slug), slug)) }),
      server: { held },
    });
    launch.events = [
      { type: 'member', name: 'director', recipe: 'chat-director' },
      { type: 'resending', conversation: 'c-owner', savedAt: '2026-12-15T10:00:00.000Z' },
      {
        type: 'model_delta',
        handle: 'director-1',
        conversation: 'c-owner',
        call: 'k1',
        seq: 0,
        text: 'the owner’s re-sent words',
        part: 'text',
      },
      { type: 'settled', conversation: 'c-owner' },
      { type: 'member', name: 'marker', recipe: 'chat-marker' },
    ];
    const started = async (as: Parameters<World['request']>[1], key: string): Promise<unknown[]> => {
      const response = await w.request(
        Routes.conversations,
        as,
        post({ channel: 'app-chat', message: 'hello', key, start: true }),
      );
      expect(response.status).toBe(OK);
      const stream = reading(response);
      const events = await stream.until('start', (e) => (e['event'] as { name?: string }).name === 'marker');
      await stream.hangUp();
      return events;
    };
    expect(await started(w.relayKey({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' }), 'k-shared')).toEqual([
      { type: 'start', event: { type: 'member', name: 'director', recipe: 'chat-director' } },
      { type: 'start', event: { type: 'member', name: 'marker', recipe: 'chat-marker' } },
    ]);
    expect(await started(w.localKey('chat', MAC).secret, 'k-local')).toEqual(
      launch.events.map((event) => ({ type: 'start', event })),
    );
  });

  it("gives a session key the stop's failure as one fixed sentence, and a local key the daemon's words, as before", async () => {
    const w = await world({
      supervisor: {
        hasAgentsOn: () => true,
        agentsOn: () => ['director-1'],
        stopChannel: () =>
          Promise.reject(
            new ChannelStopFailed('app-chat', `the container at ~/private/folder did not stop: ${SECRET}`),
          ),
      },
    });
    const stopped = async (as: Parameters<World['request']>[1]): Promise<unknown> => {
      const response = await w.request(Routes.channelStop, as, post({ channel: 'app-chat', source: 'portal' }));
      const [error] = (await reading(response).until('error')).slice(-1);
      return error;
    };
    expect(await stopped(w.relayKey())).toEqual({
      type: 'error',
      reason: 'channel_stop_failed',
      detail: present(
        SESSION_SENTENCES.find((each) => each.startsWith('Stopping the channel')),
        'the sentence',
      ),
    });
    const local = (await stopped(w.localKey('chat', MAC).secret)) as { detail: string };
    expect(local.detail).toContain('~/private/folder');
  });

  it("shows a person their own tool calls in progress when the stream opens, never another person's", async () => {
    const w = await world();
    const { lab } = w;
    lab.join('chat', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_MS });
    const shared = sharedUserOf(OTHER_CAL);
    lab.claimUser(MAC);
    lab.claimUser(shared);
    const mine = lab.postToConversation({ from: MAC, kind: 'input', text: 'the owner asks', to: 'chat-1' });
    const theirs = lab.postToConversation({
      from: shared,
      kind: 'input',
      text: 'the shared person asks',
      to: 'chat-1',
    });
    const toolStart = (conversation: string, call: string, summary: string): void => {
      lab.publishTool({
        type: 'tool_start',
        handle: 'chat-1',
        conversation,
        call,
        module: 'web',
        tool: 'search',
        summary,
        at: '2026-12-15T10:00:00.000Z',
      });
    };
    // Both calls are in progress before either stream opens: each is written to its stream from openTools().
    toolStart(mine.conversation, 't-owner', 'the owner’s search');
    toolStart(theirs.conversation, 't-shared', 'the shared person’s search');
    let markers = 0;
    const summaries = async (as: Parameters<World['request']>[1]): Promise<string[]> => {
      const stream = reading(await w.request(`${Routes.channel}?name=app-chat`, as));
      markers += 1;
      const events = await stream.until('agent_joined', marker(lab, `m${String(markers)}`));
      await stream.hangUp();
      return events.flatMap((e) =>
        (e as { type: string }).type === 'tool_start' ? [String((e as { summary: unknown }).summary)] : [],
      );
    };
    expect(await summaries(w.relayKey({ sid: OTHER_SID, cal: OTHER_CAL, role: 'operator' }))).toEqual([
      'the shared person’s search',
    ]);
    expect(await summaries(w.relayKey())).toEqual(['the owner’s search']);
  });
});

describe("what ends a session key's connection (Privacy Policy 1.14; R131)", () => {
  it("ends the launch stream and the channel stream of a session at its end, and a local key's go on", async () => {
    const w = await world({
      appRuns: () => ({
        check: (slug: string) => Promise.resolve(present(APPS.get(slug), slug)),
        // A launch that is never over: only the key's end can end its stream.
        start: (_app: LoadedApp, write: (event: AppRunEvent) => void) => {
          write({ type: 'member', name: 'director', recipe: 'chat-director' });
          return new Promise<void>(() => undefined);
        },
      }),
    });
    const launch = reading(await w.request(Routes.appsRun, w.relayKey(), post({ app: 'chat' })));
    const channel = reading(await w.request(`${Routes.channel}?name=app-chat`, w.pageKey()));
    const local = reading(await w.request(`${Routes.channel}?name=app-chat`, w.localKey('chat', MAC).secret));
    await launch.until('member');
    await local.until('watching');
    w.sessions.endSession(SID);
    expect([await endedWithin(launch), await endedWithin(channel)]).toEqual([[], []]);
    await local.until('agent_joined', marker(w.lab, 'after'));
    await local.hangUp();
  });

  it("ends a channel's stop stream at the session's end, its stop going on", async () => {
    const w = await world({
      supervisor: {
        hasAgentsOn: () => true,
        agentsOn: () => ['director-1'],
        // A stop that is never over: only the key's end can end its stream.
        stopChannel: () => new Promise<string[]>(() => undefined),
      },
    });
    const stop = reading(
      await w.request(Routes.channelStop, w.relayKey(), post({ channel: 'app-chat', source: 'portal' })),
    );
    expect(await stop.until('stopping')).toEqual([{ type: 'stopping', channel: 'app-chat', handles: ['director-1'] }]);
    w.sessions.endSession(SID);
    expect(await endedWithin(stop)).toEqual([]);
  });

  it('answers a stopping daemon with a fixed sentence and none of its own words', async () => {
    const w = await world({ server: { stopping: () => true } });
    const response = await w.request(`${Routes.appsRun}?app=chat`, w.relayKey());
    expect(response.status).toBe(SERVICE_UNAVAILABLE);
    const body = (await response.json()) as { error: string; reason: string };
    expect(body).toEqual({
      error: present(
        SESSION_SENTENCES.find((each) => each.startsWith('The server is stopping')),
        'the sentence',
      ),
      reason: 'stopping',
    });
    // The main key is answered as before.
    expect(await (await w.request(`${Routes.appsRun}?app=chat`, MAIN)).json()).toEqual({
      error: 'the daemon is stopping',
      reason: 'stopping',
    });
  });
});

describe('the parts the routes are built on', () => {
  it('finds a key in either store, a session key from its own origin alone and counting no use from another, and listens for and ends it in the store that holds it', () => {
    const ended: string[] = [];
    const local = {
      find: (secret: string) => (secret === 'l' ? ({ id: 'local' } as AppKey) : undefined),
      onEnd: (id: string) => {
        ended.push(`local onEnd ${id}`);
        return () => undefined;
      },
      end: (id: string) => {
        ended.push(`local end ${id}`);
      },
    };
    const counted: string[] = [];
    const sessions = {
      find: (secret: string) => {
        counted.push(secret);
        return secret === 's' ? ({ id: 'session' } as AppKey) : undefined;
      },
      originOf: (secret: string) => (secret === 's' ? 'https://page.example' : undefined),
      onEnd: (id: string) => {
        ended.push(`session onEnd ${id}`);
        return () => undefined;
      },
      end: (id: string) => {
        ended.push(`session end ${id}`);
      },
      holds: (id: string) => id === 'session',
    };
    const view = new KeyView(local, sessions);
    const page = 'https://page.example';
    expect([view.find('l', null)?.id, view.find('l', page)?.id]).toEqual(['local', 'local']);
    expect([view.find('s', page)?.id, view.find('x', page)]).toEqual(['session', undefined]);
    // From another origin, or none, a session's key is no key, and its store is never asked to find it (no use counted).
    expect([view.find('s', null), view.find('s', 'https://elsewhere.example')]).toEqual([undefined, undefined]);
    expect(counted).toEqual(['s']);
    view.onEnd('session', () => undefined);
    view.onEnd('local', () => undefined);
    view.end('session');
    view.end('local');
    expect(ended).toEqual(['session onEnd session', 'local onEnd local', 'session end session', 'local end local']);
  });

  it("says a session key's origin without finding it: null for the relay's, the page's for a page key, none for no key", async () => {
    const w = await world();
    const relay = w.relayKey();
    const page = w.pageKey();
    expect([w.sessions.originOf(relay.secret), w.sessions.originOf(page.secret), w.sessions.originOf(MAIN)]).toEqual([
      null,
      w.origin,
      undefined,
    ]);
  });

  it('holds a session key to its user, which no stream can leave out', () => {
    expectTypeOf<SessionKey['user']>().toEqualTypeOf<string>();
    expectTypeOf<SessionKey['session']>().not.toEqualTypeOf<undefined>();
  });

  it("says the website's access: off with no settings, no stage, the apps switch off or no agreement, else the settings' mode", () => {
    const settings = (mode: ChannelSettings['mode'], agreed = true): ChannelSettings => ({
      hostId: 'h1',
      mode,
      user: MAC,
      agreement: agreed
        ? { number: storedAgreement(AGREEMENT_NUMBER), at: '2026-12-15T10:00:00.000Z', how: 'flag' }
        : null,
    });
    expect(webAccessOf(undefined, true, true)).toBe('off');
    expect(webAccessOf(settings('on'), false, true)).toBe('off');
    expect(webAccessOf(settings('on'), true, false)).toBe('off');
    expect(webAccessOf(settings('on', false), true, true)).toBe('off');
    expect(webAccessOf(settings('off'), true, true)).toBe('off');
    expect(webAccessOf(settings('on'), true, true)).toBe('on');
    expect(webAccessOf(settings('watch'), true, true)).toBe('watch');
  });

  it('turns a refused session key away with 401 when it comes from another origin than its own', async () => {
    const w = await world();
    const page = w.pageKey();
    const relay = w.relayKey();
    const elsewhere = { headers: { origin: 'https://elsewhere.example' } };
    expect((await w.request(Routes.apps, relay, { headers: { origin: w.origin } })).status).toBe(UNAUTHENTICATED);
    expect((await w.request(Routes.apps, page.secret)).status).toBe(UNAUTHENTICATED);
    expect((await w.request(Routes.apps, page, elsewhere)).status).not.toBe(OK);
    expect((await w.request(Routes.apps, page)).status).toBe(OK);
    expect((await w.request(Routes.apps, relay)).status).toBe(OK);
  });
});

describe("what the daemon ends when the website's access changes (T9 fix round 1; R183, R237)", () => {
  it('at off cuts the writes in flight, then ends every key and takes back the website held prompts; at watch cuts the writes and takes the prompts back; at on ends nothing (T11 fix round, R237)', () => {
    const told: string[] = [];
    const to = {
      writes: (failure: { readonly code: string; readonly message: string }) => {
        told.push(`writes:${failure.code}:${failure.message}`);
      },
      endAll: () => {
        told.push('endAll');
      },
      inputOff: () => {
        told.push('inputOff');
      },
    };
    (['on', 'watch', 'off', 'on'] as const).forEach((access) => {
      told.push(access);
      webAccessChanged(access, to);
    });
    expect(told).toEqual([
      'on',
      'watch',
      `writes:input_off:${INPUT_OFF_IN_FLIGHT.message}`,
      'inputOff',
      'off',
      `writes:switch_off:${SWITCH_OFF_IN_FLIGHT.message}`,
      'endAll',
      'inputOff',
      'on',
    ]);
  });

  it('says of a write cut in flight that it may already have been done, never that it was not sent (R237)', () => {
    expect(INPUT_OFF_IN_FLIGHT).toEqual({
      code: 'input_off',
      message: "The website's input was turned off while the call ran: what it asked may already have been done.",
      retryable: false,
    });
    expect(SWITCH_OFF_IN_FLIGHT).toEqual({
      code: 'switch_off',
      message:
        "The website's switch was turned off, so the call was ended: if it had reached the application, what it asked may already have been done.",
      retryable: false,
    });
  });

  it("lets a website prompt be held only while the access is on: never under watch, never off (the second review's N-1)", () => {
    expect((['on', 'watch', 'off'] as const).map((access) => webInputOn(access))).toEqual([true, false, false]);
  });
});
