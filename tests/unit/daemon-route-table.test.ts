// Chat part 2, T7 (docs/plans/chat.md, design 5.5, 5.8, 5.8a, 5.11; "Routes an application key may use"): every route
// the daemon serves, read from the server's own exported lists, with every caller a key of a website session can be told
// from: no key, a wrong one, a local application key, the relay's session key and a page's (each while the website's
// access is on, watch only and off), and each session key from the wrong origin. Each pair is answered as this file's own
// table says, written out here apart from the code: a route the server serves and the table lacks fails the walk, so a
// route added tomorrow is refused to a session key until a row here names it. The session key's own column is also held
// equal to SESSION_KEY_ROUTES, the one place the daemon holds it, and the local key's to APP_KEY_ROUTES. Whatever is
// refused reaches no handler; whatever a session key is admitted to is never the guard's refusal.

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { APP_KEY_ROUTES, LicenceOffers, SESSION_KEY_ROUTES } from '../../src/daemon/apps/key-routes.js';
import { KeyView } from '../../src/daemon/apps/key-view.js';
import { AppKeys } from '../../src/daemon/apps/keys.js';
import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { SessionKeys } from '../../src/daemon/apps/session-keys.js';
import type { WebAccess } from '../../src/daemon/cloud/channel-settings.js';
import { RefusalLog } from '../../src/daemon/refusal-log/index.js';
import { AGENT_ROUTES, PREFIX_ROUTES, V1_ROUTES } from '../../src/daemon/server.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { Routes, type AppsResponse } from '../../src/shared/protocol.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

const MAIN = 'c'.repeat(64);
const RELAY = 'e'.repeat(64);
const WRONG = 'f'.repeat(64);
const SID = '0123456789abcdef0123456789abcdef';
const CAL = 'a1'.repeat(20);
const LOGIN_USER = 'mac-user';
const FILE_ID = '0123456789abcdef0123456789abcdef';

/** Every caller of the walk. A session key is the relay's (no Origin) or a page's (its own Origin), in each access. */
type Column =
  | 'none'
  | 'wrong'
  | 'local'
  | 'relay-on'
  | 'relay-watch'
  | 'relay-off'
  | 'page-on'
  | 'page-watch'
  | 'page-off'
  | 'relay-from-page'
  | 'page-from-nowhere';
const COLUMNS: readonly Column[] = [
  'none',
  'wrong',
  'local',
  'relay-on',
  'relay-watch',
  'relay-off',
  'page-on',
  'page-watch',
  'page-off',
  'relay-from-page',
  'page-from-nowhere',
];

/** A route's row: whether a local key and a session key may use it, or `agent` for the containers' family. */
type Row = { readonly local: boolean; readonly session: boolean } | 'agent';
const BOTH: Row = { local: true, session: true };
const LOCAL_ONLY: Row = { local: true, session: false };
const NEITHER: Row = { local: false, session: false };

/** Every route the daemon serves, and who of the two keys may use it. A route not here fails the walk. */
const TABLE: Readonly<Record<string, Row>> = {
  [`POST ${Routes.stop}`]: NEITHER,
  [`POST ${Routes.portalErrors}`]: BOTH,
  [`POST ${Routes.channelStop}`]: BOTH,
  [`GET ${Routes.definitions}`]: NEITHER,
  [`GET ${Routes.demos}`]: NEITHER,
  [`GET ${Routes.workflows}`]: NEITHER,
  [`GET ${Routes.telemetry}`]: NEITHER,
  [`GET ${Routes.resources}`]: NEITHER,
  [`GET ${Routes.modelsInUse}`]: NEITHER,
  [`GET ${Routes.blackboard}`]: NEITHER,
  [`GET ${Routes.health}`]: BOTH,
  [`POST ${Routes.modulesEnable}`]: NEITHER,
  [`POST ${Routes.licences}`]: BOTH,
  [`GET ${Routes.modulesSetup}`]: BOTH,
  [`POST ${Routes.modulesSetup}`]: BOTH,
  [`POST ${Routes.modulesTest}`]: BOTH,
  [`POST ${Routes.conversations}`]: BOTH,
  [`POST ${Routes.agents}`]: NEITHER,
  [`POST ${Routes.channelSpace}`]: LOCAL_ONLY,
  [`POST ${Routes.channelFiles}`]: LOCAL_ONLY,
  [`GET ${Routes.state}`]: NEITHER,
  [`GET ${Routes.notes}`]: NEITHER,
  [`POST ${Routes.stateReset}`]: NEITHER,
  [`GET ${Routes.channel}`]: BOTH,
  [`GET ${Routes.apps}`]: BOTH,
  [`GET ${Routes.appsRun}`]: BOTH,
  [`POST ${Routes.appsRun}`]: BOTH,
  [`POST ${Routes.appsOpen}`]: NEITHER,
  [`POST ${Routes.appsKey}`]: NEITHER,
  [`GET ${Routes.approvals}/<id>`]: NEITHER,
  [`POST ${Routes.approvals}/<id>`]: NEITHER,
  [`POST ${Routes.jobs}/<id>/cancel`]: NEITHER,
  [`HEAD ${Routes.channelFiles}/<id>`]: NEITHER,
  [`GET ${Routes.channelFiles}/<id>`]: LOCAL_ONLY,
  [`DELETE ${Routes.channelFiles}/<id>`]: NEITHER,
  [`GET ${Routes.apps}/<slug>/api/*`]: BOTH,
  [`POST ${Routes.apps}/<slug>/api/*`]: BOTH,
  [`PATCH ${Routes.apps}/<slug>/api/*`]: BOTH,
  [`DELETE ${Routes.apps}/<slug>/api/*`]: BOTH,
  [`GET ${Routes.agentChannel}`]: 'agent',
  [`POST ${Routes.agentMessages}`]: 'agent',
  [`POST ${Routes.agentAck}`]: 'agent',
  [`POST ${Routes.agentStateSave}`]: 'agent',
  [`POST ${Routes.agentEraseThread}`]: 'agent',
  [`POST ${Routes.agentCalls}`]: 'agent',
  [`POST ${Routes.agentCallAnswer}`]: 'agent',
  [`POST ${Routes.agentApi}/<id>`]: 'agent',
  [`POST ${Routes.agentApi}/<id>/events`]: 'agent',
  [`POST ${Routes.agentLaunch}`]: 'agent',
  [`GET ${Routes.agentRoster}`]: 'agent',
  [`POST ${Routes.agentAllowance}`]: 'agent',
  [`GET ${Routes.agentSpace}`]: 'agent',
  [`POST ${Routes.agentResume}`]: 'agent',
  [`POST ${Routes.agentChat}`]: 'agent',
  [`POST ${Routes.agentChatCompletions}`]: 'agent',
  [`GET ${Routes.agentModels}`]: 'agent',
  [`POST ${Routes.agentRepoCopyIn}`]: 'agent',
  [`POST ${Routes.agentRepoCopyOut}`]: 'agent',
  [`POST ${Routes.agentWorkspaceInstall}`]: 'agent',
  [`POST ${Routes.agentModuleCall}`]: 'agent',
  [`POST ${Routes.agentEmbed}`]: 'agent',
  [`GET ${Routes.agentBlackboard}`]: 'agent',
  [`POST ${Routes.agentBlackboard}`]: 'agent',
  [`POST ${Routes.agentNotesRead}`]: 'agent',
  [`POST ${Routes.agentNotesWrite}`]: 'agent',
  [`POST ${Routes.agentTraces}`]: 'agent',
  [`POST ${Routes.agentRunModels}`]: 'agent',
  [`DELETE ${Routes.agentRunModels}`]: 'agent',
  [`POST ${Routes.agentDatasetsStage}`]: 'agent',
  [`POST ${Routes.agentDatasetsSearch}`]: 'agent',
  [`POST ${Routes.agentJobs}`]: 'agent',
  [`GET ${Routes.agentJobs}/<id>`]: 'agent',
  [`POST ${Routes.agentJobs}/<id>/cancel`]: 'agent',
  [`POST ${Routes.agentJobs}/<id>/collect`]: 'agent',
  [`POST ${Routes.agentJobs}/<id>/discard`]: 'agent',
};

/** Every route the server serves, from its own exported lists. */
const SERVED: readonly string[] = [...Object.keys(V1_ROUTES), ...Object.keys(AGENT_ROUTES), ...PREFIX_ROUTES];

/** Each served route with its row; a route with none, or a row for a route not served, throws. */
export function classified(routes: readonly string[], table: Readonly<Record<string, Row>>): [string, Row][] {
  const missing = routes.filter((route) => !Object.hasOwn(table, route));
  if (missing.length > 0) throw new Error(`no row in the test's table for ${missing.join(', ')}`);
  const stale = Object.keys(table).filter((route) => !routes.includes(route));
  if (stale.length > 0) throw new Error(`rows for routes the server does not serve: ${stale.join(', ')}`);
  return routes.map((route) => [route, present(table[route], route)]);
}

/** What a caller is answered: the guard's refusal (its status and reason), the switch's failure, or admitted. */
interface Expected {
  readonly answer: 'refused' | 'switched' | 'admitted';
  readonly status?: number;
  readonly reason?: string;
}

const UNAUTHENTICATED = 401;
const FORBIDDEN_STATUS = 403;
const SWITCH_OFF_STATUS = 503;
const ADMITTED: Expected = { answer: 'admitted' };
const refusedAs = (status: number, reason: string): Expected => ({ answer: 'refused', status, reason });
const switchedAs = (reason: 'switch_off' | 'input_off'): Expected => ({
  answer: 'switched',
  status: reason === 'switch_off' ? SWITCH_OFF_STATUS : FORBIDDEN_STATUS,
  reason,
});

/**
 * The routes whose handler refuses this walk's request by its own check, as the guard would: a licence the key was never
 * shown (ruling R16), for a local key and a session key alike (docs/plans/chat.md, "First run on the website"). The
 * guard's part is held by the columns' equality with APP_KEY_ROUTES and SESSION_KEY_ROUTES.
 */
const HANDLER_REFUSES: ReadonlySet<string> = new Set([`POST ${Routes.licences}`]);

/** The answer `column` must get on `route`, from the row alone. */
function expected(route: string, row: Row, column: Column): Expected {
  const method = route.split(' ')[0];
  if (row === 'agent') return refusedAs(UNAUTHENTICATED, column === 'none' ? 'token_missing' : 'token_invalid');
  if (column === 'none') return refusedAs(UNAUTHENTICATED, 'credential_missing');
  if (column === 'wrong' || column === 'relay-from-page' || column === 'page-from-nowhere')
    return refusedAs(UNAUTHENTICATED, 'credential_invalid');
  if (column === 'local')
    return row.local && !HANDLER_REFUSES.has(route) ? ADMITTED : refusedAs(FORBIDDEN_STATUS, 'forbidden');
  if (!row.session) return refusedAs(FORBIDDEN_STATUS, 'forbidden');
  if (column.endsWith('-off')) return switchedAs('switch_off');
  if (column.endsWith('-watch') && method !== 'GET') return switchedAs('input_off');
  return HANDLER_REFUSES.has(route) ? refusedAs(FORBIDDEN_STATUS, 'forbidden') : ADMITTED;
}

const LISTING: AppsResponse = {
  contract: { major: 1, minor: 5 },
  capabilities: ['api.call'],
  version: 't',
  build: 't',
  apps: [],
};

/** The application `chat`, as AppsServer holds one: an API's for a session key's rules, none for its files. */
function loaded(slug: string): LoadedApp {
  return {
    application: {
      slug,
      title: slug,
      summary: `The ${slug} application.`,
      entry: 'app.js',
      teams: [`${slug}_team`],
      contract: { major: 1, minMinor: 0 },
    },
    version: '0.1.0',
    bundle: 'b'.repeat(64),
    intact: true,
  };
}

/** What each route is sent: the path, its query and body naming the application `chat` and its channel, no user. */
const QUERY: Readonly<Record<string, string>> = {
  [`GET ${Routes.appsRun}`]: '?app=chat',
  [`GET ${Routes.modulesSetup}`]: '?app=chat',
  [`POST ${Routes.modulesSetup}`]: '?app=chat',
  [`POST ${Routes.modulesTest}`]: '?app=chat',
  [`GET ${Routes.channel}`]: '?name=app-chat',
  [`POST ${Routes.channelFiles}`]: '?channel=app-chat',
  [`GET ${Routes.telemetry}`]: '?channel=app-chat',
  [`GET ${Routes.blackboard}`]: '?channel=app-chat',
};
const BODY: Readonly<Record<string, unknown>> = {
  [`POST ${Routes.portalErrors}`]: { reason: 'timeout', detail: 'GET /v1/apps: no answer' },
  [`POST ${Routes.channelStop}`]: { channel: 'app-chat', source: 'portal' },
  [`POST ${Routes.conversations}`]: { channel: 'app-chat', message: 'hello' },
  [`POST ${Routes.channelSpace}`]: { channel: 'app-chat' },
  [`POST ${Routes.appsRun}`]: { app: 'chat' },
  [`POST ${Routes.appsOpen}`]: { app: 'chat' },
  [`POST ${Routes.licences}`]: { how: 'portal', agreement: { licences: [], notices: [], digest: 'd'.repeat(64) } },
  [`POST ${Routes.modulesSetup}`]: { capability: 'web-search', values: { TAVILY_API_KEY: 'tvly-test-not-a-real-key' } },
  [`POST ${Routes.modulesTest}`]: { capability: 'web-search' },
};

function requestOf(route: string): { readonly method: string; readonly path: string; readonly body?: string } {
  const [method, pattern] = route.split(' ') as [string, string];
  const path = pattern
    .replace(`${Routes.approvals}/<id>`, `${Routes.approvals}/9f3c2a7b1d4e5f60`)
    .replace(`${Routes.channelFiles}/<id>`, `${Routes.channelFiles}/${FILE_ID}`)
    .replace('<id>', '9f3c2a7b1d4e5f61')
    .replace('/<slug>/api/*', '/chat/api/chats/7c1d');
  return {
    method,
    path: `${path}${QUERY[route] ?? ''}`,
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(BODY[route] ?? {}) }),
  };
}

interface Walk {
  readonly h: ServerHarness;
  readonly refusals: RefusalLog;
  readonly refused: RecordingLogger;
  readonly access: { now: WebAccess };
  readonly origin: string;
  readonly bearer: Readonly<Record<'local' | 'relay' | 'page', string>>;
}

/** The daemon with stand-ins that refuse every call (the handlers' answers are not this walk's), and the keys of the walk. */
async function walk(): Promise<Walk> {
  const local = new AppKeys({
    now: () => Date.now(),
    random: (bytes) => Buffer.alloc(bytes, 7),
    setTimer: () => () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  let draws = 0;
  const sessions = new SessionKeys({
    now: () => Date.now(),
    random: (bytes) =>
      createHash('sha256')
        .update(`draw ${String(++draws)}`)
        .digest()
        .subarray(0, bytes),
    setTimer: () => () => undefined,
    onError: (error) => {
      throw error;
    },
    hasApi: () => true,
    loginUser: LOGIN_USER,
  });
  const view = new KeyView(local, sessions);
  const refused = new RecordingLogger();
  const refusals = new RefusalLog({ logger: refused, schedule: new ManualSchedule().schedule, windowMs: 1_000 });
  const access: { now: WebAccess } = { now: 'on' };
  const h = await serverHarness(
    { isAgentToken: () => false },
    {
      credential: MAIN,
      relayCredential: RELAY,
      loginUser: LOGIN_USER,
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
      refusals,
      webAccess: () => access.now,
      // The file a download names is the walk's application's channel's.
      fileChannel: () => Promise.resolve('app-chat'),
      apps: { get: (slug: string) => (slug === 'chat' ? loaded(slug) : undefined), file: () => undefined },
      appRuns: {
        list: () => Promise.resolve(LISTING),
        run: () => Promise.reject(new Error('not this walk')),
        check: () => Promise.reject(new Error('not this walk')),
        start: () => Promise.reject(new Error('not this walk')),
        cancel: () => false,
      },
    },
  );
  const origin = new URL(h.base).origin;
  const binding = { sid: SID, cal: CAL, role: 'owner' as const };
  const relay = sessions.issue({ ...binding, origin: null }, 'chat');
  const code = sessions.openingCode({ ...binding, origin }, 'chat');
  if (!relay.ok || !code.ok) throw new Error('the walk could not make its session keys');
  const page = sessions.trade(code.code, origin);
  if (!page.ok) throw new Error('the walk could not trade its page key');
  const traded = present(local.trade(local.openingCode('chat', 'olga')), 'the local key');
  return {
    h,
    refusals,
    refused,
    access,
    origin,
    bearer: { local: traded.secret, relay: relay.secret, page: page.secret },
  };
}

/** The request of `column`: its bearer, its Origin header, and the access it is sent under. */
function callerOf(
  w: Walk,
  column: Column,
): { readonly bearer?: string; readonly origin?: string; readonly access: WebAccess } {
  const access = (['watch', 'off'] as const).find((each) => column.endsWith(`-${each}`)) ?? 'on';
  if (column === 'none') return { access };
  if (column === 'wrong') return { bearer: WRONG, access };
  if (column === 'local') return { bearer: w.bearer.local, access };
  if (column === 'relay-from-page') return { bearer: w.bearer.relay, origin: w.origin, access };
  if (column === 'page-from-nowhere') return { bearer: w.bearer.page, access };
  return column.startsWith('relay')
    ? { bearer: w.bearer.relay, access }
    : { bearer: w.bearer.page, origin: w.origin, access };
}

async function send(
  w: Walk,
  request: { readonly method: string; readonly path: string; readonly body?: string },
  caller: { readonly bearer?: string; readonly origin?: string },
): Promise<{ readonly status: number; readonly text: string; readonly failureHeader: string | null }> {
  const controller = new AbortController();
  const response = await fetch(`${w.h.base}${request.path}`, {
    method: request.method,
    headers: {
      'content-type': 'application/json',
      ...(caller.bearer === undefined ? {} : { authorization: `Bearer ${caller.bearer}` }),
      ...(caller.origin === undefined ? {} : { origin: caller.origin }),
    },
    ...(request.body === undefined ? {} : { body: request.body }),
    signal: controller.signal,
  });
  // A stream the walk admitted is not read to its end: its head is the answer.
  const streamed = response.headers.get('content-type') === 'text/event-stream';
  const text = streamed ? '' : await response.text();
  if (streamed) controller.abort();
  return { status: response.status, text, failureHeader: response.headers.get('asha-failure') };
}

/**
 * What a request was answered, in the form of {@link Expected}: refused when the guard recorded a refusal, switched when
 * the session's rules logged one (its code from a body marked `asha-failure`), else admitted, never with the guard's 401.
 */
function observed(
  answer: { readonly status: number; readonly text: string; readonly failureHeader: string | null },
  reasons: readonly unknown[],
  switched: number,
): Expected {
  if (reasons.length > 0) return { answer: 'refused', status: answer.status, reason: reasons.map(String).join(', ') };
  if (switched > 0) {
    const code = String((JSON.parse(answer.text) as { readonly code?: unknown }).code);
    return {
      answer: 'switched',
      status: answer.status,
      reason: answer.failureHeader === '1' ? code : 'no asha-failure',
    };
  }
  return answer.status === UNAUTHENTICATED ? { answer: 'refused', status: answer.status } : ADMITTED;
}

describe('the route table of a session key (chat part 2, T7)', () => {
  it("answers every route with every caller as the test's table says, and a refused call is the guard's or the switch's", async () => {
    const w = await walk();
    try {
      const seen: string[] = [];
      for (const [route, row] of classified(SERVED, TABLE))
        for (const column of COLUMNS) {
          const caller = callerOf(w, column);
          w.access.now = caller.access;
          w.refusals.flush();
          w.refused.entries.length = 0;
          w.h.logger.entries.length = 0;
          const request = requestOf(route);
          const answer = await send(w, request, caller);
          w.refusals.flush();
          const want = expected(route, row, column);
          const pair = `${route} with ${column}`;
          const reasons = w.refused.entries.map((entry) => entry.fields['reason']);
          const switched = w.h.logger.entries.filter((entry) => entry.event === 'http.session_refused');
          expect({ pair, ...observed(answer, reasons, switched.length) }).toEqual({ pair, ...want });
          seen.push(pair);
        }
      expect(seen).toHaveLength(SERVED.length * COLUMNS.length);
    } finally {
      await w.h.close();
    }
  });

  it('holds the session column equal to SESSION_KEY_ROUTES and the local column to APP_KEY_ROUTES, both served', () => {
    const column = (side: 'local' | 'session'): string[] =>
      Object.entries(TABLE)
        .filter(([, row]) => row !== 'agent' && row[side])
        .map(([route]) => route)
        .sort(byCodeUnit);
    expect(column('session')).toEqual(Object.keys(SESSION_KEY_ROUTES).sort(byCodeUnit));
    expect(column('local')).toEqual(Object.keys(APP_KEY_ROUTES).sort(byCodeUnit));
    expect(Object.keys(SESSION_KEY_ROUTES).filter((route) => !SERVED.includes(route))).toEqual([]);
  });

  it('fails the walk for a route the table does not classify, and for a row of a route not served', () => {
    expect(() => classified([...SERVED, 'GET /v1/added-tomorrow'], TABLE)).toThrow(
      "no row in the test's table for GET /v1/added-tomorrow",
    );
    expect(() => classified(SERVED.slice(1), TABLE)).toThrow(
      `rows for routes the server does not serve: ${present(SERVED[0], 'a route')}`,
    );
  });
});
