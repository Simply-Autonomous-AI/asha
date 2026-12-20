// Chat part 2, T10 (docs/plans/chat.md, design 5.8a, S3 "Direct only", S4; R1, R93, R94, R193, N15, S-l, S-m): the
// guard by which the website's own page, at the stage's origin, reaches this server straight from the browser, and no
// other page does. Every request is sent over a real socket with real `Host` and `Origin` headers, to the real server,
// the real session keys, the real proofs and the real local keys behind one KeyView. The Host check comes first, then
// the preflight, then the credentials; an Origin that is neither the daemon's own nor the stage's is refused before
// any credential is read, and the stage's is admitted only with a page key of that origin, a code trade or the proof.
// Answers to the stage's origin carry its exact origin, `Vary: Origin` and the headers a page may read; nobody else gets
// any of them. The proof is answered with the port the daemon bound and the origin it is configured with, never one
// taken from the request, counts only asks that passed the Host and Origin checks, and is answered, as the trade is,
// whatever the website's access.

import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { DirectProofs, answerOf } from '../../src/daemon/apps/direct-proof.js';
import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { LicenceOffers, SESSION_KEY_ROUTES } from '../../src/daemon/apps/key-routes.js';
import { KeyView } from '../../src/daemon/apps/key-view.js';
import { AppKeys } from '../../src/daemon/apps/keys.js';
import { SessionKeys } from '../../src/daemon/apps/session-keys.js';
import type { WebAccess } from '../../src/daemon/cloud/channel-settings.js';
import { RefusalLog } from '../../src/daemon/refusal-log/index.js';
import { AGENT_ROUTES, PREFIX_ROUTES, V1_ROUTES } from '../../src/daemon/server.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { Routes, type AppKeyResponse, type AppsResponse } from '../../src/shared/protocol.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

const OK = 200;
const NO_CONTENT = 204;
const BAD_REQUEST = 400;
const UNAUTHENTICATED = 401;
const FORBIDDEN_STATUS = 403;
const NOT_FOUND = 404;
const TOO_MANY = 429;
const SERVICE_UNAVAILABLE = 503;
const MAIN = 'c'.repeat(64);
const RELAY = 'e'.repeat(64);
const WRONG = 'f'.repeat(64);
const LOGIN_USER = 'mac-user';
const SID = '0123456789abcdef0123456789abcdef';
const CAL = 'a1'.repeat(20);
/** The stage's website origin, as `webOrigin(cloud)` gives Beta's (cloud/client.ts WEB_ORIGINS). */
const STAGE = 'https://test.simplyautonomous.ai';
/** Another website, and another stage's. */
const ELSEWHERE = 'https://example.org';
const PROD = 'https://simplyautonomous.ai';
/** The three headers an answer to the stage's origin carries, and nobody else's. */
const EXPOSED = 'asha-failure, retry-after, www-authenticate, content-type';
const CORS_HEADERS = ['access-control-allow-origin', 'vary', 'access-control-expose-headers'] as const;
/** Every header any CORS answer could carry: an answer to anyone but the stage carries none of them. */
const ANY_CORS = [
  ...CORS_HEADERS,
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-max-age',
  'access-control-allow-private-network',
  'access-control-allow-credentials',
] as const;
const ASKS_PER_MINUTE = 60;
const SECONDS_PER_MINUTE = 60;
const FOREIGN_ASKS = 100;
const CHALLENGE = '5c'.repeat(32);

const LISTING: AppsResponse = {
  contract: { major: 1, minor: 5 },
  capabilities: ['api.call'],
  version: 't',
  build: 't',
  apps: [],
};

/** The application `chat`, with an API, as AppsServer holds one. */
function loaded(slug: string): LoadedApp {
  return {
    application: {
      slug,
      title: slug,
      summary: `The ${slug} application.`,
      entry: 'app.js',
      teams: [`${slug}_team`],
      contract: { major: 1, minMinor: 0 },
      api: { member: 'director', major: 1 },
    },
    version: '0.1.0',
    bundle: 'b'.repeat(64),
    intact: true,
  };
}

/** How often each credential read and each proof was asked of the stores: what a foreign origin must never reach. */
interface Reads {
  find: number;
  trade: number;
  sessionTrade: number;
  answer: number;
  agentToken: number;
}

interface Guarded {
  readonly h: ServerHarness;
  readonly port: number;
  readonly sessions: SessionKeys;
  readonly local: AppKeys;
  readonly proofs: DirectProofs;
  readonly clock: { now: number };
  readonly access: { now: WebAccess };
  readonly origin: { now: string | undefined };
  readonly reads: Reads;
  readonly refusals: RefusalLog;
  readonly refused: RecordingLogger;
  /** A page key of the stage's origin, the relay's key of the same session, and a local key. */
  readonly page: string;
  readonly relay: string;
  readonly localKey: string;
  /** A fresh opening code of the session for `slug` at `origin` (the stage's by default). */
  code(slug?: string, origin?: string): string;
}

/** The server with the real stores, counted, the stage's origin configured, and the keys of one session. */
async function guarded(): Promise<Guarded> {
  const clock = { now: Date.UTC(2026, 11, 16, 12) };
  const reads: Reads = { find: 0, trade: 0, sessionTrade: 0, answer: 0, agentToken: 0 };
  const local = new AppKeys({
    now: () => clock.now,
    random: (bytes) => randomBytes(bytes),
    setTimer: () => () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  const sessions = new SessionKeys({
    now: () => clock.now,
    random: (bytes) => randomBytes(bytes),
    setTimer: () => () => undefined,
    onError: (error) => {
      throw error;
    },
    hasApi: () => true,
    loginUser: LOGIN_USER,
  });
  const proofs = new DirectProofs({ now: () => clock.now, random: (bytes) => randomBytes(bytes) });
  const view = new KeyView(local, sessions);
  const refused = new RecordingLogger();
  const refusals = new RefusalLog({ logger: refused, schedule: new ManualSchedule().schedule, windowMs: 1_000 });
  const access: { now: WebAccess } = { now: 'on' };
  const origin: { now: string | undefined } = { now: STAGE };
  const h = await serverHarness(
    {
      isAgentToken: () => {
        reads.agentToken += 1;
        return false;
      },
    },
    {
      credential: MAIN,
      relayCredential: RELAY,
      loginUser: LOGIN_USER,
      appKeys: {
        openingCode: (slug, user) => local.openingCode(slug, user),
        trade: (code) => {
          reads.trade += 1;
          return local.trade(code);
        },
        find: (secret, from) => {
          reads.find += 1;
          return view.find(secret, from);
        },
        onEnd: (id, ended) => view.onEnd(id, ended),
        end: (id) => {
          view.end(id);
        },
      },
      sessionTrade: (code, from) => {
        reads.sessionTrade += 1;
        return sessions.trade(code, from);
      },
      proofs: {
        answer: (ask) => {
          reads.answer += 1;
          return proofs.answer(ask);
        },
      },
      licenceOffers: new LicenceOffers(view),
      refusals,
      webAccess: () => access.now,
      webOrigin: () => origin.now,
      fileChannel: () => Promise.resolve('app-chat'),
      apps: { get: (slug: string) => (slug === 'chat' ? loaded(slug) : undefined), file: () => undefined },
      appRuns: {
        list: () => Promise.resolve(LISTING),
        run: () => Promise.reject(new Error('not this test')),
        check: () => Promise.reject(new Error('not this test')),
        start: () => Promise.reject(new Error('not this test')),
        cancel: () => false,
      },
    },
  );
  const port = Number(new URL(h.base).port);
  const binding = { sid: SID, cal: CAL, role: 'owner' as const };
  const code = (slug = 'chat', at = STAGE): string => {
    const made = sessions.openingCode({ ...binding, origin: at }, slug);
    if (!made.ok) throw new Error(`no opening code: ${made.code}`);
    return made.code;
  };
  const relay = sessions.issue({ ...binding, origin: null }, 'chat');
  if (!relay.ok) throw new Error('no relay key');
  const page = sessions.trade(code(), STAGE);
  if (!page.ok) throw new Error('no page key');
  const localTraded = local.trade(local.openingCode('chat', 'olga'));
  if (localTraded === undefined) throw new Error('no local key');
  return {
    h,
    port,
    sessions,
    local,
    proofs,
    clock,
    access,
    origin,
    reads,
    refusals,
    refused,
    page: page.secret,
    relay: relay.secret,
    localKey: localTraded.secret,
    code,
  };
}

/** A header's value: sent once, sent twice (an array), not sent (`null`, for `host`), or left out (undefined). */
type Header = string | readonly string[] | null | undefined;

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
}

/**
 * One request over a raw socket, its headers exactly `headers` (`host` the daemon's own unless given; `host: null` sends
 * none; an array sends the header twice). A stream's head is its answer: the stream is cut once its head is read.
 */
function send(
  g: Guarded,
  method: string,
  path: string,
  headers: Readonly<Record<string, Header>> = {},
  body?: string,
): Promise<Answer> {
  // The flat list form (as `rawHeaders`), so a header given twice, `host` among them, is sent twice as it is.
  const named: Readonly<Record<string, Header>> = { host: `127.0.0.1:${String(g.port)}`, ...headers };
  const length = body === undefined ? [] : ['content-length', String(Buffer.byteLength(body))];
  const sent = [
    ...Object.entries(named).flatMap(([name, value]) =>
      value === null || value === undefined ? [] : [value].flat().flatMap((each) => [name, each]),
    ),
    ...length,
  ];
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: g.port, method, path, headers: sent, setHost: false }, (res) => {
      if (res.headers['content-type'] === 'text/event-stream') {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: '' });
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** The CORS headers `answer` carries, by name. */
function corsOf(answer: Answer): Record<string, string | undefined> {
  return Object.fromEntries(
    ANY_CORS.filter((name) => answer.headers[name] !== undefined).map((name) => [name, String(answer.headers[name])]),
  );
}

/** The three headers of an answer to the stage, exactly. */
const STAGE_CORS = {
  'access-control-allow-origin': STAGE,
  vary: 'Origin',
  'access-control-expose-headers': EXPOSED,
};

/** The reasons the guard recorded since the last call. */
function refusalsOf(g: Guarded): string[] {
  g.refusals.flush();
  const reasons = g.refused.entries.flatMap((entry) =>
    Array<string>(Number(entry.fields['count'])).fill(String(entry.fields['reason'])),
  );
  g.refused.entries.length = 0;
  return reasons;
}

/** A served route's request: its method and a path that names the application `chat` where it names one. */
function pathOf(route: string): { readonly method: string; readonly path: string } {
  const [method, pattern] = route.split(' ') as [string, string];
  const path = pattern
    .replace('/<slug>/api/*', '/chat/api/chats/7c1d')
    .replace('<id>', '0123456789abcdef0123456789abcdef');
  return { method, path };
}

const V1_SERVED: readonly string[] = [
  ...Object.keys(V1_ROUTES),
  ...PREFIX_ROUTES.filter((route) => route.split(' ')[1]?.startsWith('/v1/') === true),
];
const AGENT_SERVED: readonly string[] = [
  ...Object.keys(AGENT_ROUTES),
  ...PREFIX_ROUTES.filter((route) => route.split(' ')[1]?.startsWith('/agent/') === true),
];
/** Paths beside the proof's, none of which is it. */
const PROOF_NEIGHBOURS: readonly (readonly [string, string])[] = [
  ['GET', Routes.appsProof],
  ['PUT', Routes.appsProof],
  ['PATCH', Routes.appsProof],
  ['DELETE', Routes.appsProof],
  ['POST', `${Routes.appsProof}/`],
  ['POST', `${Routes.appsProof}s`],
  ['POST', `${Routes.appsProof}/x`],
  ['POST', '/v1/apps/proo'],
  ['POST', '/v1/apps/PROOF'],
  ['POST', '/v1/apps/direct'],
];

/** The query each route of the table is sent with, naming the application `chat` or its channel. */
const QUERY: Readonly<Record<string, string>> = {
  [`GET ${Routes.appsRun}`]: '?app=chat',
  [`GET ${Routes.channel}`]: '?name=app-chat',
};

/**
 * What a page key of the stage's origin is answered on `route`: a route of its table is admitted (no refusal, and not
 * 401); the trade's route takes a code, not a key, so the key is a wrong credential there; any other is `forbidden`.
 */
function pageKeyAnswer(route: string): { readonly refusals: readonly string[]; readonly status?: number } {
  if (Object.hasOwn(SESSION_KEY_ROUTES, route)) return { refusals: [] };
  if (route === `POST ${Routes.appsKey}`) return { refusals: ['credential_invalid'], status: UNAUTHENTICATED };
  return { refusals: ['forbidden'], status: FORBIDDEN_STATUS };
}

async function withGuard(test: (g: Guarded) => Promise<void>): Promise<void> {
  const g = await guarded();
  try {
    await test(g);
  } finally {
    await g.h.close();
  }
}

/** A proof ask's body. */
const askOf = (proof: string, challenge = CHALLENGE): string => JSON.stringify({ proof, challenge });

describe('the direct guard (chat part 2, T10)', () => {
  it('gives the stage origin the three headers on a 200, a 401 and an SSE answer; another origin, null, two Origins and a wrong Host get none', async () => {
    await withGuard(async (g) => {
      const ok = await send(g, 'GET', Routes.health, { origin: STAGE, authorization: `Bearer ${g.page}` });
      expect([ok.status, corsOf(ok)]).toEqual([OK, STAGE_CORS]);
      const unauthenticated = await send(g, 'GET', Routes.health, { origin: STAGE });
      expect([unauthenticated.status, corsOf(unauthenticated)]).toEqual([UNAUTHENTICATED, STAGE_CORS]);
      const stream = await send(g, 'GET', `${Routes.channel}?name=app-chat`, {
        origin: STAGE,
        authorization: `Bearer ${g.page}`,
      });
      expect([stream.status, stream.headers['content-type'], corsOf(stream)]).toEqual([
        OK,
        'text/event-stream',
        STAGE_CORS,
      ]);
      refusalsOf(g);
      const others: readonly [string, Readonly<Record<string, Header>>][] = [
        ['another origin', { origin: ELSEWHERE }],
        ["another stage's origin", { origin: PROD }],
        ['the stage over plain HTTP', { origin: STAGE.replace('https:', 'http:') }],
        ['the stage with a port', { origin: `${STAGE}:443` }],
        ['the stage with a slash', { origin: `${STAGE}/` }],
        ['the stage in capitals', { origin: STAGE.toUpperCase() }],
        ['null', { origin: 'null' }],
        ['two Origins, both the stage', { origin: [STAGE, STAGE] }],
        ['two Origins, the stage first', { origin: [STAGE, ELSEWHERE] }],
        ['the stage with a wrong Host', { origin: STAGE, host: 'evil.example' }],
        ['the stage with the Host of a rebinding', { origin: STAGE, host: `rebound.example:${String(g.port)}` }],
        ['the stage with no Host', { origin: STAGE, host: null }],
      ];
      const seen = await Promise.all(
        others.map(async ([what, headers]) => {
          const answer = await send(g, 'GET', Routes.health, { ...headers, authorization: `Bearer ${g.page}` });
          return [what, answer.status, corsOf(answer)];
        }),
      );
      expect(seen).toEqual(others.map(([what]) => [what, FORBIDDEN_STATUS, {}]));
      expect(refusalsOf(g).sort(byCodeUnit)).toEqual([
        ...Array<string>(3).fill('host_forbidden'),
        ...Array<string>(9).fill('origin_forbidden'),
      ]);
      // The daemon's own page and a request with no Origin get none of them either, whatever their answer.
      const own = await send(g, 'GET', Routes.health, {
        origin: `http://127.0.0.1:${String(g.port)}`,
        authorization: `Bearer ${g.localKey}`,
      });
      const none = await send(g, 'GET', Routes.health, { authorization: `Bearer ${g.relay}` });
      expect([own.status, corsOf(own), none.status, corsOf(none)]).toEqual([OK, {}, OK, {}]);
    });
  });

  it('runs the Host check before the preflight: a preflight with a wrong Host is host_forbidden with no header of the preflight', async () => {
    await withGuard(async (g) => {
      const preflight = {
        origin: STAGE,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      };
      const answers = await Promise.all(
        ['evil.example', `localhost.evil.example:${String(g.port)}`, `127.0.0.1:${String(g.port + 1)}`].map((host) =>
          send(g, 'OPTIONS', Routes.health, { ...preflight, host }),
        ),
      );
      expect(answers.map((answer) => [answer.status, corsOf(answer)])).toEqual(
        Array.from({ length: 3 }, () => [FORBIDDEN_STATUS, {}]),
      );
      expect(refusalsOf(g)).toEqual(['host_forbidden', 'host_forbidden', 'host_forbidden']);
      const right = await send(g, 'OPTIONS', Routes.health, preflight);
      expect(right.status).toBe(NO_CONTENT);
    });
  });

  it('refuses two Host headers and an absolute-form target naming another host as host_forbidden, reading nothing; its own host in the target is admitted', async () => {
    await withGuard(async (g) => {
      const own = `127.0.0.1:${String(g.port)}`;
      const wrong: readonly [string, string, Readonly<Record<string, Header>>][] = [
        ['two Hosts, both its own', Routes.health, { host: [own, own] }],
        ['two Hosts, its own first', Routes.health, { host: [own, 'evil.example'] }],
        ['two Hosts, its own second', Routes.health, { host: ['evil.example', own] }],
        ['a target naming another host', `http://evil.example${Routes.health}`, {}],
        ['a target naming another port', `http://127.0.0.1:${String(g.port + 1)}${Routes.health}`, {}],
        ['a target naming the stage', `${STAGE}${Routes.health}`, {}],
      ];
      for (const credential of [MAIN, g.page])
        for (const origin of [undefined, STAGE]) {
          const seen = await Promise.all(
            wrong.map(async ([what, target, headers]) => {
              const answer = await send(g, 'GET', target, {
                ...headers,
                origin,
                authorization: `Bearer ${credential}`,
              });
              return [what, answer.status, corsOf(answer)];
            }),
          );
          expect({ origin, seen }).toEqual({ origin, seen: wrong.map(([what]) => [what, FORBIDDEN_STATUS, {}]) });
        }
      const preflight = await send(g, 'OPTIONS', `http://evil.example${Routes.health}`, {
        origin: STAGE,
        'access-control-request-method': 'GET',
      });
      expect([preflight.status, corsOf(preflight)]).toEqual([FORBIDDEN_STATUS, {}]);
      expect(refusalsOf(g)).toEqual(Array<string>(wrong.length * 4 + 1).fill('host_forbidden'));
      expect(g.reads).toEqual({ find: 0, trade: 0, sessionTrade: 0, answer: 0, agentToken: 0 });
      // The target may name the host it is for (RFC 9112 3.2.2) when that is this server, as its Host does.
      const absolute = await send(g, 'GET', `http://${own}${Routes.health}`, {
        origin: STAGE,
        authorization: `Bearer ${g.page}`,
      });
      expect([absolute.status, corsOf(absolute)]).toEqual([OK, STAGE_CORS]);
    });
  });

  it("answers a preflight with headers alone, reading no credential, for the table's routes, the proof and the trade only; any other is 403 with none of them", async () => {
    await withGuard(async (g) => {
      const preflightable = [...Object.keys(SESSION_KEY_ROUTES), `POST ${Routes.appsProof}`, `POST ${Routes.appsKey}`];
      for (const route of preflightable) {
        const { method, path } = pathOf(route);
        const answer = await send(g, 'OPTIONS', path, {
          origin: STAGE,
          'access-control-request-method': method,
          'access-control-request-headers': 'authorization, content-type, last-event-id',
          // A credential the browser never sends on a preflight: it is not read either.
          authorization: `Bearer ${g.page}`,
        });
        expect({ route, status: answer.status, text: answer.text, cors: corsOf(answer) }).toEqual({
          route,
          status: NO_CONTENT,
          text: '',
          cors: {
            'access-control-allow-origin': STAGE,
            vary: 'Origin',
            'access-control-allow-methods': 'GET, POST, PATCH, DELETE',
            'access-control-allow-headers': 'authorization, content-type, last-event-id',
            'access-control-max-age': '600',
          },
        });
      }
      expect(g.reads).toEqual({ find: 0, trade: 0, sessionTrade: 0, answer: 0, agentToken: 0 });
      const refusedRoutes = [
        ...V1_SERVED.filter((route) => !preflightable.includes(route)),
        'GET /v1/x',
        `GET ${Routes.appsProof}`,
        `GET ${Routes.appsKey}`,
        'PUT /v1/apps/chat/api/chats/7c1d',
        ...AGENT_SERVED,
        'GET /',
        'GET /apps/chat/index.html',
      ];
      for (const route of refusedRoutes) {
        const { method, path } = pathOf(route);
        const answer = await send(g, 'OPTIONS', path, {
          origin: STAGE,
          'access-control-request-method': method,
          authorization: `Bearer ${g.page}`,
        });
        expect({ route, status: answer.status, cors: corsOf(answer) }).toEqual({
          route,
          status: FORBIDDEN_STATUS,
          cors: {},
        });
      }
      // An OPTIONS with no method asked is no preflight of a route: refused the same.
      const bare = await send(g, 'OPTIONS', Routes.health, { origin: STAGE });
      expect([bare.status, corsOf(bare)]).toEqual([FORBIDDEN_STATUS, {}]);
      expect(g.reads).toEqual({ find: 0, trade: 0, sessionTrade: 0, answer: 0, agentToken: 0 });
    });
  });

  it('gives a preflight that asks for the private network no such header (one place decides it, after the browsers are measured)', async () => {
    await withGuard(async (g) => {
      const answer = await send(g, 'OPTIONS', Routes.appsProof, {
        origin: STAGE,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
        'access-control-request-private-network': 'true',
      });
      expect(answer.status).toBe(NO_CONTENT);
      expect(answer.headers['access-control-allow-private-network']).toBeUndefined();
    });
  });

  it("refuses a page key without Origin, the relay's key with the stage's Origin, and the main, relay and local keys with the stage's Origin", async () => {
    await withGuard(async (g) => {
      const cases: readonly [string, string, string | undefined][] = [
        ['a page key with no Origin', g.page, undefined],
        ["a page key with the daemon's own Origin", g.page, `http://127.0.0.1:${String(g.port)}`],
        ["the relay's key with the stage's Origin", g.relay, STAGE],
        ["the main key with the stage's Origin", MAIN, STAGE],
        ["the relay's credential with the stage's Origin", RELAY, STAGE],
        ["a local key with the stage's Origin", g.localKey, STAGE],
        ["a wrong key with the stage's Origin", WRONG, STAGE],
      ];
      const seen = await Promise.all(
        cases.map(async ([what, bearer, origin]) => {
          const answer = await send(g, 'GET', Routes.health, {
            authorization: `Bearer ${bearer}`,
            ...(origin === undefined ? {} : { origin }),
          });
          return [what, answer.status];
        }),
      );
      expect(seen).toEqual(cases.map(([what]) => [what, UNAUTHENTICATED]));
      expect(refusalsOf(g)).toEqual(Array<string>(cases.length).fill('credential_invalid'));
      // Each is admitted from where it belongs: no refusal of the guard's (the main key's health asks the supervisor,
      // which this server's stand-in has not, so its answer is not this test's).
      const admitted = await Promise.all(
        [
          { authorization: `Bearer ${g.page}`, origin: STAGE },
          { authorization: `Bearer ${g.relay}` },
          { authorization: `Bearer ${MAIN}` },
          { authorization: `Bearer ${RELAY}` },
          { authorization: `Bearer ${g.localKey}`, origin: `http://127.0.0.1:${String(g.port)}` },
        ].map(async (headers) => (await send(g, 'GET', Routes.health, headers)).status),
      );
      expect(admitted.map((status) => status === UNAUTHENTICATED || status === FORBIDDEN_STATUS)).toEqual(
        Array<boolean>(5).fill(false),
      );
      expect(refusalsOf(g)).toEqual([]);
    });
  });

  it('reads no credential, token or proof for a foreign origin, on any route (the pre-check)', async () => {
    await withGuard(async (g) => {
      const routes = [...V1_SERVED, ...AGENT_SERVED, `POST ${Routes.appsProof}`, 'GET /', 'GET /v1/x'];
      for (const origin of [ELSEWHERE, PROD, 'null', 'http://localhost', `http://127.0.0.1:${String(g.port + 1)}`])
        for (const route of routes) {
          const { method, path } = pathOf(route);
          const body = method === 'GET' || method === 'HEAD' ? undefined : askOf('ab'.repeat(16));
          const answer = await send(
            g,
            method,
            path,
            { origin, authorization: `Bearer ${g.page}`, 'content-type': 'application/json' },
            body,
          );
          expect({ origin, route, status: answer.status, cors: corsOf(answer) }).toEqual({
            origin,
            route,
            status: FORBIDDEN_STATUS,
            cors: {},
          });
        }
      expect(g.reads).toEqual({ find: 0, trade: 0, sessionTrade: 0, answer: 0, agentToken: 0 });
    });
  });

  it('refuses a simple POST from another origin, and posts nothing', async () => {
    await withGuard(async (g) => {
      for (const origin of [ELSEWHERE, 'null']) {
        const answer = await send(
          g,
          'POST',
          Routes.conversations,
          { origin, 'content-type': 'text/plain', authorization: `Bearer ${g.page}` },
          JSON.stringify({ channel: 'app-chat', message: 'hello' }),
        );
        expect([answer.status, corsOf(answer)]).toEqual([FORBIDDEN_STATUS, {}]);
      }
      expect(refusalsOf(g)).toEqual(['origin_forbidden', 'origin_forbidden']);
      expect(g.h.channels.get('app-chat').lastMessageAt()).toBeNull();
      expect(g.reads.find).toBe(0);
    });
  });

  it("answers a request with the stage's Origin and no key 401 on every /v1 route, the proof's neighbours included, and 403 elsewhere", async () => {
    await withGuard(async (g) => {
      for (const route of V1_SERVED) {
        const { method, path } = pathOf(route);
        const body = method === 'GET' || method === 'HEAD' ? undefined : '{}';
        const answer = await send(g, method, path, { origin: STAGE, 'content-type': 'application/json' }, body);
        expect({ route, status: answer.status, cors: corsOf(answer) }).toEqual({
          route,
          status: UNAUTHENTICATED,
          cors: STAGE_CORS,
        });
      }
      for (const [method, path] of PROOF_NEIGHBOURS) {
        const answer = await send(g, method, path, { origin: STAGE }, askOf('ab'.repeat(16)));
        expect({ method, path, status: answer.status }).toEqual({ method, path, status: UNAUTHENTICATED });
      }
      // The containers' family and the page's own files are not the website's to read.
      for (const route of [...AGENT_SERVED, 'GET /', 'GET /apps/chat/index.html']) {
        const { method, path } = pathOf(route);
        const answer = await send(g, method, path, { origin: STAGE });
        expect({ route, status: answer.status, cors: corsOf(answer) }).toEqual({
          route,
          status: FORBIDDEN_STATUS,
          cors: {},
        });
      }
      expect(g.reads.answer).toBe(0);
    });
  });

  it("admits a page key of the stage's origin to each route of the table, with the three headers, and to nothing else", async () => {
    await withGuard(async (g) => {
      for (const route of V1_SERVED) {
        const { method, path } = pathOf(route);
        const query = QUERY[route] ?? '';
        const body = method === 'GET' || method === 'HEAD' ? undefined : '{}';
        refusalsOf(g);
        const answer = await send(
          g,
          method,
          `${path}${query}`,
          { origin: STAGE, authorization: `Bearer ${g.page}`, 'content-type': 'application/json' },
          body,
        );
        const want = pageKeyAnswer(route);
        expect({ route, refusals: refusalsOf(g), cors: corsOf(answer) }).toEqual({
          route,
          refusals: want.refusals,
          cors: STAGE_CORS,
        });
        if (want.status === undefined) expect(answer.status, route).not.toBe(UNAUTHENTICATED);
        else expect(answer.status, route).toBe(want.status);
      }
    });
  });

  it("trades a code at the stage's origin for a page key, and a failed or replayed trade spends the code", async () => {
    await withGuard(async (g) => {
      const trade = (code: string): Promise<Answer> =>
        send(g, 'POST', Routes.appsKey, { authorization: `Bearer ${code}`, origin: STAGE });
      const good = g.code();
      const traded = await trade(good);
      const key = JSON.parse(traded.text) as AppKeyResponse;
      expect([traded.status, corsOf(traded), key.app, key.user]).toEqual([OK, STAGE_CORS, 'chat', LOGIN_USER]);
      expect(traded.headers['cache-control']).toBe('no-store');
      const health = await send(g, 'GET', Routes.health, { origin: STAGE, authorization: `Bearer ${key.key}` });
      expect(health.status).toBe(OK);
      // Replayed: spent.
      expect((await trade(good)).status).toBe(UNAUTHENTICATED);
      // Past its minute: refused, and spent, so a clock set back cannot revive it.
      const late = g.code();
      g.clock.now += 60_000;
      expect((await trade(late)).status).toBe(UNAUTHENTICATED);
      g.clock.now -= 60_000;
      expect((await trade(late)).status).toBe(UNAUTHENTICATED);
      // A code made for another origin, presented at the stage's: refused and spent.
      const foreign = g.code('chat', ELSEWHERE);
      expect((await trade(foreign)).status).toBe(UNAUTHENTICATED);
      expect(g.sessions.trade(foreign, ELSEWHERE).ok).toBe(false);
      // A session's code never goes to the local store's trade, nor a local code to the session's.
      const localCode = g.local.openingCode('chat', 'olga');
      expect((await trade(localCode)).status).toBe(UNAUTHENTICATED);
      expect(g.local.trade(localCode)).toBeDefined();
      expect(refusalsOf(g)).toEqual(Array<string>(5).fill('credential_invalid'));
    });
  });

  it("spends a website session's code shown in a wrong way once the Origin check has passed, and makes no key of it (R205)", async () => {
    await withGuard(async (g) => {
      const before = g.sessions.counts().keys;
      const ways: readonly [string, string, string, Readonly<Record<string, Header>>][] = [
        ['the trade with no Origin', 'POST', Routes.appsKey, {}],
        [
          "the trade from the daemon's own page",
          'POST',
          Routes.appsKey,
          { origin: `http://127.0.0.1:${String(g.port)}` },
        ],
        [
          "the trade from the daemon's own name",
          'POST',
          Routes.appsKey,
          { origin: `http://localhost:${String(g.port)}` },
        ],
        ['a route of the table from the stage', 'GET', Routes.health, { origin: STAGE }],
        ['a route of none from the stage', 'GET', Routes.apps, { origin: STAGE }],
      ];
      for (const [what, method, path, headers] of ways) {
        const code = g.code();
        const shown = await send(g, method, path, { ...headers, authorization: `Bearer ${code}` });
        const then = await send(g, 'POST', Routes.appsKey, { origin: STAGE, authorization: `Bearer ${code}` });
        expect({ what, shown: shown.status, then: then.status }).toEqual({
          what,
          shown: UNAUTHENTICATED,
          then: UNAUTHENTICATED,
        });
      }
      // No key was made: none added, and the session's page key, which a new one for the same application would
      // replace, still works.
      expect(g.sessions.counts()).toEqual({ keys: before, codes: 0 });
      expect(refusalsOf(g)).toEqual(Array<string>(ways.length * 2).fill('credential_invalid'));
      const page = await send(g, 'GET', Routes.health, { origin: STAGE, authorization: `Bearer ${g.page}` });
      expect(page.status).toBe(OK);
      // Shown once in the right way, a code still trades.
      const right = await send(g, 'POST', Routes.appsKey, { origin: STAGE, authorization: `Bearer ${g.code()}` });
      expect(right.status).toBe(OK);
    });
  });

  it('reads no code shown from a foreign origin, so it is not spent and trades afterwards from the stage (R94, R205)', async () => {
    await withGuard(async (g) => {
      const code = g.code();
      const foreign: readonly Readonly<Record<string, Header>>[] = [
        { origin: ELSEWHERE },
        { origin: PROD },
        { origin: 'null' },
        { origin: `http://127.0.0.1:${String(g.port + 1)}` },
        { origin: [STAGE, STAGE] },
        { origin: STAGE, host: 'evil.example' },
        { origin: STAGE, host: [`127.0.0.1:${String(g.port)}`, `127.0.0.1:${String(g.port)}`] },
      ];
      for (const headers of foreign)
        for (const [method, path] of [
          ['POST', Routes.appsKey],
          ['GET', Routes.health],
        ] as const) {
          const answer = await send(g, method, path, { ...headers, authorization: `Bearer ${code}` });
          expect({ headers, path, status: answer.status }).toEqual({ headers, path, status: FORBIDDEN_STATUS });
        }
      expect(g.reads).toEqual({ find: 0, trade: 0, sessionTrade: 0, answer: 0, agentToken: 0 });
      const traded = await send(g, 'POST', Routes.appsKey, { origin: STAGE, authorization: `Bearer ${code}` });
      expect(traded.status).toBe(OK);
    });
  });

  it('answers a trade refused for want of room 503 busy, and its code is spent: the page asks for a new hand-over', async () => {
    await withGuard(async (g) => {
      // The session holds its eight keys, a relay key and a page key of each of four applications, `chat` and three
      // more, each with a stream open under one: a fifth application can end none of them.
      const chat = g.sessions.find(g.page);
      if (chat === undefined) throw new Error('no page key');
      g.sessions.onEnd(chat.id, () => undefined);
      const held = ['one', 'two', 'three'].map((slug) => {
        const issued = g.sessions.issue({ sid: SID, cal: CAL, role: 'owner', origin: null }, slug);
        if (!issued.ok) throw new Error('no relay key');
        g.sessions.onEnd(issued.key.id, () => undefined);
        const paged = g.sessions.trade(g.code(slug), STAGE);
        if (!paged.ok) throw new Error('no page key');
        return paged;
      });
      expect(held).toHaveLength(3);
      const code = g.code('five');
      const busy = await send(g, 'POST', Routes.appsKey, { authorization: `Bearer ${code}`, origin: STAGE });
      expect([busy.status, JSON.parse(busy.text), corsOf(busy)]).toEqual([
        SERVICE_UNAVAILABLE,
        { error: 'no room for another key now; ask for a new hand-over', reason: 'busy' },
        STAGE_CORS,
      ]);
      expect(busy.text).not.toContain('session_keys_busy');
      const again = await send(g, 'POST', Routes.appsKey, { authorization: `Bearer ${code}`, origin: STAGE });
      expect(again.status).toBe(UNAUTHENTICATED);
    });
  });

  it("answers the proof with the configured origin and the bound port, never the request's, for the stage's Origin or none", async () => {
    await withGuard(async (g) => {
      const issued = g.proofs.issue(SID, 'chat');
      if (!issued.ok) throw new Error('no proof');
      const expected = answerOf(issued.secret, issued.proof, CHALLENGE, STAGE, g.port);
      const asks = [
        { origin: STAGE },
        {},
        { origin: STAGE, host: `localhost:${String(g.port)}` },
        { host: `localhost:${String(g.port)}` },
      ];
      for (const headers of asks) {
        const answer = await send(
          g,
          'POST',
          Routes.appsProof,
          { ...headers, 'content-type': 'application/json' },
          askOf(issued.proof),
        );
        expect([answer.status, JSON.parse(answer.text), answer.headers['cache-control']]).toEqual([
          OK,
          { answer: expected },
          'no-store',
        ]);
        expect(corsOf(answer)).toEqual('origin' in headers ? STAGE_CORS : {});
      }
      // Nothing of another origin, port or host would ever be proved: those asks are refused, and no answer made.
      const before = g.reads.answer;
      const refused = [
        { origin: ELSEWHERE },
        { origin: `http://127.0.0.1:${String(g.port)}` },
        { origin: `http://localhost:${String(g.port)}` },
        { host: `127.0.0.1:${String(g.port + 1)}` },
        { host: 'test.simplyautonomous.ai' },
      ];
      for (const headers of refused) {
        const answer = await send(g, 'POST', Routes.appsProof, headers, askOf(issued.proof));
        expect([answer.status, answer.text.includes('answer"')]).toEqual([FORBIDDEN_STATUS, false]);
      }
      expect(g.reads.answer).toBe(before);
      // An unknown proof is answered in the same shape; a malformed ask is 400.
      const unknown = await send(g, 'POST', Routes.appsProof, { origin: STAGE }, askOf('ab'.repeat(16)));
      expect([unknown.status, Object.keys(JSON.parse(unknown.text) as object)]).toEqual([OK, ['answer']]);
      const malformed = [
        askOf(issued.proof, 'XYZ'),
        JSON.stringify({ proof: issued.proof }),
        JSON.stringify({ proof: issued.proof, challenge: CHALLENGE, origin: ELSEWHERE }),
        JSON.stringify({ proof: 7, challenge: CHALLENGE }),
        'not json',
      ];
      for (const body of malformed) {
        const answer = await send(g, 'POST', Routes.appsProof, { origin: STAGE }, body);
        expect([body, answer.status, corsOf(answer)]).toEqual([body, BAD_REQUEST, STAGE_CORS]);
      }
    });
  });

  it('answers 429 with retry-after past 60 proofs a minute', async () => {
    await withGuard(async (g) => {
      const issued = g.proofs.issue(SID, 'chat');
      if (!issued.ok) throw new Error('no proof');
      const statuses: number[] = [];
      for (let ask = 0; ask < ASKS_PER_MINUTE; ask++)
        statuses.push((await send(g, 'POST', Routes.appsProof, { origin: STAGE }, askOf(issued.proof))).status);
      expect(statuses).toEqual(Array<number>(ASKS_PER_MINUTE).fill(OK));
      const limited = await send(g, 'POST', Routes.appsProof, { origin: STAGE }, askOf(issued.proof));
      expect([limited.status, limited.headers['retry-after'], corsOf(limited)]).toEqual([
        TOO_MANY,
        String(SECONDS_PER_MINUTE),
        STAGE_CORS,
      ]);
      expect(JSON.parse(limited.text)).toEqual({ error: 'too many proofs asked; try again later', reason: 'busy' });
      g.clock.now += 60_000;
      expect((await send(g, 'POST', Routes.appsProof, {}, askOf(issued.proof))).status).toBe(OK);
    });
  });

  it("counts no ask that fails the Host or Origin check: 100 asks from https://example.org are origin_forbidden and leave the page's next ask answered (N15)", async () => {
    await withGuard(async (g) => {
      const issued = g.proofs.issue(SID, 'chat');
      if (!issued.ok) throw new Error('no proof');
      for (let ask = 0; ask < FOREIGN_ASKS; ask++) {
        const foreign = await send(g, 'POST', Routes.appsProof, { origin: ELSEWHERE }, askOf(issued.proof));
        expect(foreign.status).toBe(FORBIDDEN_STATUS);
        const rebound = await send(g, 'POST', Routes.appsProof, { host: 'evil.example' }, askOf(issued.proof));
        expect(rebound.status).toBe(FORBIDDEN_STATUS);
        const unknown = await send(g, 'POST', Routes.appsProof, { origin: 'null' }, askOf('cd'.repeat(16)));
        expect(unknown.status).toBe(FORBIDDEN_STATUS);
      }
      expect(new Set(refusalsOf(g))).toEqual(new Set(['origin_forbidden', 'host_forbidden']));
      expect(g.reads.answer).toBe(0);
      const page = await send(g, 'POST', Routes.appsProof, { origin: STAGE }, askOf(issued.proof));
      expect([page.status, JSON.parse(page.text)]).toEqual([
        OK,
        { answer: answerOf(issued.secret, issued.proof, CHALLENGE, STAGE, g.port) },
      ]);
      // And an unknown proof's limit, shared by every ask that names none held, is untouched too.
      const shared = await send(g, 'POST', Routes.appsProof, { origin: STAGE }, askOf('cd'.repeat(16)));
      expect(shared.status).toBe(OK);
    });
  });

  it('gives no cross-origin answer at all while no website origin is configured (a cloud outside WEB_ORIGINS, or no binding)', async () => {
    await withGuard(async (g) => {
      g.origin.now = undefined;
      const issued = g.proofs.issue(SID, 'chat');
      if (!issued.ok) throw new Error('no proof');
      const preflight = await send(g, 'OPTIONS', Routes.health, {
        origin: STAGE,
        'access-control-request-method': 'GET',
      });
      const health = await send(g, 'GET', Routes.health, { origin: STAGE, authorization: `Bearer ${g.page}` });
      const proof = await send(g, 'POST', Routes.appsProof, { origin: STAGE }, askOf(issued.proof));
      const trade = await send(g, 'POST', Routes.appsKey, { origin: STAGE, authorization: `Bearer ${g.code()}` });
      expect([preflight, health, proof, trade].map((answer) => [answer.status, corsOf(answer)])).toEqual(
        Array.from({ length: 4 }, () => [FORBIDDEN_STATUS, {}]),
      );
      expect(refusalsOf(g)).toEqual(Array<string>(4).fill('origin_forbidden'));
      // With no Origin the proof is no route: no key is 401, the main key finds none.
      const bare = await send(g, 'POST', Routes.appsProof, { 'content-type': 'application/json' }, askOf(issued.proof));
      const main = await send(g, 'POST', Routes.appsProof, { authorization: `Bearer ${MAIN}` }, askOf(issued.proof));
      expect([bare.status, main.status]).toEqual([UNAUTHENTICATED, NOT_FOUND]);
      expect(g.reads).toEqual({ find: 0, trade: 0, sessionTrade: 0, answer: 0, agentToken: 0 });
    });
  });

  it("answers the proof and the trade while the website's access is watch and off, and the trade's key then reads only", async () => {
    await withGuard(async (g) => {
      const issued = g.proofs.issue(SID, 'chat');
      if (!issued.ok) throw new Error('no proof');
      for (const access of ['watch', 'off'] as const) {
        g.access.now = access;
        const proof = await send(g, 'POST', Routes.appsProof, { origin: STAGE }, askOf(issued.proof));
        expect([access, proof.status]).toEqual([access, OK]);
        const traded = await send(g, 'POST', Routes.appsKey, {
          origin: STAGE,
          authorization: `Bearer ${g.code()}`,
        });
        expect([access, traded.status]).toEqual([access, OK]);
        const key = (JSON.parse(traded.text) as AppKeyResponse).key;
        const read = await send(g, 'GET', Routes.health, { origin: STAGE, authorization: `Bearer ${key}` });
        const write = await send(
          g,
          'POST',
          Routes.portalErrors,
          { origin: STAGE, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          JSON.stringify({ reason: 'timeout', detail: 'x' }),
        );
        const want = access === 'watch' ? [OK, 'input_off'] : [SERVICE_UNAVAILABLE, 'switch_off'];
        expect([
          read.status,
          (JSON.parse(write.text) as { readonly code: string }).code,
          read.headers['access-control-allow-origin'],
        ]).toEqual([want[0], want[1], STAGE]);
      }
    });
  });
});
