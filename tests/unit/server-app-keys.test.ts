// A1 (docs/plans/chat.md R1, R2; step 3): one check for every request. Every route the daemon serves — each exact key
// of V1_ROUTES and AGENT_ROUTES and each prefix route of PREFIX_ROUTES, read from the server's own exported lists — is
// called with the five wrong credentials, and each answer is the status and reason this test's own table gives for
// that pair: a route the table does not hold fails the run, so a new route is classified before it ships. A refused
// call reaches nothing: every service a handler could read is a recording stand-in, and a refusal touches none of them
// but the check's own reads. Another application's key is refused wherever the route names an application, a channel
// or a user, and on health, the application list and the page's error report gets only its own answer. A chat id in a
// refused path is in no log line, and no credential or code presented is either. The rest: what an application key
// reaches of its own (its application, its channel and user, a licence it was offered, its files), the opening code
// traded once for a key, the relay's own credential, and every stream it opens ending with its key (R10, R13). The
// security review's round 1: a key launches nothing; a logged path holds no secret, presented or not, and is the path
// routed; odd paths (dot segments, encoded and doubled slashes, the absolute form) reach nothing that is not its own.
// Round 2: a key that ends before its message is posted posts nothing and logs no error, with and without a file.

import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';

import { describe, expect, it, vi } from 'vitest';

import { APP_KEY_MS, AppKeys, OPENING_CODE_MS, type AppKey } from '../../src/daemon/apps/keys.js';
import { APP_KEY_ROUTES, LicenceOffers } from '../../src/daemon/apps/key-routes.js';
import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { RefusalLog } from '../../src/daemon/refusal-log/index.js';
import { AGENT_ROUTES, PREFIX_ROUTES, V1_ROUTES, type DaemonServerProps } from '../../src/daemon/server.js';
import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { Routes, type AppsResponse, type AppSummary } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

/** An arbitrary start for the keys' clock, in milliseconds. */
const START = 1_800_000_000_000;
const MAIN = 'c'.repeat(64);
const RELAY = 'e'.repeat(64);
const AGENT_TOKEN = 'a'.repeat(64);
const WRONG = 'f'.repeat(64);
/** A chat's id as the Chat application's API would name one in its path: in no log line, ever (design 5.11). */
const CHAT_ID = '7c1d0e9a4b2f4c3d8e6a5b1c0d9e8f7a';
/** A returned file's id (32 hex), an approval's (16 hex) and a job's. */
const FILE_ID = '0123456789abcdef0123456789abcdef';
const APPROVAL_ID = '9f3c2a7b1d4e5f60';
const JOB_ID = '9f3c2a7b1d4e5f61';
const DIGEST = 'd'.repeat(64);
const LOGIN_USER = 'mac-user';

/** The five wrong credentials of A1, by the column of the table each is. */
type Column = 'none' | 'wrong' | 'expired' | 'agent' | 'other';
const COLUMNS: readonly Column[] = ['none', 'wrong', 'expired', 'agent', 'other'];

/** A refusal: its status and the reason its `http.refused` record names. */
type Refused = readonly [status: number, reason: string];
/** An answer a route gives the caller as its own: its status and its body (undefined for none). */
interface Answered {
  readonly status: number;
  readonly body: unknown;
}
type Outcome = Refused | Answered;
type Row = Readonly<Record<Column, Outcome>>;

/** A `/v1/` route no application key reaches, or one that names an application, channel or user it is not. */
const V1_CLOSED: Row = {
  none: [401, 'credential_missing'],
  wrong: [401, 'credential_invalid'],
  expired: [401, 'credential_invalid'],
  agent: [401, 'credential_invalid'],
  other: [403, 'forbidden'],
};
/**
 * An `/agent/` route. Its fourth column is the main key, not an agent's token, which is this family's own credential:
 * the agent's key is the fourth wrong credential on `/v1/`, and the main key is the one on `/agent/`.
 */
const AGENT_ROW: Row = {
  none: [401, 'token_missing'],
  wrong: [401, 'token_invalid'],
  expired: [401, 'token_invalid'],
  agent: [401, 'token_invalid'],
  other: [401, 'token_invalid'],
};
const answered = (status: number, body: unknown): Row => ({ ...V1_CLOSED, other: { status, body } });

/** The applications the stand-in list holds: the one the requests name, and the one whose key is the fifth column. */
const SUMMARY = (slug: string): AppSummary => ({
  slug,
  title: slug,
  summary: `The ${slug} application.`,
  version: '0.1.0',
  bundle: 'b'.repeat(64),
  contract: { major: 1, minMinor: 0 },
  teams: [`${slug}_team`],
  state: 'ready',
});
const LISTING: AppsResponse = {
  contract: { major: 1, minor: 4 },
  capabilities: ['channels.say'],
  version: 't',
  build: 't',
  apps: [SUMMARY('chat'), SUMMARY('other')],
};

/** Every route's row: the answer each wrong credential gets. A route the server serves and this table lacks fails. */
const TABLE: Readonly<Record<string, Row>> = {
  [`POST ${Routes.stop}`]: V1_CLOSED,
  [`POST ${Routes.portalErrors}`]: answered(204, undefined),
  [`POST ${Routes.channelStop}`]: V1_CLOSED,
  [`GET ${Routes.definitions}`]: V1_CLOSED,
  [`GET ${Routes.demos}`]: V1_CLOSED,
  [`GET ${Routes.workflows}`]: V1_CLOSED,
  [`GET ${Routes.telemetry}`]: V1_CLOSED,
  [`GET ${Routes.resources}`]: V1_CLOSED,
  [`GET ${Routes.modelsInUse}`]: V1_CLOSED,
  [`GET ${Routes.blackboard}`]: V1_CLOSED,
  [`GET ${Routes.health}`]: answered(200, { ok: true }),
  [`POST ${Routes.modulesEnable}`]: V1_CLOSED,
  [`POST ${Routes.licences}`]: V1_CLOSED,
  // An application's optional modules (docs/plans/chat.md, "Capabilities"): another application's key names its own.
  [`GET ${Routes.modulesSetup}`]: V1_CLOSED,
  [`POST ${Routes.modulesSetup}`]: V1_CLOSED,
  [`POST ${Routes.modulesTest}`]: V1_CLOSED,
  [`POST ${Routes.conversations}`]: V1_CLOSED,
  [`POST ${Routes.agents}`]: V1_CLOSED,
  [`POST ${Routes.channelSpace}`]: V1_CLOSED,
  [`POST ${Routes.channelFiles}`]: V1_CLOSED,
  [`GET ${Routes.state}`]: V1_CLOSED,
  [`GET ${Routes.notes}`]: V1_CLOSED,
  [`POST ${Routes.stateReset}`]: V1_CLOSED,
  [`GET ${Routes.channel}`]: V1_CLOSED,
  [`GET ${Routes.apps}`]: answered(200, { ...LISTING, apps: [SUMMARY('other')] }),
  [`GET ${Routes.appsRun}`]: V1_CLOSED,
  [`POST ${Routes.appsRun}`]: V1_CLOSED,
  [`POST ${Routes.appsOpen}`]: V1_CLOSED,
  // The code's own route: a key found there is an application key on a route its table does not open.
  [`POST ${Routes.appsKey}`]: V1_CLOSED,
  [`GET ${Routes.approvals}/<id>`]: V1_CLOSED,
  [`POST ${Routes.approvals}/<id>`]: V1_CLOSED,
  [`POST ${Routes.jobs}/<id>/cancel`]: V1_CLOSED,
  [`HEAD ${Routes.channelFiles}/<id>`]: V1_CLOSED,
  [`GET ${Routes.channelFiles}/<id>`]: V1_CLOSED,
  [`DELETE ${Routes.channelFiles}/<id>`]: V1_CLOSED,
  [`GET ${Routes.apps}/<slug>/api/*`]: V1_CLOSED,
  [`POST ${Routes.apps}/<slug>/api/*`]: V1_CLOSED,
  [`PATCH ${Routes.apps}/<slug>/api/*`]: V1_CLOSED,
  [`DELETE ${Routes.apps}/<slug>/api/*`]: V1_CLOSED,
  [`GET ${Routes.agentChannel}`]: AGENT_ROW,
  [`POST ${Routes.agentMessages}`]: AGENT_ROW,
  [`POST ${Routes.agentAck}`]: AGENT_ROW,
  [`POST ${Routes.agentStateSave}`]: AGENT_ROW,
  [`POST ${Routes.agentEraseThread}`]: AGENT_ROW,
  [`POST ${Routes.agentCalls}`]: AGENT_ROW,
  [`POST ${Routes.agentCallAnswer}`]: AGENT_ROW,
  [`POST ${Routes.agentApi}/<id>`]: AGENT_ROW,
  [`POST ${Routes.agentApi}/<id>/events`]: AGENT_ROW,
  [`POST ${Routes.agentLaunch}`]: AGENT_ROW,
  [`GET ${Routes.agentRoster}`]: AGENT_ROW,
  [`POST ${Routes.agentAllowance}`]: AGENT_ROW,
  [`GET ${Routes.agentSpace}`]: AGENT_ROW,
  [`POST ${Routes.agentResume}`]: AGENT_ROW,
  [`POST ${Routes.agentChat}`]: AGENT_ROW,
  [`POST ${Routes.agentChatCompletions}`]: AGENT_ROW,
  [`GET ${Routes.agentModels}`]: AGENT_ROW,
  [`POST ${Routes.agentRepoCopyIn}`]: AGENT_ROW,
  [`POST ${Routes.agentRepoCopyOut}`]: AGENT_ROW,
  [`POST ${Routes.agentWorkspaceInstall}`]: AGENT_ROW,
  [`POST ${Routes.agentModuleCall}`]: AGENT_ROW,
  [`POST ${Routes.agentEmbed}`]: AGENT_ROW,
  [`GET ${Routes.agentBlackboard}`]: AGENT_ROW,
  [`POST ${Routes.agentBlackboard}`]: AGENT_ROW,
  [`POST ${Routes.agentNotesRead}`]: AGENT_ROW,
  [`POST ${Routes.agentNotesWrite}`]: AGENT_ROW,
  [`POST ${Routes.agentTraces}`]: AGENT_ROW,
  [`POST ${Routes.agentRunModels}`]: AGENT_ROW,
  [`DELETE ${Routes.agentRunModels}`]: AGENT_ROW,
  [`POST ${Routes.agentDatasetsStage}`]: AGENT_ROW,
  [`POST ${Routes.agentDatasetsSearch}`]: AGENT_ROW,
  [`POST ${Routes.agentJobs}`]: AGENT_ROW,
  [`GET ${Routes.agentJobs}/<id>`]: AGENT_ROW,
  [`POST ${Routes.agentJobs}/<id>/cancel`]: AGENT_ROW,
  [`POST ${Routes.agentJobs}/<id>/collect`]: AGENT_ROW,
  [`POST ${Routes.agentJobs}/<id>/discard`]: AGENT_ROW,
};

/** Every route the server serves, from its own exported lists. */
const SERVED: readonly string[] = [...Object.keys(V1_ROUTES), ...Object.keys(AGENT_ROUTES), ...PREFIX_ROUTES];

/**
 * Each route of `routes` with its row: a route the table does not hold, or a row naming a route not served, fails, so
 * the enumeration covers every route and nothing else.
 */
function classified(routes: readonly string[], table: Readonly<Record<string, Row>>): [string, Row][] {
  const missing = routes.filter((route) => !Object.hasOwn(table, route));
  if (missing.length > 0) throw new Error(`no row in the test's table for ${missing.join(', ')}`);
  const stale = Object.keys(table).filter((route) => !routes.includes(route));
  if (stale.length > 0) throw new Error(`rows for routes the server does not serve: ${stale.join(', ')}`);
  return routes.map((route) => [route, present(table[route], route)]);
}

/** What each route is sent: the path with its query, naming the application `chat`, its channel and the user `olga`. */
const QUERY: Readonly<Record<string, string>> = {
  [`GET ${Routes.appsRun}`]: '?app=chat',
  [`GET ${Routes.modulesSetup}`]: '?app=chat',
  [`POST ${Routes.modulesSetup}`]: '?app=chat',
  [`POST ${Routes.modulesTest}`]: '?app=chat',
  [`GET ${Routes.channel}`]: '?name=app-chat',
  [`POST ${Routes.channelFiles}`]: '?channel=app-chat&user=olga',
  [`GET ${Routes.telemetry}`]: '?channel=app-chat',
  [`GET ${Routes.blackboard}`]: '?channel=app-chat',
};
const BODY: Readonly<Record<string, unknown>> = {
  [`POST ${Routes.portalErrors}`]: { reason: 'timeout', detail: 'GET /v1/apps: no answer' },
  [`POST ${Routes.channelStop}`]: { channel: 'app-chat', source: 'portal' },
  [`POST ${Routes.conversations}`]: { channel: 'app-chat', user: 'olga', message: 'hello' },
  [`POST ${Routes.channelSpace}`]: { channel: 'app-chat' },
  [`POST ${Routes.appsRun}`]: { app: 'chat' },
  [`POST ${Routes.appsOpen}`]: { app: 'chat' },
  [`POST ${Routes.licences}`]: { how: 'portal', agreement: { licences: [], notices: [], digest: DIGEST } },
  [`POST ${Routes.modulesSetup}`]: { capability: 'web-search', values: { TAVILY_API_KEY: 'tvly-test-not-a-real-key' } },
  [`POST ${Routes.modulesTest}`]: { capability: 'web-search' },
};

/** A route's key as a request: its method, and its path with each placeholder filled and its query. */
function requestOf(route: string): { readonly method: string; readonly path: string; readonly body?: string } {
  const [method, pattern] = route.split(' ') as [string, string];
  const path = pattern
    .replace(`${Routes.approvals}/<id>`, `${Routes.approvals}/${APPROVAL_ID}`)
    .replace(`${Routes.channelFiles}/<id>`, `${Routes.channelFiles}/${FILE_ID}`)
    .replace('<id>', JOB_ID)
    .replace('/<slug>/api/*', `/chat/api/chats/${CHAT_ID}`);
  const body = BODY[route];
  return {
    method,
    path: `${path}${QUERY[route] ?? ''}`,
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(body ?? {}) }),
  };
}

/** The reads that are the check's own, not a handler's: an agent token's lookup, an application's declaration, a file's channel. */
const CHECK_READS: ReadonlySet<string> = new Set(['supervisor.isAgentToken', 'apps.get', 'fileChannel']);

/**
 * A service a route could read, standing in: every property read is recorded in `touched`, by `<name>.<property>`; one
 * of `impl` is given, any other is a function that throws, so a call no row arranged fails loudly. Typed `never`, so it
 * stands where any service's type is asked: it is no one service's shape, only a record of what is read of it.
 */
function standIn(touched: string[], name: string, impl: Partial<Record<string, unknown>> = {}): never {
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop === 'symbol') return undefined;
        touched.push(`${name}.${prop}`);
        if (Object.hasOwn(impl, prop)) return impl[prop];
        return () => {
          throw new Error(`${name}.${prop} was read by a call no row arranged`);
        };
      },
    },
  ) as never;
}

/** A function prop standing in: its call recorded in `touched` by name, then refused. */
function standInFn(touched: string[], name: string): () => never {
  return () => {
    touched.push(name);
    throw new Error(`${name} was called by a call no row arranged`);
  };
}

interface Keys {
  readonly keys: AppKeys;
  readonly clock: { now: number };
  readonly errors: unknown[];
  /** A key traded now for `slug` and `user`: its secret and its record. */
  issue(slug: string, user: string): { readonly secret: string; readonly key: AppKey };
}

/** A real AppKeys on a clock the test moves; its timers never run (the clock decides, as on a Mac that slept). */
function appKeys(): Keys {
  const clock = { now: START };
  const errors: unknown[] = [];
  let draws = 0;
  const keys = new AppKeys({
    now: () => clock.now,
    // Each draw a different byte, so no two codes or keys repeat.
    random: (bytes) => Buffer.alloc(bytes, ++draws),
    setTimer: () => () => undefined,
    onError: (error) => errors.push(error),
  });
  return {
    keys,
    clock,
    errors,
    issue: (slug, user) => present(keys.trade(keys.openingCode(slug, user)), `${slug}'s key`),
  };
}

/** A loaded application as AppsServer holds one: its declaration, `api` when it has one. */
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

interface Enumerated {
  readonly h: ServerHarness;
  readonly touched: string[];
  readonly refusals: RefusalLog;
  /** Where the refusals are logged: a logger of their own, so each call's record is read apart from the rest. */
  readonly refused: RecordingLogger;
  /** The header each column sends, or undefined for none. */
  readonly bearer: Readonly<Record<Column, string | undefined>>;
  readonly keys: Keys;
}

/**
 * The daemon with every service a handler reads standing in (standIn), the real AppKeys and LicenceOffers, its own
 * RefusalLog (flushed before each call, so each refusal is its own record at once), and the five credentials.
 */
async function enumerated(): Promise<Enumerated> {
  const touched: string[] = [];
  const keys = appKeys();
  const appRuns = { list: () => Promise.resolve(LISTING) };
  const refused = new RecordingLogger();
  const refusals = new RefusalLog({ logger: refused, schedule: new ManualSchedule().schedule, windowMs: 1_000 });
  const h = await serverHarness(standIn(touched, 'supervisor', { isAgentToken: (t: string) => t === AGENT_TOKEN }), {
    credential: MAIN,
    relayCredential: RELAY,
    loginUser: LOGIN_USER,
    appKeys: keys.keys,
    licenceOffers: new LicenceOffers(keys.keys),
    refusals,
    channels: standIn(touched, 'channels'),
    files: standIn(touched, 'files'),
    uploads: standIn(touched, 'uploads'),
    savedFiles: standIn(touched, 'savedFiles'),
    appRuns: standIn(touched, 'appRuns', appRuns),
    apps: standIn(touched, 'apps', { get: (slug: string) => loaded(slug) }),
    jobs: standIn(touched, 'jobs'),
    runModels: standIn(touched, 'runModels'),
    datasets: standIn(touched, 'datasets'),
    repo: standIn(touched, 'repo'),
    install: standIn(touched, 'install'),
    traces: standIn(touched, 'traces'),
    portalErrors: standIn(touched, 'portalErrors', { record: () => undefined }),
    // The file a download names is the requests' application's channel's.
    fileChannel: () => {
      touched.push('fileChannel');
      return Promise.resolve('app-chat');
    },
    telemetry: standInFn(touched, 'telemetry'),
    resources: standInFn(touched, 'resources'),
    definitions: standInFn(touched, 'definitions'),
    demos: standInFn(touched, 'demos'),
    workflows: standInFn(touched, 'workflows'),
    requestStop: standInFn(touched, 'requestStop'),
    stopIdleModels: standInFn(touched, 'stopIdleModels'),
  });
  const expired = (() => {
    keys.clock.now = START - APP_KEY_MS;
    const traded = keys.issue('chat', 'olga');
    keys.clock.now = START;
    return traded.secret;
  })();
  const other = keys.issue('other', 'ana');
  return {
    h,
    touched,
    refusals,
    refused,
    keys,
    bearer: { none: undefined, wrong: WRONG, expired, agent: AGENT_TOKEN, other: other.secret },
  };
}

/** The main key, presented on `/agent/` in the fourth column (AGENT_ROW). */
function bearerFor(e: Enumerated, route: string, column: Column): string | undefined {
  const onAgent = route.split(' ')[1]?.startsWith('/agent/') === true;
  return onAgent && column === 'agent' ? MAIN : e.bearer[column];
}

async function send(
  h: ServerHarness,
  request: { readonly method: string; readonly path: string; readonly body?: string },
  bearer: string | undefined,
): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(`${h.base}${request.path}`, {
    method: request.method,
    headers: {
      'content-type': 'application/json',
      ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
    },
    ...(request.body === undefined ? {} : { body: request.body }),
  });
  return { status: response.status, text: await response.text() };
}

/** The `http.refused` record of one refusal, the first after a quiet window (RefusalLog). */
const refusedRecord = (reason: string, api: string, method: string, path: string) => ({
  level: 'warn',
  event: 'http.refused',
  fields: { method, path, reason, api, count: 1 },
});

/** The path a refusal of `route`'s request is logged with: its placeholders filled, an API path cut to its slug. */
function loggedPath(route: string): string {
  const path = requestOf(route).path.split('?')[0] ?? '';
  return path.startsWith('/v1/apps/') && path.includes('/api/') ? '/v1/apps/chat/api/*' : path;
}

describe('every route, with each of the five wrong credentials (A1)', () => {
  it("answers each pair as the test's table says, and a refused call reaches no handler", async () => {
    const e = await enumerated();
    try {
      const seen: string[] = [];
      for (const [route, row] of classified(SERVED, TABLE))
        for (const column of COLUMNS) {
          e.refused.entries.length = 0;
          const before = e.touched.length;
          const request = requestOf(route);
          const answer = await send(e.h, request, bearerFor(e, route, column));
          const outcome = row[column];
          const touched = e.touched.slice(before).filter((read) => !CHECK_READS.has(read));
          const pair = `${route} with ${column}`;
          if (Array.isArray(outcome)) {
            const [status, reason] = outcome as Refused;
            e.refusals.flush();
            expect({ pair, status: answer.status, touched }).toEqual({ pair, status, touched: [] });
            expect(e.h.logger.entries).toEqual([]);
            expect(e.refused.entries).toEqual([
              refusedRecord(reason, route.includes('/agent/') ? 'agent' : 'v1', request.method, loggedPath(route)),
            ]);
          } else {
            const { status, body } = outcome as Answered;
            expect({
              pair,
              status: answer.status,
              body: answer.text === '' ? undefined : (JSON.parse(answer.text) as unknown),
            }).toEqual({ pair, status, body });
          }
          seen.push(pair);
        }
      expect(seen).toHaveLength(SERVED.length * COLUMNS.length);
    } finally {
      await e.h.close();
    }
  });

  it('fails the enumeration for a route the table does not classify, and for a row of a route not served', () => {
    expect(() => classified([...SERVED, 'GET /v1/unclassified'], TABLE)).toThrow(
      "no row in the test's table for GET /v1/unclassified",
    );
    expect(() => classified(SERVED.slice(1), TABLE)).toThrow(
      `rows for routes the server does not serve: ${present(SERVED[0], 'a route')}`,
    );
    expect(classified(SERVED, TABLE)).toHaveLength(SERVED.length);
  });

  it('opens to an application key only routes the server serves', () => {
    expect(Object.keys(APP_KEY_ROUTES).filter((route) => !SERVED.includes(route))).toEqual([]);
  });

  it('logs a refused API path cut to its slug, so a chat id in it is in no log line, with each wrong credential', async () => {
    const e = await enumerated();
    try {
      for (const column of COLUMNS) {
        const answer = await send(
          e.h,
          { method: 'GET', path: `/v1/apps/chat/api/chats/${CHAT_ID}?q=${CHAT_ID}` },
          e.bearer[column],
        );
        expect([column, answer.status]).toEqual([column, column === 'other' ? 403 : 401]);
        expect(answer.text).not.toContain(CHAT_ID);
      }
      e.refusals.flush();
      const lines = [...e.refused.entries, ...e.h.logger.entries].map((entry) => JSON.stringify(entry));
      expect(lines.filter((line) => line.includes(CHAT_ID))).toEqual([]);
      expect(e.h.logger.entries).toEqual([]);
      // One record a reason and API at once (RefusalLog), and the flush's count of the two more invalid ones.
      expect(
        e.refused.entries.map((entry) => [entry.fields['reason'], entry.fields['path'], entry.fields['count']]),
      ).toEqual([
        ['credential_missing', '/v1/apps/chat/api/*', 1],
        ['credential_invalid', '/v1/apps/chat/api/*', 1],
        ['forbidden', '/v1/apps/chat/api/*', 1],
        ['credential_invalid', '/v1/apps/chat/api/*', 2],
      ]);
    } finally {
      await e.h.close();
    }
  });

  it('redacts every credential and code presented from a logged path, whichever kind it is, before the cut', async () => {
    const e = await enumerated();
    try {
      const code = e.keys.keys.openingCode('chat', 'olga');
      const other = present(e.bearer.other, 'the other key');
      const long = 'x'.repeat(190);
      // Each presented as the bearer and named in its own path, past where a cut at 200 would leave part of it.
      for (const [bearer, reason] of [
        [WRONG, 'credential_invalid'],
        [code, 'credential_invalid'],
        [other, 'forbidden'],
        [AGENT_TOKEN, 'credential_invalid'],
      ] as const) {
        e.refusals.flush();
        e.refused.entries.length = 0;
        await send(e.h, { method: 'GET', path: `/v1/${long.slice(0, 5)}${bearer}${long}` }, bearer);
        e.refusals.flush();
        expect(e.refused.entries).toEqual([
          refusedRecord(reason, 'v1', 'GET', `/v1/xxxxx<credential>${long}`.slice(0, 200)),
        ]);
      }
      // The main key and the relay's in a refused path, whoever presents it.
      e.refused.entries.length = 0;
      await send(e.h, { method: 'GET', path: `/v1/${MAIN}/${RELAY}` }, undefined);
      e.refusals.flush();
      expect(e.refused.entries).toEqual([
        refusedRecord('credential_missing', 'v1', 'GET', '/v1/<credential>/<credential>'),
      ]);
      // A code presented on any route but its own is refused and not spent.
      expect(e.keys.keys.trade(code)?.key.slug).toBe('chat');
    } finally {
      await e.h.close();
    }
  });

  it("redacts the credential from a failed handler's logged path", async () => {
    const e = await enumerated();
    try {
      const answer = await send(e.h, { method: 'GET', path: `${Routes.channelFiles}/${MAIN}` }, MAIN);
      expect(answer.status).toBe(500);
      expect(e.h.logger.entries.map((entry) => [entry.event, entry.fields['url']])).toEqual([
        ['http.handler_failed', `${Routes.channelFiles}/<credential>`],
      ]);
    } finally {
      await e.h.close();
    }
  });
});

// ------------------------------------------------------------------ what an application key reaches of its own

interface Own {
  readonly h: ServerHarness;
  readonly keys: Keys;
  readonly chat: { readonly secret: string; readonly key: AppKey };
  readonly calls: unknown[][];
  /** The server's end listeners on the keys (`AppKeys.onEnd`) not yet taken back or told. */
  listeners(): number;
  request(path: string, bearer: string, init?: RequestInit): Promise<Response>;
}

/**
 * `keys` as the server is given it, counting the end listeners it registers: one is live until it is taken back or the
 * key ends, so a stream that closed and left its listener behind shows as one too many.
 */
function counting(keys: AppKeys): { readonly keys: DaemonServerProps['appKeys']; readonly live: () => number } {
  const live = new Set<object>();
  return {
    keys: {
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
    },
    live: () => live.size,
  };
}

/**
 * The daemon with real channels, files and uploads (the harness's), stand-in application routes recording their calls,
 * and an application key of `chat` for `olga`. `withApi` gives `chat` an API (R1).
 */
async function own(
  options: {
    readonly withApi?: boolean;
    readonly agree?: AgentSupervisor['licences']['agree'];
    /** More of the supervisor: each a stand-in the test records. */
    readonly supervisor?: Partial<AgentSupervisor>;
    readonly overrides?: Partial<DaemonServerProps>;
  } = {},
): Promise<Own> {
  const keys = appKeys();
  const counted = counting(keys.keys);
  const calls: unknown[][] = [];
  const apps = new Map([
    ['chat', loaded('chat', options.withApi === true ? { member: 'chat', major: 1 } : undefined)],
    ['other', loaded('other')],
  ]);
  const h = await serverHarness(
    {
      isAgentToken: (t) => t === AGENT_TOKEN,
      spend: () => [],
      list: () => [],
      hasAgentsOn: () => false,
      ...(options.agree === undefined ? {} : { licences: { agree: options.agree } as AgentSupervisor['licences'] }),
      ...options.supervisor,
    },
    {
      credential: MAIN,
      relayCredential: RELAY,
      loginUser: LOGIN_USER,
      appKeys: counted.keys,
      licenceOffers: new LicenceOffers(keys.keys),
      apps: { file: () => undefined, get: (slug) => apps.get(slug) },
      appRuns: {
        list: () => Promise.resolve(LISTING),
        cancel: () => false,
        run: (slug) => {
          calls.push(['run', slug]);
          return Promise.resolve({ refused: { status: 409, body: { error: 'not ready', reason: 'files changed' } } });
        },
        check: (slug) => {
          calls.push(['check', slug]);
          return Promise.resolve(present(apps.get(slug), slug));
        },
        start: (app, write) => {
          calls.push(['start', app.application.slug]);
          write({
            type: 'error',
            reason: 'licences_not_agreed',
            detail: 'agree first',
            agreement: { licences: [], notices: [], digest: DIGEST },
          });
          return Promise.resolve();
        },
      },
      ...options.overrides,
    },
  );
  return {
    h,
    keys,
    chat: keys.issue('chat', 'olga'),
    calls,
    listeners: counted.live,
    request: (path, bearer, init = {}) =>
      fetch(`${h.base}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${bearer}`, ...(init.headers as Record<string, string> | undefined) },
      }),
  };
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** A stream's events up to and including the first of `type`, then the reader hangs up. */
async function until(response: Response, type: string): Promise<unknown[]> {
  const reader = (present(response.body, 'the stream') as ReadableStream<Uint8Array>).getReader();
  const text = new TextDecoder();
  const sse = new SseDecoder();
  const events: unknown[] = [];
  while (!events.some((event) => (event as { type: string }).type === type)) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`the stream ended before ${type}`);
    events.push(...sse.push(text.decode(chunk.value, { stream: true })));
  }
  await reader.cancel();
  return events;
}

async function statusAndBody(response: Response): Promise<{ readonly status: number; readonly body: unknown }> {
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

const FORBIDDEN = { status: 403, body: { error: 'forbidden: this credential does not reach that' } };
/** The same refusal on an application's API path, in design 5.11's form (docs/plans/chat.md, R17). */
const API_FORBIDDEN = {
  status: 403,
  body: { code: 'forbidden', message: 'forbidden: this credential does not reach that', retryable: false },
};
/** A returned file of the chat application's channel, and one of another's, as the stand-in `fileChannel` places them. */
const OTHER_FILE_ID = 'fedcba9876543210fedcba9876543210';
const FILE_CHANNELS: ReadonlyMap<string, string> = new Map([
  [FILE_ID, 'app-chat'],
  [OTHER_FILE_ID, 'app-other'],
]);
/** The download's own 404 for a file of the key's channel that no space or saved state holds. */
const OWN_FILE_UNKNOWN = { status: 404, body: { error: `no returned file ${FILE_ID}`, reason: 'not_found' } };

describe('what an application key reaches of its own (R2)', () => {
  it('health: { ok: true } and nothing else; the main key and the relay get the whole answer', async () => {
    const o = await own();
    try {
      expect(await statusAndBody(await o.request(Routes.health, o.chat.secret))).toEqual({
        status: 200,
        body: { ok: true },
      });
      for (const bearer of [MAIN, RELAY]) {
        const whole = (await (await o.request(Routes.health, bearer)).json()) as Record<string, unknown>;
        expect(Object.keys(whole).sort(byCodeUnit)).toEqual(['agents', 'build', 'ok', 'pid', 'startedAt', 'version']);
      }
    } finally {
      await o.h.close();
    }
  });

  it('the application list: its own application only', async () => {
    const o = await own();
    try {
      expect(await statusAndBody(await o.request(Routes.apps, o.chat.secret))).toEqual({
        status: 200,
        body: { ...LISTING, apps: [SUMMARY('chat')] },
      });
      expect(await statusAndBody(await o.request(Routes.apps, MAIN))).toEqual({ status: 200, body: LISTING });
    } finally {
      await o.h.close();
    }
  });

  it('a licence, for an application with an API: agreed to when its own start offered it, which is why the list keeps licences.agree (final review, Minor 2)', async () => {
    const agreed: unknown[] = [];
    const o = await own({
      withApi: true,
      agree: (request) => {
        agreed.push(request);
        return Promise.resolve({ ok: true, file: { agreements: [] } });
      },
    });
    try {
      const body = { how: 'portal', agreement: { licences: [], notices: [], digest: DIGEST } };
      expect(await statusAndBody(await o.request(Routes.licences, o.chat.secret, json(body)))).toEqual(FORBIDDEN);
      await (await o.request(Routes.appsRun, o.chat.secret, json({ app: 'chat' }))).text();
      expect(await statusAndBody(await o.request(Routes.licences, o.chat.secret, json(body)))).toEqual({
        status: 200,
        body: { agreements: [] },
      });
      expect(agreed).toEqual([body]);
    } finally {
      await o.h.close();
    }
  });

  it('its run: its own slug reaches the route; another, or none, is 403 and reaches nothing', async () => {
    const o = await own();
    try {
      expect((await o.request(`${Routes.appsRun}?app=chat`, o.chat.secret)).status).toBe(409);
      expect(await statusAndBody(await o.request(`${Routes.appsRun}?app=other`, o.chat.secret))).toEqual(FORBIDDEN);
      expect(await statusAndBody(await o.request(Routes.appsRun, o.chat.secret))).toEqual(FORBIDDEN);
      expect(await statusAndBody(await o.request(Routes.appsRun, o.chat.secret, json({ app: 'other' })))).toEqual(
        FORBIDDEN,
      );
      expect(o.calls).toEqual([['run', 'chat']]);
    } finally {
      await o.h.close();
    }
  });

  it('a licence: only a digest its own start offered to this key, and to no other key, gone when it ends', async () => {
    const agreed: unknown[] = [];
    const o = await own({
      agree: (request) => {
        agreed.push(request);
        return Promise.resolve({ ok: true, file: { agreements: [] } });
      },
    });
    try {
      const body = { how: 'portal', agreement: { licences: [], notices: [], digest: DIGEST } };
      // Not offered yet: 403, and the agreement is not reached.
      expect(await statusAndBody(await o.request(Routes.licences, o.chat.secret, json(body)))).toEqual(FORBIDDEN);
      const started = await o.request(Routes.appsRun, o.chat.secret, json({ app: 'chat' }));
      expect(new SseDecoder().push(await started.text())).toEqual([
        {
          type: 'error',
          reason: 'licences_not_agreed',
          detail: 'agree first',
          agreement: { licences: [], notices: [], digest: DIGEST },
        },
      ]);
      // Another key of the same application and user was offered nothing.
      const second = o.keys.issue('chat', 'olga');
      expect(await statusAndBody(await o.request(Routes.licences, second.secret, json(body)))).toEqual(FORBIDDEN);
      const other = { ...body, agreement: { ...body.agreement, digest: 'e'.repeat(64) } };
      expect(await statusAndBody(await o.request(Routes.licences, o.chat.secret, json(other)))).toEqual(FORBIDDEN);
      expect(await statusAndBody(await o.request(Routes.licences, o.chat.secret, json(body)))).toEqual({
        status: 200,
        body: { agreements: [] },
      });
      expect(agreed).toEqual([body]);
    } finally {
      await o.h.close();
    }
  });

  it('a message: its own channel, the user filled in from the key; another channel or user is 403', async () => {
    const o = await own();
    try {
      const sent = await o.request(Routes.conversations, o.chat.secret, json({ channel: 'app-chat', message: 'hi' }));
      const events = (await until(sent, 'posted')) as { type: string; message?: { from: string } }[];
      // The posted message is the key's user's; nobody is on the channel, so the harness's own answer may follow it.
      expect(events.map((event) => [event.type, event.message?.from])[0]).toEqual(['posted', 'olga']);
      expect(
        await statusAndBody(
          await o.request(
            Routes.conversations,
            o.chat.secret,
            json({ channel: 'app-chat', user: 'ana', message: 'hi' }),
          ),
        ),
      ).toEqual(FORBIDDEN);
      expect(
        await statusAndBody(
          await o.request(Routes.conversations, o.chat.secret, json({ channel: 'main', message: 'hi' })),
        ),
      ).toEqual(FORBIDDEN);
      // The user named as the key's own is the key's.
      const named = await o.request(
        Routes.conversations,
        o.chat.secret,
        json({ channel: 'app-chat', user: 'olga', message: 'again' }),
      );
      expect(((await until(named, 'posted')) as { message?: { from: string } }[])[0]?.message?.from).toBe('olga');
    } finally {
      await o.h.close();
    }
  });

  it("an open watch of its channel ends when the key ends (R10); another channel's watch is 403", async () => {
    const o = await own();
    try {
      expect(await statusAndBody(await o.request(`${Routes.channel}?name=main`, o.chat.secret))).toEqual(FORBIDDEN);
      const watch = await o.request(`${Routes.channel}?name=app-chat`, o.chat.secret);
      expect(watch.status).toBe(200);
      const reader = (present(watch.body, 'the watch') as ReadableStream<Uint8Array>).getReader();
      const first = await reader.read();
      expect(new SseDecoder().push(new TextDecoder().decode(first.value))).toEqual([
        { type: 'watching', channel: 'app-chat', agents: [] },
      ]);
      o.keys.keys.end(o.chat.key.id);
      expect((await reader.read()).done).toBe(true);
      expect(o.keys.errors).toEqual([]);
      // The key is gone: the next watch is refused.
      expect((await o.request(`${Routes.channel}?name=app-chat`, o.chat.secret)).status).toBe(401);
    } finally {
      await o.h.close();
    }
  });

  it('its files: its own channel for an application without an API; refused for one with an API', async () => {
    const plain = await own();
    try {
      const upload = `${Routes.channelFiles}?channel=app-chat&user=olga`;
      // Past the scope: the route's own check of its content type.
      expect(await statusAndBody(await plain.request(upload, plain.chat.secret, { method: 'POST' }))).toEqual({
        status: 400,
        body: { error: 'an upload is sent as application/octet-stream' },
      });
      expect(
        await statusAndBody(
          await plain.request(`${Routes.channelFiles}?channel=app-other&user=olga`, plain.chat.secret, {
            method: 'POST',
          }),
        ),
      ).toEqual(FORBIDDEN);
      expect(
        await statusAndBody(
          await plain.request(`${Routes.channelFiles}?channel=app-chat&user=ana`, plain.chat.secret, {
            method: 'POST',
          }),
        ),
      ).toEqual(FORBIDDEN);
      // A file of no channel the server knows: the same 403 as another channel's (R15), so a key learns nothing of ids.
      expect(await statusAndBody(await plain.request(`${Routes.channelFiles}/${FILE_ID}`, plain.chat.secret))).toEqual(
        FORBIDDEN,
      );
    } finally {
      await plain.h.close();
    }
    const withApi = await own({ withApi: true });
    try {
      for (const [path, init] of [
        [`${Routes.channelFiles}?channel=app-chat&user=olga`, { method: 'POST' }],
        [Routes.channelSpace, json({ channel: 'app-chat' })],
        [`${Routes.channelFiles}/${FILE_ID}`, {}],
      ] as const)
        expect([path, await statusAndBody(await withApi.request(path, withApi.chat.secret, init))]).toEqual([
          path,
          FORBIDDEN,
        ]);
    } finally {
      await withApi.h.close();
    }
  });

  it("a returned file of another application's channel, or of none, is the same 403 (R15); of its own, the download", async () => {
    const o = await own({ overrides: { fileChannel: (id) => Promise.resolve(FILE_CHANNELS.get(id)) } });
    try {
      expect(await statusAndBody(await o.request(`${Routes.channelFiles}/${OTHER_FILE_ID}`, o.chat.secret))).toEqual(
        FORBIDDEN,
      );
      expect(await statusAndBody(await o.request(`${Routes.channelFiles}/${'1'.repeat(32)}`, o.chat.secret))).toEqual(
        FORBIDDEN,
      );
      // Its own channel's: past the scope, the download's own answer (the harness's spaces hold no such file).
      expect(await statusAndBody(await o.request(`${Routes.channelFiles}/${FILE_ID}`, o.chat.secret))).toEqual(
        OWN_FILE_UNKNOWN,
      );
    } finally {
      await o.h.close();
    }
  });

  it('its API: authenticated and scoped; an application with an API whose team is not running is 409 not_running, one with none is 404 no_api (R2)', async () => {
    const o = await own({ withApi: true });
    try {
      const notRunning = {
        status: 409,
        body: { code: 'not_running', message: "the application chat's team is not running", retryable: false },
      };
      for (const method of ['GET', 'POST', 'PATCH', 'DELETE'])
        expect([
          method,
          await statusAndBody(await o.request(`/v1/apps/chat/api/chats`, o.chat.secret, { method })),
        ]).toEqual([method, notRunning]);
      expect(await statusAndBody(await o.request('/v1/apps/chat/api/chats', MAIN))).toEqual(notRunning);
      expect(await statusAndBody(await o.request('/v1/apps/other/api/chats', o.chat.secret))).toEqual(API_FORBIDDEN);
    } finally {
      await o.h.close();
    }
  });

  it('an application with no API is 404 no_api to its own key and to the main key, and its neighbours are still 403', async () => {
    const o = await own();
    try {
      const noApi = {
        status: 404,
        body: { code: 'no_api', message: 'the application chat serves no API', retryable: false },
      };
      for (const method of ['GET', 'POST', 'PATCH', 'DELETE'])
        expect([
          method,
          await statusAndBody(await o.request(`/v1/apps/chat/api/chats`, o.chat.secret, { method })),
        ]).toEqual([method, noApi]);
      expect(await statusAndBody(await o.request('/v1/apps/chat/api/chats', MAIN))).toEqual(noApi);
      expect(await statusAndBody(await o.request('/v1/apps/other/api/chats', o.chat.secret))).toEqual(API_FORBIDDEN);
    } finally {
      await o.h.close();
    }
  });
});

/** A promise and its resolve, for work a test holds open and lets end. */
function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A stream's events until it ends. */
async function toEnd(response: Response): Promise<unknown[]> {
  return new SseDecoder().push(await response.text());
}

describe('an application key launches nothing (the step 3 review, round 1)', () => {
  it('POST /v1/conversations and POST /v1/channel/space with a recipe or rungs are 403, before anything launches', async () => {
    const supervisorCalls: string[] = [];
    const recorded = (name: string) => () => {
      supervisorCalls.push(name);
      return Promise.reject(new Error(`${name} was reached`));
    };
    const o = await own({
      supervisor: {
        launchNew: recorded('launchNew'),
        launchTeam: recorded('launchTeam'),
        prepareSpace: recorded('prepareSpace'),
      },
    });
    try {
      for (const [route, body] of [
        [Routes.conversations, { channel: 'app-chat', message: 'hi', recipe: 'greeter' }],
        [Routes.conversations, { channel: 'app-chat', message: 'hi', rungs: {} }],
        [Routes.conversations, { channel: 'app-chat', message: 'hi', recipe: 'greeter', rungs: { chat: 1 } }],
        [Routes.channelSpace, { channel: 'app-chat', recipe: 'greeter' }],
        [Routes.channelSpace, { channel: 'app-chat', rungs: {} }],
      ] as const)
        expect([route, body, await statusAndBody(await o.request(route, o.chat.secret, json(body)))]).toEqual([
          route,
          body,
          FORBIDDEN,
        ]);
      expect(supervisorCalls).toEqual([]);
      // Nobody was claimed on the channel either.
      expect(o.h.channels.get('app-chat').users()).toEqual([]);
    } finally {
      await o.h.close();
    }
  });
});

describe('every stream an application key opens ends with the key; the work behind it goes on (R13)', () => {
  it("POST /v1/apps/run: the stream ends at the key's end, and the launch finishes after it", async () => {
    const held = deferred<undefined>();
    const finished: string[] = [];
    const o = await own({
      overrides: {
        appRuns: {
          list: () => Promise.resolve(LISTING),
          cancel: () => false,
          run: () => Promise.reject(new Error('not read')),
          check: (slug) => Promise.resolve(loaded(slug)),
          start: async (app, write) => {
            write({ type: 'phase', phase: 'starting', detail: 'the team' } as never);
            await held.promise;
            write({ type: 'phase', phase: 'late', detail: 'nobody reads this' } as never);
            finished.push(app.application.slug);
          },
        },
      },
    });
    try {
      const started = await o.request(Routes.appsRun, o.chat.secret, json({ app: 'chat' }));
      expect(started.status).toBe(200);
      expect(await until(started, 'phase')).toHaveLength(1);
      expect(o.listeners()).toBe(1);
      o.keys.keys.end(o.chat.key.id);
      held.resolve(undefined);
      await vi.waitFor(() => {
        expect(finished).toEqual(['chat']);
      });
      expect(o.listeners()).toBe(0);
    } finally {
      await o.h.close();
    }
  });

  it('POST /v1/apps/run and POST /v1/channel/space: a stream that ends by itself leaves no listener', async () => {
    const o = await own({
      supervisor: {
        prepareSpace: () =>
          Promise.resolve({
            bytes: 0,
            entries: 0,
            cloudAgents: [],
            bounds: { bytes: 1, entries: 1, fileBytes: 1, returnMs: 1 },
          }),
      },
    });
    try {
      await toEnd(await o.request(Routes.appsRun, o.chat.secret, json({ app: 'chat' })));
      const space = await toEnd(await o.request(Routes.channelSpace, o.chat.secret, json({ channel: 'app-chat' })));
      expect(space.map((event) => (event as { type: string }).type)).toEqual(['space_ready']);
      expect(o.listeners()).toBe(0);
    } finally {
      await o.h.close();
    }
  });

  it("POST /v1/channel/space: the stream ends at the key's end, and the space is still made", async () => {
    const held = deferred<undefined>();
    const finished: string[] = [];
    const o = await own({
      supervisor: {
        prepareSpace: async (channel: { readonly name: string }) => {
          await held.promise;
          finished.push(channel.name);
          return { bytes: 0, entries: 0, cloudAgents: [], bounds: { bytes: 1, entries: 1, fileBytes: 1, returnMs: 1 } };
        },
      } as unknown as Partial<AgentSupervisor>,
    });
    try {
      const space = await o.request(Routes.channelSpace, o.chat.secret, json({ channel: 'app-chat' }));
      expect(space.status).toBe(200);
      await vi.waitFor(() => {
        expect(o.listeners()).toBe(1);
      });
      o.keys.keys.end(o.chat.key.id);
      expect(await space.text()).toBe('');
      held.resolve(undefined);
      await vi.waitFor(() => {
        expect(finished).toEqual(['app-chat']);
      });
      expect(o.listeners()).toBe(0);
    } finally {
      await o.h.close();
    }
  });

  it("POST /v1/conversations: the stream ends at the key's end, the message stays posted; a hang-up leaves no listener", async () => {
    const o = await own();
    try {
      const sent = await o.request(Routes.conversations, o.chat.secret, json({ channel: 'app-chat', message: 'hi' }));
      const reader = (present(sent.body, 'the stream') as ReadableStream<Uint8Array>).getReader();
      expect((await reader.read()).done).toBe(false);
      expect(o.listeners()).toBe(1);
      o.keys.keys.end(o.chat.key.id);
      // Whatever was buffered, then the end.
      while (!(await reader.read()).done);
      expect(o.h.channels.get('app-chat').lastMessageAt()).not.toBeNull();
      expect(o.listeners()).toBe(0);
      // A second key's conversation, its reader hanging up: its listener goes with it.
      const second = o.keys.issue('chat', 'olga');
      const again = await o.request(Routes.conversations, second.secret, json({ channel: 'app-chat', message: 'hi' }));
      await until(again, 'posted');
      await vi.waitFor(() => {
        expect(o.listeners()).toBe(0);
      });
      // And a watch its reader hangs up.
      const watch = await o.request(`${Routes.channel}?name=app-chat`, second.secret);
      await until(watch, 'watching');
      await vi.waitFor(() => {
        expect(o.listeners()).toBe(0);
      });
      expect(o.keys.errors).toEqual([]);
    } finally {
      await o.h.close();
    }
  });
});

// The step 3 security review's round 2: conversation() waits for a message's file between making its stream and posting
// the message. A key that ends in that wait has released its user, so the post would throw: the conversation must end
// there, as a hang-up does, with nothing posted and nothing logged as an error.
describe('a key that ends before its message is posted posts nothing, and logs no error (the step 3 review, round 2)', () => {
  /** What a conversation that ended before its post leaves: no message, no error record, no listener, the user released. */
  function expectNothingPosted(o: Own, posted: { readonly mock: { readonly calls: unknown[] } }): void {
    const channel = o.h.channels.get('app-chat');
    expect({
      posts: posted.mock.calls,
      lastMessageAt: channel.lastMessageAt(),
      errorsAndConversationRecords: o.h.logger.entries
        .filter((e) => e.level === 'error' || e.event.startsWith('conversation.'))
        .map((e) => [e.level, e.event]),
      keyErrors: o.keys.errors,
      listeners: o.listeners(),
      users: channel.users(),
    }).toEqual({
      posts: [],
      lastMessageAt: null,
      errorsAndConversationRecords: [],
      keyErrors: [],
      listeners: 0,
      users: [],
    });
  }

  it('no file: the key ends in the tick after the request was admitted; the stream is empty', async () => {
    const o = await own();
    try {
      const channel = o.h.channels.get('app-chat');
      const posted = vi.spyOn(channel, 'postToConversation');
      // The key ends right after the user is claimed, before anything the conversation awaits has finished.
      const claim = channel.claimUser.bind(channel);
      vi.spyOn(channel, 'claimUser').mockImplementation((...args) => {
        const user = claim(...args);
        queueMicrotask(() => {
          o.keys.keys.end(o.chat.key.id);
        });
        return user;
      });
      const sent = await o.request(Routes.conversations, o.chat.secret, json({ channel: 'app-chat', message: 'hi' }));
      expect([sent.status, await toEnd(sent)]).toEqual([200, []]);
      await vi.waitFor(() => {
        expect(o.listeners()).toBe(0);
      });
      expectNothingPosted(o, posted);
    } finally {
      await o.h.close();
    }
  });

  it("with a file: the key ends while it is copied into the space; the copy is rolled back, the page's upload stays", async () => {
    const o = await own();
    try {
      const channel = o.h.channels.get('app-chat');
      await o.h.files.ensure('app-chat', `asha-image-x:${'a'.repeat(64)}`);
      channel.join('hewo', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
      const content = Buffer.from('a');
      const manifest = [{ name: 'a', size: 1, sha256: createHash('sha256').update(content).digest('hex') }];
      const kept = await o.request(`${Routes.channelFiles}?channel=app-chat&user=olga`, o.chat.secret, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.concat([Buffer.from(`${JSON.stringify(manifest)}\n`), content]),
      });
      const { upload } = (await kept.json()) as { upload: string };
      const posted = vi.spyOn(channel, 'postToConversation');
      const copying = deferred<undefined>();
      const copied = deferred<undefined>();
      o.h.runtime.onCopyIn = async () => {
        copying.resolve(undefined);
        await copied.promise;
        return undefined;
      };
      const sent = await o.request(
        Routes.conversations,
        o.chat.secret,
        json({ channel: 'app-chat', message: 'hi', attachments: upload }),
      );
      expect(sent.status).toBe(200);
      await copying.promise;
      o.keys.keys.end(o.chat.key.id);
      copied.resolve(undefined);
      expect(await toEnd(sent)).toEqual([]);
      await o.h.logged('files.upload_rolled_back');
      await vi.waitFor(() => {
        expect(o.listeners()).toBe(0);
      });
      expectNothingPosted(o, posted);
      // An application's upload is not refused for a hang-up: its page sends the same one again (applications R82).
      expect((await o.h.uploads.find('app-chat', 'olga', upload))?.sent).toBe(false);
    } finally {
      await o.h.close();
    }
  });
});

/** A request sent as written, its target not made canonical by fetch: dot segments, a doubled slash, an absolute form. */
function raw(
  base: string,
  method: string,
  target: string,
  bearer?: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: hostname,
        port,
        method,
        path: target,
        headers: {
          host: `${hostname}:${port}`,
          ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => {
          resolve({ status: present(res.statusCode, 'the status'), body: text === '' ? undefined : JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** `text` with every `each`th character (the first, then each `each` on) written as a percent escape, as a client may. */
function encoded(text: string, each = 1): string {
  return Array.from(text, (char, index) =>
    index % each === 0 ? `%${char.charCodeAt(0).toString(16).padStart(2, '0')}` : char,
  ).join('');
}

/** The paths of `http.refused` records a harness's log holds. */
const refusedPaths = (h: ServerHarness): unknown[] =>
  h.logger.entries.filter((e) => e.event === 'http.refused').map((e) => e.fields['path']);

describe('a logged path holds no credential, key or code, presented or not (the step 3 review, round 1)', () => {
  /** A path whose last segment is a secret, and the bearer the request presents (undefined for none). */
  type Sent = readonly [path: string, bearer: string | undefined];
  it.each<readonly [string, (o: Own) => Sent]>([
    ['a live opening code, no bearer', (o) => [`/v1/${o.keys.keys.openingCode('chat', 'olga')}`, undefined]],
    [
      "another tab's key, this one's presented",
      (o) => [`/v1/health/${o.keys.issue('chat', 'ana').secret}`, o.chat.secret],
    ],
    ['a run of hex longer than a key, no bearer', () => [`/v1/${'0a'.repeat(40)}`, undefined]],
    ['a presented credential of no hex', () => ['/v1/opaque-secret-value', 'opaque-secret-value']],
    [
      'a live opening code, every character percent-encoded, no bearer',
      (o) => [`/v1/${encoded(o.keys.keys.openingCode('chat', 'olga'))}`, undefined],
    ],
    [
      "another tab's key, every other character percent-encoded, this one's presented",
      (o) => [`/v1/health/${encoded(o.keys.issue('chat', 'ana').secret, 2)}`, o.chat.secret],
    ],
    ['the main key, every third character percent-encoded, no bearer', () => [`/v1/${encoded(MAIN, 3)}`, undefined]],
    [
      'a live opening code, percent-encoded twice (every character, then every character of that), no bearer',
      (o) => [`/v1/${encoded(encoded(o.keys.keys.openingCode('chat', 'olga')))}`, undefined],
    ],
    [
      "another tab's key, percent-encoded at every other character and that at every third, this one's presented",
      (o) => [`/v1/health/${encoded(encoded(o.keys.issue('chat', 'ana').secret, 2), 3)}`, o.chat.secret],
    ],
    [
      'the main key, percent-encoded three times, no bearer',
      () => [`/v1/${encoded(encoded(encoded(MAIN)))}`, undefined],
    ],
    [
      'a presented credential of characters a URL escapes, written with lower-case escapes',
      () => ['/v1/opaque%2bsecret%2fvalue%3d%21', 'opaque+secret/value=!'],
    ],
  ])('%s', async (_label, make) => {
    const o = await own();
    try {
      const [path, bearer] = make(o);
      await (bearer === undefined ? fetch(`${o.h.base}${path}`) : o.request(path, bearer));
      // Each path's secret is its last segment.
      expect(refusedPaths(o.h)).toEqual([`${path.slice(0, path.lastIndexOf('/') + 1)}<credential>`]);
    } finally {
      await o.h.close();
    }
  });

  it('redacts a code the 200-character cut would halve, before the cut', async () => {
    const o = await own();
    try {
      const code = o.keys.keys.openingCode('chat', 'olga');
      const filler = 'x'.repeat(180);
      expect((await fetch(`${o.h.base}/v1/${filler}${code}`)).status).toBe(401);
      expect(refusedPaths(o.h)).toEqual([`/v1/${filler}<credential>`.slice(0, 200)]);
      expect(JSON.stringify(o.h.logger.entries)).not.toContain(code.slice(0, 16));
      // Not presented, so not spent: it still trades.
      expect(o.keys.keys.trade(code)).toBeDefined();
    } finally {
      await o.h.close();
    }
  });
});

describe("a failed request's logged path is the path it was routed by (the step 3 review, round 1)", () => {
  it.each<readonly [string, (port: number) => string]>([
    ['dot segments', () => `/v1/apps/./run?app=chat`],
    ['the absolute form', (port) => `http://127.0.0.1:${String(port)}/v1/apps/run?app=chat`],
  ])('a handler that throws, sent with %s: logged as /v1/apps/run', async (_label, target) => {
    const o = await own({
      overrides: {
        appRuns: {
          list: () => Promise.resolve(LISTING),
          cancel: () => false,
          run: () => Promise.reject(new Error('the run failed')),
          check: () => Promise.reject(new Error('not read')),
          start: () => Promise.reject(new Error('not read')),
        },
      },
    });
    try {
      const port = Number(new URL(o.h.base).port);
      expect((await raw(o.h.base, 'GET', target(port), MAIN)).status).toBe(500);
      expect(o.h.logger.entries.map((e) => [e.event, e.fields['url']])).toEqual([
        ['http.handler_failed', '/v1/apps/run'],
      ]);
    } finally {
      await o.h.close();
    }
  });

  it.each<readonly [string, (port: number) => string]>([
    ['dot segments', () => `/v1/apps/./chat/api/chats/${CHAT_ID}`],
    ['the absolute form', (port) => `http://127.0.0.1:${String(port)}/v1/apps/chat/api/chats/${CHAT_ID}`],
  ])('a failure in an API path sent with %s: logged cut to its slug, no chat id', async (_label, target) => {
    const throwing: DaemonServerProps['appKeys'] = {
      openingCode: () => 'not made',
      trade: () => undefined,
      find: () => {
        throw new Error('the key store failed');
      },
      end: () => undefined,
      onEnd: () => () => undefined,
    };
    const failing = await own({ overrides: { appKeys: throwing } });
    try {
      const port = Number(new URL(failing.h.base).port);
      expect((await raw(failing.h.base, 'GET', target(port), WRONG)).status).toBe(500);
      expect(failing.h.logger.entries.map((e) => [e.event, e.fields['url']])).toEqual([
        ['http.handler_failed', '/v1/apps/chat/api/*'],
      ]);
      expect(JSON.stringify(failing.h.logger.entries)).not.toContain(CHAT_ID);
    } finally {
      await failing.h.close();
    }
  });
});

describe("an encoded slash in a failed request's path is not a slash to the log (the step 3 review, round 1)", () => {
  it('a failure in an API path whose slug holds %2F: the cut still holds, no chat id', async () => {
    const throwing: DaemonServerProps['appKeys'] = {
      openingCode: () => 'not made',
      trade: () => undefined,
      find: () => {
        throw new Error('the key store failed');
      },
      end: () => undefined,
      onEnd: () => () => undefined,
    };
    const failing = await own({ overrides: { appKeys: throwing } });
    try {
      const target = `/v1/apps/chat%2Fx/api/chats/${CHAT_ID}`;
      expect((await raw(failing.h.base, 'GET', target, WRONG)).status).toBe(500);
      expect(failing.h.logger.entries.map((e) => [e.event, e.fields['url']])).toEqual([
        ['http.handler_failed', '/v1/apps/<slug>/api/*'],
      ]);
      expect(JSON.stringify(failing.h.logger.entries)).not.toContain(CHAT_ID);
    } finally {
      await failing.h.close();
    }
  });
});

describe('a request target that is no URL', () => {
  it('is 400, routed nowhere and logged nowhere', async () => {
    const o = await own();
    try {
      // An absolute form whose host does not parse: its scheme is nothing the daemon reads.
      expect(await raw(o.h.base, 'GET', 'https://[/v1/health', MAIN)).toEqual({
        status: 400,
        body: { error: 'the request target is no URL' },
      });
      expect(o.h.logger.entries).toEqual([]);
    } finally {
      await o.h.close();
    }
  });
});

describe('odd paths on the API and file routes, with an application key (the step 3 review, round 1)', () => {
  const NO_API = {
    status: 404,
    body: { code: 'no_api', message: 'the application chat serves no API', retryable: false },
  };
  it('each is answered as the path it is made canonical to, and never reaches another application or channel', async () => {
    const o = await own({ overrides: { fileChannel: (id) => Promise.resolve(FILE_CHANNELS.get(id)) } });
    try {
      const port = String(Number(new URL(o.h.base).port));
      const absolute = (path: string) => `http://127.0.0.1:${port}${path}`;
      const cases: readonly (readonly [string, unknown])[] = [
        // The API's routes.
        ['/v1/apps/./chat/api/chats', NO_API],
        ['/v1/apps/chat/./api/chats', NO_API],
        ['/v1/apps/chat/../other/api/chats', API_FORBIDDEN],
        ['/v1/apps/x/../other/api/chats', API_FORBIDDEN],
        ['/v1/apps/%63hat/api/chats', API_FORBIDDEN],
        ['/v1/apps/chat%2F..%2Fother/api/chats', API_FORBIDDEN],
        ['/v1/apps/chat/api/', NO_API],
        ['/v1/apps/chat/api', NO_API],
        ['/v1/apps//chat/api/chats', FORBIDDEN],
        ['/v1//apps/chat/api/chats', FORBIDDEN],
        [absolute('/v1/apps/chat/api/chats'), NO_API],
        [absolute('/v1/apps/other/api/chats'), API_FORBIDDEN],
        // A returned file's.
        [`/v1/channel/files/./${FILE_ID}`, OWN_FILE_UNKNOWN],
        [`/v1/channel/files/x/../${OTHER_FILE_ID}`, FORBIDDEN],
        [`/v1/channel/files/${OTHER_FILE_ID}`, FORBIDDEN],
        [`/v1/channel/files/%30${FILE_ID.slice(1)}`, FORBIDDEN],
        [`/v1/channel/files/${FILE_ID}/`, FORBIDDEN],
        [`/v1/channel//files/${FILE_ID}`, FORBIDDEN],
        ['/v1/channel/files/%2e%2e/space', FORBIDDEN],
        [absolute(`/v1/channel/files/${FILE_ID}`), OWN_FILE_UNKNOWN],
        [absolute(`/v1/channel/files/${OTHER_FILE_ID}`), FORBIDDEN],
      ];
      const answered: unknown[] = [];
      for (const [target] of cases) answered.push([target, await raw(o.h.base, 'GET', target, o.chat.secret)]);
      expect(answered).toEqual(cases.map(([target, answer]) => [target, answer]));
    } finally {
      await o.h.close();
    }
  });

  it("a doubled slash before /v1/ is no API path at all: the page files' 404, with no API answer", async () => {
    const o = await own();
    try {
      const answer = await raw(o.h.base, 'GET', '//v1/apps/chat/api/chats', o.chat.secret);
      expect(answer.status).toBe(404);
      expect(JSON.stringify(answer.body)).not.toContain('no_api');
    } finally {
      await o.h.close();
    }
  });

  it('POST /v1/channel/stop naming another channel, or the main one, is 403 and stops nothing', async () => {
    const stopped: string[] = [];
    const o = await own({
      supervisor: {
        stopChannel: (channel: string) => {
          stopped.push(channel);
          return Promise.reject(new Error('not reached'));
        },
      } as unknown as Partial<AgentSupervisor>,
    });
    try {
      for (const channel of ['app-other', 'main'])
        expect(
          await statusAndBody(await o.request(Routes.channelStop, o.chat.secret, json({ channel, source: 'portal' }))),
        ).toEqual(FORBIDDEN);
      expect(stopped).toEqual([]);
    } finally {
      await o.h.close();
    }
  });
});

// ------------------------------------------------------------------ the opening code and the key it gives

describe('POST /v1/apps/open and POST /v1/apps/key (R3)', () => {
  it('the main key gets a code; the code, as the bearer, gets the key once', async () => {
    const o = await own();
    try {
      const opened = await statusAndBody(await o.request(Routes.appsOpen, MAIN, json({ app: 'chat', user: 'olga' })));
      expect(opened.status).toBe(200);
      const { code } = opened.body as { code: string };
      // 64 lower-case hex, as AppKeys draws one: "a1" repeated 32 times matches; "A1" repeated 32 times does not.
      // https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24
      expect(code).toMatch(/^[0-9a-f]{64}$/);
      const traded = await statusAndBody(await o.request(Routes.appsKey, code, { method: 'POST' }));
      const answer = traded.body as { key: string };
      expect(traded).toEqual({
        status: 200,
        body: { key: answer.key, app: 'chat', user: 'olga', expiresAt: new Date(START + APP_KEY_MS).toISOString() },
      });
      expect(o.keys.keys.find(answer.key)).toEqual({
        id: expect.any(String) as unknown,
        slug: 'chat',
        user: 'olga',
        expiresAt: START + APP_KEY_MS,
      });
      // Once: the second trade is refused as any unknown bearer is.
      expect((await o.request(Routes.appsKey, code, { method: 'POST' })).status).toBe(401);
      // The key it gave reaches its application.
      expect((await o.request(Routes.health, answer.key)).status).toBe(200);
    } finally {
      await o.h.close();
    }
  });

  it("a code without user= is for this Mac's account; the relay's credential gets one too", async () => {
    const o = await own();
    try {
      for (const bearer of [MAIN, RELAY]) {
        const { code } = (await (await o.request(Routes.appsOpen, bearer, json({ app: 'chat' }))).json()) as {
          code: string;
        };
        expect(present(o.keys.keys.trade(code), 'the key').key.user).toBe(LOGIN_USER);
      }
    } finally {
      await o.h.close();
    }
  });

  it('refuses an unknown application, a user that is no user id and any other field; and an application key', async () => {
    const o = await own();
    try {
      expect(await statusAndBody(await o.request(Routes.appsOpen, MAIN, json({ app: 'nope' })))).toEqual({
        status: 404,
        body: { error: 'no application "nope"', reason: 'unknown_app' },
      });
      expect((await o.request(Routes.appsOpen, MAIN, json({ app: 'chat', user: 'Bad User' }))).status).toBe(400);
      expect(await statusAndBody(await o.request(Routes.appsOpen, MAIN, json({ app: 'chat', channel: 'x' })))).toEqual({
        status: 400,
        body: { error: 'unknown field(s): channel' },
      });
      expect(await statusAndBody(await o.request(Routes.appsOpen, o.chat.secret, json({ app: 'chat' })))).toEqual(
        FORBIDDEN,
      );
      // The main key is not a code.
      expect(await statusAndBody(await o.request(Routes.appsKey, MAIN, { method: 'POST' }))).toEqual(FORBIDDEN);
    } finally {
      await o.h.close();
    }
  });

  it('a code works until 60,000 ms and not at that instant', async () => {
    const o = await own();
    try {
      const late = o.keys.keys.openingCode('chat', 'olga');
      const inTime = o.keys.keys.openingCode('chat', 'olga');
      o.keys.clock.now = START + OPENING_CODE_MS - 1;
      expect((await o.request(Routes.appsKey, inTime, { method: 'POST' })).status).toBe(200);
      o.keys.clock.now = START + OPENING_CODE_MS;
      expect((await o.request(Routes.appsKey, late, { method: 'POST' })).status).toBe(401);
    } finally {
      await o.h.close();
    }
  });

  it('a code traded while the daemon stops is answered 503, and the key it made ends at once', async () => {
    const o = await own({ overrides: { stopping: () => true } });
    try {
      const code = o.keys.keys.openingCode('chat', 'olga');
      const ended: string[] = [];
      const end = o.keys.keys.end.bind(o.keys.keys);
      o.keys.keys.end = (id) => {
        ended.push(id);
        end(id);
      };
      expect((await o.request(Routes.appsKey, code, { method: 'POST' })).status).toBe(503);
      expect(ended).toHaveLength(1);
    } finally {
      await o.h.close();
    }
  });
});

/** A licence's model and a pack's notice as an agreement lists them (licence-agreement R1, R2). */
const SHOWN_MODEL = {
  id: 'apache-2.0',
  models: [{ id: 'tiny-model', source: 'https://example.test/tiny/README.md', fingerprint: 'a'.repeat(40) }],
};
const SHOWN_NOTICE = { pack: 'thumbs', text: 'The thumbnails notice.', fingerprint: 'b'.repeat(64) };
const UNSHOWN_NOTICE = { pack: 'other-pack', text: 'Another notice.', fingerprint: 'c'.repeat(64) };
/** What a key was shown: both items and the digest of the two. */
const SHOWN = { licences: [SHOWN_MODEL], notices: [SHOWN_NOTICE], digest: DIGEST };

describe("LicenceOffers: one key's offered agreements, item by item (R16), gone when it ends", () => {
  it('holds what a key was shown for that key only: its digest with only the items it was shown', async () => {
    const k = appKeys();
    const offers = new LicenceOffers(k.keys);
    const a = k.issue('chat', 'olga');
    const b = k.issue('chat', 'olga');
    offers.offer(a.key, SHOWN);
    expect([
      offers.offered(a.key, SHOWN),
      offers.offered(b.key, SHOWN),
      // The digest it was shown, naming an item it was not.
      offers.offered(a.key, { ...SHOWN, notices: [UNSHOWN_NOTICE] }),
      offers.offered(a.key, { ...SHOWN, notices: [SHOWN_NOTICE, UNSHOWN_NOTICE] }),
      // Items it was shown, under a digest it was not.
      offers.offered(a.key, { ...SHOWN, digest: 'e'.repeat(64) }),
      // A notice it was shown, its text changed.
      offers.offered(a.key, { ...SHOWN, notices: [{ ...SHOWN_NOTICE, text: 'changed' }] }),
    ]).toEqual([true, false, false, false, false, false]);
    k.keys.end(a.key.id);
    expect(offers.offered(a.key, SHOWN)).toBe(false);
    // An offer to a key that has ended already is forgotten on the next microtask, as its end is told then.
    offers.offer(a.key, SHOWN);
    await Promise.resolve();
    expect(offers.offered(a.key, SHOWN)).toBe(false);
    expect(k.errors).toEqual([]);
  });

  it("offers a conflict's lists again only when every item in them was shown to that key (R16)", () => {
    const k = appKeys();
    const offers = new LicenceOffers(k.keys);
    const a = k.issue('chat', 'olga');
    const shorter = { licences: [SHOWN_MODEL], notices: [], digest: 'e'.repeat(64) };
    const wider = { licences: [], notices: [UNSHOWN_NOTICE], digest: 'f'.repeat(64) };
    // Never shown anything: a conflict offers it nothing.
    offers.offerAgain(a.key, shorter);
    expect(offers.offered(a.key, shorter)).toBe(false);
    offers.offer(a.key, SHOWN);
    offers.offerAgain(a.key, shorter);
    offers.offerAgain(a.key, wider);
    expect([offers.offered(a.key, shorter), offers.offered(a.key, wider)]).toEqual([true, false]);
    expect(k.errors).toEqual([]);
  });
});
