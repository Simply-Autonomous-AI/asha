// The control routes on the real server (tests/helpers/server-harness.ts), their contract as
// docs/architecture/index.md ("The two APIs") and src/shared/protocol.ts state it: the guard every request passes
// first — its Host, its Origin, then the control credential or an agent token — and where route() sends a request
// that passes it (the portal's page, an approval's id, a 404 naming the method and path nothing matched);
// `POST /v1/stop`'s 202 and its one stop (portal R14); `GET /v1/channel`'s watch; `POST /v1/agents`, a recipe's launch
// and a team's (collaborating-agents R5), their refusals, a failure as one `error` event logged `launch.failed`, and
// the conversations a resuming launch re-sends, followed on its stream (agent-persistence R9 (i)); and the control
// stream's 1 MiB unwritten bound (model-streaming R6). The supervisor is a stand-in holding only the methods a test
// names, each a vi.fn whose whole call list the test compares: any other supervisor call fails the route, which the
// test's exact answer or stream would show.

import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AgentStartFailed,
  TeamLaunchFailed,
  type AgentSupervisor,
  type OnlineAgent,
} from '../../src/daemon/agents/index.js';
import { UnknownRecipe } from '../../src/daemon/definitions/index.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes, type ChannelMessage } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { diskFull, failingErrorRecord, readThenFail } from '../helpers/stream-cut.js';

// Nothing these routes do draws a random id. randomBytes is strict here, as in server-files.test.ts: any draw fails.
vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return {
    ...actual,
    randomBytes: vi.fn(() => {
      throw new Error('randomBytes was called by a test that did not arrange it');
    }),
  };
});

let h: ServerHarness | undefined;
beforeEach(() => {
  vi.mocked(randomBytes).mockReset();
});
afterEach(async () => {
  await h?.close();
  h = undefined;
  vi.useRealTimers();
});

const JSON_TYPE = 'application/json';
const TOKEN = 'a'.repeat(64);
const SAVED_AT = '2026-10-21T09:30:00.000Z';
const NOW = '2026-10-22T12:00:00.000Z';
/** A control stream's headers (model-streaming R5), its connection kept alive. */
const STREAM_HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-store',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
};
/** The headers of a JSON answer to fetch, which keeps its connection alive: chunked, its head written before its body. */
const JSON_HEADERS = {
  'content-type': 'application/json',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
};

/** The port the harness listens on. */
const port = (): number => Number(new URL(present(h, 'h').base).port);

/** A response's headers, but its `date`, which is the wall clock's. */
function headersOf(headers: Headers | IncomingMessage['headers']): Record<string, unknown> {
  const all: Record<string, unknown> =
    headers instanceof Headers ? Object.fromEntries(headers.entries()) : { ...headers };
  expect(typeof all['date']).toBe('string');
  delete all['date'];
  return all;
}

/** A JSON answer whole: its status, its headers (but `date`) and its body. */
async function answered(response: Response): Promise<{ status: number; headers: unknown; body: unknown }> {
  return { status: response.status, headers: headersOf(response.headers), body: await response.json() };
}

/** Every SSE event of a stream response, parsed as the CLI parses them, to the stream's end. */
async function events(response: Response): Promise<unknown[]> {
  return new SseDecoder().push(await response.text());
}

/**
 * A stream response read a part at a time, as the CLI reads it: `until` gives every event up to and including the
 * first of a type, `rest` every event left to the stream's end, and `hangUp` cancels the read, closing the connection.
 * A stream is ordered, so what each gives is the same however its bytes were cut into reads.
 */
function reading(response: Response) {
  // Typed on the body's bytes, as server-files.test.ts's readUntil does, so the reads below are not unsafe.
  const reader = (present(response.body, 'response.body') as ReadableStream<Uint8Array>).getReader();
  const text = new TextDecoder();
  const sse = new SseDecoder();
  const queued: unknown[] = [];
  const more = async (): Promise<boolean> => {
    const chunk = await reader.read();
    if (chunk.done) return false;
    queued.push(...sse.push(text.decode(chunk.value, { stream: true })));
    return true;
  };
  return {
    async until(type: string): Promise<unknown[]> {
      for (;;) {
        const at = queued.findIndex((e) => (e as { type: string }).type === type);
        if (at >= 0) return queued.splice(0, at + 1);
        if (!(await more())) throw new Error(`the stream ended before ${type}`);
      }
    },
    async rest(): Promise<unknown[]> {
      while (await more());
      return queued.splice(0);
    },
    hangUp: () => reader.cancel(),
  };
}

/**
 * A request of the test's own over node:http, with exactly the headers given — fetch sets `Host` itself and would
 * not send one missing or foreign. Answers its status, its headers (but `date`) and its body as text.
 */
async function raw(
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number | undefined; headers: unknown; body: string }> {
  const request = httpRequest({ host: '127.0.0.1', port: port(), method, path, headers, setHost: false, agent: false });
  request.end();
  const [response] = (await once(request, 'response')) as [IncomingMessage];
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return {
    status: response.statusCode,
    headers: headersOf(response.headers),
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

/**
 * The headers a JSON answer carries on a raw request: chunked, since its head is written before its body
 * (sendJson's writeHead), and closing its connection, since the request asked to (agent: false).
 */
const rawJson = (extra: Record<string, string> = {}) => ({
  'content-type': JSON_TYPE,
  ...extra,
  connection: 'close',
  'transfer-encoding': 'chunked',
});

/** The one `http.refused` record of a first refusal (RefusalLog: the first after a quiet second is logged at once). */
const refused = (reason: string, api: string, path: string, method = 'GET') => ({
  level: 'warn',
  event: 'http.refused',
  fields: { method, path, reason, api, count: 1 },
});

// ------------------------------------------------------------------ the guard

describe('the guard: Host, then Origin, then the credential or a token (docs/architecture/index.md, the guard)', () => {
  const HOST_REFUSED = JSON.stringify({ error: 'forbidden Host header' });

  it.each([
    ['no Host', (): string | undefined => undefined],
    ['a foreign name', (): string => `evil.test:${String(port())}`],
    ['the loopback address without the port', (): string => '127.0.0.1'],
    ['another port', (): string => '127.0.0.1:1'],
    ["the containers' name for the host, which only /agent/ allows", (): string => `host.test:${String(port())}`],
  ])('%s on /v1/: 403 forbidden Host header, logged host_forbidden, and no route runs', async (_label, host) => {
    h = await serverHarness({});
    const name = host();
    const answer = await raw('GET', Routes.health, {
      authorization: `Bearer ${h.credential}`,
      ...(name === undefined ? {} : { host: name }),
    });
    expect(answer).toEqual({ status: 403, headers: rawJson(), body: HOST_REFUSED });
    expect(h.logger.entries).toEqual([refused('host_forbidden', 'v1', '/v1/health')]);
  });

  it.each([Routes.agentModels, Routes.agentChatCompletions])(
    "a foreign Host on %s: 403 in OpenAI's error shape, its code the refusal's reason (openai-compatible-endpoint R14)",
    async (path) => {
      const isAgentToken = vi.fn((token: string) => token === TOKEN);
      h = await serverHarness({ isAgentToken });
      const answer = await raw('GET', path, { host: `evil.test:${String(port())}`, authorization: `Bearer ${TOKEN}` });
      expect(answer).toEqual({
        status: 403,
        headers: rawJson(),
        body: JSON.stringify({
          error: {
            message: 'forbidden Host header',
            type: 'permission_error',
            param: null,
            code: 'host_forbidden',
          },
        }),
      });
      expect(isAgentToken.mock.calls).toEqual([]);
      expect(h.logger.entries).toEqual([refused('host_forbidden', 'agent', path)]);
    },
  );

  it.each([
    ['127.0.0.1:<port>', (): string => `127.0.0.1:${String(port())}`],
    ['localhost:<port>', (): string => `localhost:${String(port())}`],
  ])('Host %s on /v1/ passes: the route answers (here, 404 for a path nothing serves)', async (_label, host) => {
    h = await serverHarness({});
    const body = JSON.stringify({ error: 'no route for GET /v1/nothing' });
    expect(await raw('GET', '/v1/nothing', { host: host(), authorization: `Bearer ${h.credential}` })).toEqual({
      status: 404,
      headers: rawJson(),
      body,
    });
    expect(h.logger.entries).toEqual([]);
  });

  it("Host host.test:<port>, the containers' name, passes on /agent/ with a live token: the agent route answers", async () => {
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    h = await serverHarness({ isAgentToken });
    const body = JSON.stringify({ error: 'no route for GET /agent/v1/nothing' });
    expect(
      await raw('GET', '/agent/v1/nothing', { host: `host.test:${String(port())}`, authorization: `Bearer ${TOKEN}` }),
    ).toEqual({ status: 404, headers: rawJson(), body });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['null', (): string => 'null'],
    ['a foreign page', (): string => 'http://evil.test'],
    ['https on the daemon', (): string => `https://127.0.0.1:${String(port())}`],
    ['another port', (): string => 'http://127.0.0.1:1'],
    ["the containers' name", (): string => `http://host.test:${String(port())}`],
  ])(
    'Origin %s: 403 forbidden Origin header, logged origin_forbidden, before the credential',
    async (_label, origin) => {
      h = await serverHarness({});
      const body = JSON.stringify({ error: 'forbidden Origin header' });
      // No credential: the Origin is refused first, so the answer is 403, not 401.
      expect(await raw('GET', Routes.health, { host: `127.0.0.1:${String(port())}`, origin: origin() })).toEqual({
        status: 403,
        headers: rawJson(),
        body,
      });
      expect(h.logger.entries).toEqual([refused('origin_forbidden', 'v1', '/v1/health')]);
    },
  );

  it.each([
    ['http://127.0.0.1:<port>', (): string => `http://127.0.0.1:${String(port())}`],
    ['http://localhost:<port>', (): string => `http://localhost:${String(port())}`],
  ])("Origin %s, the daemon's own, passes", async (_label, origin) => {
    h = await serverHarness({});
    const body = JSON.stringify({ error: 'no route for GET /v1/nothing' });
    expect(
      await raw('GET', '/v1/nothing', {
        host: `127.0.0.1:${String(port())}`,
        origin: origin(),
        authorization: `Bearer ${h.credential}`,
      }),
    ).toEqual({ status: 404, headers: rawJson(), body });
    expect(h.logger.entries).toEqual([]);
  });

  const MISSING = 'missing control credential; the CLI reads it from daemon.json';
  const INVALID = 'invalid control credential';
  it.each([
    ['no Authorization', {}, 'credential_missing', MISSING],
    ['the credential as Basic', { authorization: `Basic ${'c'.repeat(64)}` }, 'credential_missing', MISSING],
    ['another value of its length', { authorization: `Bearer ${'d'.repeat(64)}` }, 'credential_invalid', INVALID],
    ['a value of another length', { authorization: `Bearer ${'c'.repeat(63)}` }, 'credential_invalid', INVALID],
    [
      'an agent token, which is not the credential',
      { authorization: `Bearer ${TOKEN}` },
      'credential_invalid',
      INVALID,
    ],
  ])(
    '%s on /v1/: 401 with WWW-Authenticate: Bearer, logged, no token looked up',
    async (_label, authorization, reason, error) => {
      const isAgentToken = vi.fn(() => true);
      h = await serverHarness({ isAgentToken });
      const body = JSON.stringify({ error });
      expect(await raw('POST', Routes.agents, { host: `127.0.0.1:${String(port())}`, ...authorization })).toEqual({
        status: 401,
        headers: rawJson({ 'www-authenticate': 'Bearer' }),
        body,
      });
      expect(isAgentToken.mock.calls).toEqual([]);
      expect(h.logger.entries).toEqual([refused(reason, 'v1', '/v1/agents', 'POST')]);
    },
  );

  it('the credential in the query counts for nothing, and the log names the path alone', async () => {
    h = await serverHarness({});
    const body = JSON.stringify({ error: MISSING });
    expect(await raw('GET', `/v1/health?credential=${h.credential}`, { host: `127.0.0.1:${String(port())}` })).toEqual({
      status: 401,
      headers: rawJson({ 'www-authenticate': 'Bearer' }),
      body,
    });
    expect(h.logger.entries).toEqual([refused('credential_missing', 'v1', '/v1/health')]);
  });

  it('a refused path that holds the credential is logged with it redacted', async () => {
    h = await serverHarness({});
    const body = JSON.stringify({ error: INVALID });
    expect(
      await raw('GET', `/v1/x${h.credential}y`, {
        host: `127.0.0.1:${String(port())}`,
        authorization: `Bearer ${'d'.repeat(64)}`,
      }),
    ).toEqual({ status: 401, headers: rawJson({ 'www-authenticate': 'Bearer' }), body });
    expect(h.logger.entries).toEqual([refused('credential_invalid', 'v1', '/v1/x<credential>y')]);
  });

  it('the control credential on /agent/ is no token: 401 token_invalid, logged', async () => {
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    h = await serverHarness({ isAgentToken });
    const body = JSON.stringify({ error: 'missing or unknown agent token' });
    expect(
      await raw('GET', Routes.agentRoster, {
        host: `127.0.0.1:${String(port())}`,
        authorization: `Bearer ${h.credential}`,
      }),
    ).toEqual({ status: 401, headers: rawJson({ 'www-authenticate': 'Bearer' }), body });
    expect(isAgentToken.mock.calls).toEqual([[h.credential]]);
    expect(h.logger.entries).toEqual([refused('token_invalid', 'agent', '/agent/v1/channel/agents')]);
  });

  it("a portal path's refusal carries the portal's headers, logged with api other", async () => {
    h = await serverHarness({});
    const body = JSON.stringify({ error: 'forbidden Host header' });
    expect(await raw('GET', '/', { host: `evil.test:${String(port())}` })).toEqual({
      status: 403,
      headers: {
        ...rawJson(),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
          "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      },
      body,
    });
    expect(h.logger.entries).toEqual([refused('host_forbidden', 'other', '/')]);
  });
});

// ------------------------------------------------------------------ route(): where a request that passes goes

describe('route(): where a request that passed the guard goes', () => {
  const PORTAL = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };

  it("a path outside /v1/ and /agent/ is the portal's: GET / is its page, needing no credential", async () => {
    h = await serverHarness({});
    const page = 'stub index.html\n';
    expect(await raw('GET', '/', { host: `127.0.0.1:${String(port())}` })).toEqual({
      status: 200,
      headers: {
        ...PORTAL,
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(page.length),
        connection: 'close',
      },
      body: page,
    });
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['GET', '/portal/static/nothing.css'],
    ['POST', '/'],
  ])("%s %s, no portal file: 404 naming it, with the portal's headers", async (method, path) => {
    h = await serverHarness({});
    const body = JSON.stringify({ error: `no route for ${method} ${path}` });
    expect(await raw(method, path, { host: `127.0.0.1:${String(port())}` })).toEqual({
      status: 404,
      headers: { ...PORTAL, ...rawJson() },
      body,
    });
    expect(h.logger.entries).toEqual([]);
  });

  it.each(['GET', 'POST'])(
    '%s /v1/approvals/<id> is the approval route: an id of no request is 404 unknown, nothing read',
    async (method) => {
      const readApproval = vi.fn<AgentSupervisor['readApproval']>();
      h = await serverHarness({ readApproval });
      expect(await answered(await h.request(`${Routes.approvals}/zz`, { method }))).toEqual({
        status: 404,
        headers: JSON_HEADERS,
        body: { error: 'approval zz: unknown', reason: 'unknown' },
      });
      // Not 16 hex digits: no supervisor lookup is made.
      expect(readApproval.mock.calls).toEqual([]);
      expect(h.logger.entries).toEqual([]);
    },
  );

  it.each([
    ['DELETE', `${Routes.approvals}/zz`],
    ['GET', '/v1/nothing'],
    ['PUT', Routes.agents],
    ['GET', '/v1'],
  ])('%s %s: no route, 404 naming the method and the path', async (method, path) => {
    h = await serverHarness({});
    expect(await answered(await h.request(path, { method }))).toEqual({
      status: 404,
      headers: JSON_HEADERS,
      body: { error: `no route for ${method} ${path}` },
    });
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ POST /v1/stop (portal R14)

describe('POST /v1/stop (portal R14)', () => {
  it('answers 202 {pid}, then begins the stop once, after its answer has gone', async () => {
    const stopped = Promise.withResolvers<undefined>();
    const requestStop = vi.fn(() => {
      stopped.resolve(undefined);
    });
    h = await serverHarness({}, { pid: 4242, requestStop });
    expect(await answered(await h.request(Routes.stop, { method: 'POST' }))).toEqual({
      status: 202,
      headers: JSON_HEADERS,
      body: { pid: 4242 },
    });
    await stopped.promise;
    expect(requestStop.mock.calls).toEqual([[]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('a client gone before its answer was sent begins no stop, and sees the failure', async () => {
    const requestStop = vi.fn();
    const sockets: Socket[] = [];
    const ended = Promise.withResolvers<undefined>();
    h = await serverHarness(
      {},
      {
        requestStop,
        // The request has begun, its handler not yet run: its client's connection is cut here, before any answer.
        activity: () => {
          present(sockets.at(-1), "the request's connection").destroy();
          return () => {
            ended.resolve(undefined);
          };
        },
      },
    );
    h.server.on('connection', (socket: Socket) => sockets.push(socket));
    const request = httpRequest({
      host: '127.0.0.1',
      port: port(),
      method: 'POST',
      path: Routes.stop,
      headers: { authorization: `Bearer ${h.credential}` },
      agent: false,
    });
    const failed = once(request, 'error');
    request.end();
    expect(await failed).toEqual([Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })]);
    // The response has closed, so its handler has run (synchronously, as the request began).
    await ended.promise;
    expect(requestStop.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ GET /v1/channel (the watch)

describe('GET /v1/channel?name=: everything on one channel, streamed (docs/architecture/index.md)', () => {
  it('sends a watcher that comes while a tool call runs its start and newest progress right after watching (live-reconnect R7)', async () => {
    h = await serverHarness({});
    const lab = h.channels.get('lab');
    const ids = { handle: 'hewo-1', conversation: 'id1', module: 'image', tool: 'generate' };
    const start = { type: 'tool_start', ...ids, call: 'c1', summary: 'a cat', at: NOW } as const;
    const progress = {
      type: 'tool_progress',
      ...ids,
      call: 'c1',
      step: 3,
      total: 9,
      elapsedMs: 3_000,
      at: NOW,
    } as const;
    lab.publishTool(start);
    lab.publishTool(progress);
    lab.publishTool({ ...start, call: 'c0' });
    lab.publishTool({ type: 'tool_done', ...ids, call: 'c0', at: NOW, durationMs: 9, outcome: 'ok' });
    const response = await h.request(`${Routes.channel}?name=lab`);
    const stream = reading(response);
    expect(await stream.until('tool_progress')).toEqual([
      { type: 'watching', channel: 'lab', agents: [] },
      start,
      progress,
    ]);
    lab.publishTool({ type: 'tool_done', ...ids, call: 'c1', at: NOW, durationMs: 9, outcome: 'ok' });
    expect(await stream.until('tool_done')).toEqual([
      { type: 'tool_done', ...ids, call: 'c1', at: NOW, durationMs: 9, outcome: 'ok' },
    ]);
  });

  it('streams watching with the agents on it, then each event on the channel in order, until the watcher hangs up', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    h = await serverHarness({});
    const lab = h.channels.get('lab');
    lab.join('hewo', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
    // The real watchAll, its unwatch recorded: the stream's end must drop the watch.
    const watchAll = lab.watchAll.bind(lab);
    const unwatched = Promise.withResolvers<undefined>();
    const watched = vi.spyOn(lab, 'watchAll').mockImplementation((watcher) => {
      const drop = watchAll(watcher);
      return () => {
        drop();
        unwatched.resolve(undefined);
      };
    });
    const response = await h.request(`${Routes.channel}?name=lab`);
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    const stream = reading(response);
    expect(await stream.until('watching')).toEqual([{ type: 'watching', channel: 'lab', agents: ['hewo-1'] }]);
    const delivered: unknown[] = [];
    lab.join('keep', { deliver: (d) => delivered.push(d.message), deliveryTimeoutMs: 60_000 });
    lab.claimUser('ivy');
    const asked = lab.postToConversation({ from: 'ivy', kind: 'input', text: 'hi', to: 'keep-1' });
    lab.publishModel({
      type: 'model_delta',
      handle: 'keep-1',
      conversation: asked.conversation,
      call: 'c1',
      seq: 0,
      text: 'Hel',
      part: 'text',
    });
    lab.publishModel({
      type: 'model_done',
      handle: 'keep-1',
      conversation: asked.conversation,
      call: 'c1',
      outcome: 'ok',
      model: 'chat-model',
    });
    lab.leave('keep-1', 'stopped');
    const input = {
      id: 'id1',
      channel: 'lab',
      conversation: 'id1',
      user: 'ivy',
      from: 'ivy',
      to: 'keep-1',
      kind: 'input',
      text: 'hi',
      at: NOW,
    };
    // Every event since, in order; the last, asha's reply for the conversation keep-1 left unanswered.
    expect([...(await stream.until('agent_left')), ...(await stream.until('message'))]).toEqual([
      { type: 'agent_joined', agent: 'keep-1' },
      { type: 'message', message: input },
      { type: 'model_delta', handle: 'keep-1', conversation: 'id1', call: 'c1', seq: 0, text: 'Hel', part: 'text' },
      { type: 'model_done', handle: 'keep-1', conversation: 'id1', call: 'c1', outcome: 'ok', model: 'chat-model' },
      { type: 'agent_left', agent: 'keep-1', detail: 'stopped' },
      {
        type: 'message',
        message: {
          // The harness's fifth draw: its channels' ids and its tracer's span ids share one count.
          id: 'id5',
          channel: 'lab',
          conversation: 'id1',
          user: 'ivy',
          from: 'asha',
          to: 'ivy',
          kind: 'output',
          text: 'No agent could answer this:\n- keep-1 left the channel before replying (stopped)',
          at: NOW,
        },
      },
    ]);
    expect(delivered).toEqual([input]);
    await stream.hangUp();
    // The hang-up ends the stream, which drops its one watch.
    await unwatched.promise;
    expect(watched.mock.calls).toEqual([[expect.any(Function)]]);
    expect(h.logger.entries).toEqual([
      { level: 'info', event: 'channel.joined', fields: { channel: 'lab', handle: 'hewo-1' } },
      { level: 'info', event: 'channel.joined', fields: { channel: 'lab', handle: 'keep-1' } },
      { level: 'info', event: 'channel.user_online', fields: { channel: 'lab', user: 'ivy' } },
      {
        level: 'info',
        event: 'channel.posted',
        fields: { channel: 'lab', id: 'id1', conversation: 'id1', from: 'ivy', to: 'keep-1', kind: 'input', length: 2 },
      },
      {
        level: 'info',
        event: 'channel.left',
        fields: { channel: 'lab', handle: 'keep-1', detail: 'stopped', abandoned: ['id1'] },
      },
      {
        level: 'info',
        event: 'channel.no_reply',
        fields: {
          channel: 'lab',
          conversation: 'id1',
          to: 'ivy',
          agents: { 'keep-1': 'left the channel before replying (stopped)' },
        },
      },
    ]);
  });

  it.each([
    ['no name', ''],
    ['a name that breaks the naming rule', '?name=Lab'],
  ])('%s: 400 naming the rule, no channel made and nothing watched', async (_label, query) => {
    h = await serverHarness({});
    const name = query === '' ? '' : 'Lab';
    expect(await answered(await h.request(`${Routes.channel}${query}`))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: `"${name}" is not a valid channel name (/^[a-z][a-z0-9-]{0,31}$/)` },
    });
    expect(h.channels.existing(name)).toBeUndefined();
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ POST /v1/agents

const launching = (body: unknown) =>
  present(h, 'h').request(Routes.agents, {
    method: 'POST',
    headers: { 'content-type': JSON_TYPE },
    body: JSON.stringify(body),
  });

/** An online agent as the launch routes read it: its handle, channel, recipe's id and image's name, and exposesFiles. */
function online(handle: string, recipe: string, exposesFiles = false): OnlineAgent {
  return {
    handle,
    channel: 'lab',
    recipe: { id: recipe },
    image: { name: `${recipe}-image` },
    ...(exposesFiles ? { exposesFiles: true } : {}),
  } as unknown as OnlineAgent;
}

/** An agent's announcement on the channel: its presence status. */
const announcement = (handle: string): ChannelMessage => ({
  id: `m-${handle}`,
  channel: 'lab',
  conversation: null,
  from: handle,
  to: null,
  kind: 'status',
  text: `${handle} is online.`,
  at: NOW,
});

/** What a supervisor's OnlineSink is: the route's own closures, the one argument a test cannot know. */
const ONLINE_SINK = {
  phase: expect.any(Function) as unknown,
  announced: expect.any(Function) as unknown,
  resent: expect.any(Function) as unknown,
};
const TEAM_SINK = {
  ...ONLINE_SINK,
  member: expect.any(Function) as unknown,
  // An application's API member is waited for before it is announced (docs/plans/chat.md, step 7).
  joined: expect.any(Function) as unknown,
  launched: expect.any(Function) as unknown,
  teamLaunched: expect.any(Function) as unknown,
};

describe('POST /v1/agents: a body other than {channel, recipe or team, followResent?} is 400, nothing launched', () => {
  it.each([
    ['neither recipe nor team', { channel: 'lab' }, 'a launch names exactly one of recipe and team'],
    ['both', { channel: 'lab', recipe: 'hello-world', team: 'p05' }, 'a launch names exactly one of recipe and team'],
    [
      'followResent false',
      { channel: 'lab', recipe: 'hello-world', followResent: false },
      'followResent must be true when given',
    ],
    [
      'followResent "true"',
      { channel: 'lab', team: 'p05', followResent: 'true' },
      'followResent must be true when given',
    ],
    ['an empty recipe', { channel: 'lab', recipe: '' }, 'recipe must be a non-empty string'],
    ['another key', { channel: 'lab', recipe: 'hello-world', to: 'hewo-1' }, 'unknown field(s): to'],
    // docs/plans/archive/model-ladder.md R9: rungs, when given, a non-empty object of ladder ids to catalogue ids.
    [
      'rungs empty',
      { channel: 'lab', recipe: 'hello-world', rungs: {} },
      'rungs must name at least one ladder when given',
    ],
    [
      'rungs naming no catalogue id',
      { channel: 'lab', team: 'p05', rungs: { coding: 3 } },
      'rungs.coding must be a catalogue id of ladder coding',
    ],
    [
      'rungs a list',
      { channel: 'lab', recipe: 'hello-world', rungs: ['coding'] },
      'rungs must be an object of ladder ids to models',
    ],
    [
      'a channel that breaks the naming rule',
      { channel: 'Lab', recipe: 'hello-world' },
      '"Lab" is not a valid channel name (/^[a-z][a-z0-9-]{0,31}$/)',
    ],
  ])('%s', async (_label, body, error) => {
    const launchNew = vi.fn<AgentSupervisor['launchNew']>();
    const launchTeam = vi.fn<AgentSupervisor['launchTeam']>();
    h = await serverHarness({ launchNew, launchTeam });
    expect(await answered(await launching(body))).toEqual({ status: 400, headers: JSON_HEADERS, body: { error } });
    expect([launchNew.mock.calls, launchTeam.mock.calls]).toEqual([[], []]);
    expect(h.logger.entries).toEqual([]);
  });
});

describe("POST /v1/agents {channel, recipe}: the agent's phases, its announcement, then launched (model-streaming R5)", () => {
  it.each([
    ['a new agent', undefined, {}],
    [
      'an agent that resumed saved state (agent-persistence R8)',
      { savedAt: SAVED_AT, previousHandle: 'hewo-3' },
      { resumed: { savedAt: SAVED_AT, previousHandle: 'hewo-3' } },
    ],
  ])('%s: every event in order, then the stream ends; nothing logged', async (_label, resumed, extra) => {
    const launchNew = vi.fn<AgentSupervisor['launchNew']>((_recipe, _channel, sink) => {
      sink.phase('container_runtime', 'colima is running');
      sink.phase('image', 'asha-image-default-image is current');
      sink.announced(announcement('hewo-1'), resumed);
      return Promise.resolve(online('hewo-1', 'hello-world'));
    });
    h = await serverHarness({ launchNew });
    const response = await launching({ channel: 'lab', recipe: 'hello-world' });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    expect(await events(response)).toEqual([
      { type: 'phase', phase: 'container_runtime', detail: 'colima is running' },
      { type: 'phase', phase: 'image', detail: 'asha-image-default-image is current' },
      { type: 'announced', message: announcement('hewo-1'), ...extra },
      {
        type: 'launched',
        agent: { handle: 'hewo-1', channel: 'lab', recipe: 'hello-world', image: 'hello-world-image' },
      },
    ]);
    expect(launchNew.mock.calls).toEqual([['hello-world', h.channels.get('lab'), ONLINE_SINK, {}]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['an unknown recipe', new UnknownRecipe('nope'), 'unknown_recipe', 'no recipe named "nope" (no recipes/nope.json)'],
    [
      'an agent that exited before coming online, with its log',
      new AgentStartFailed(
        'asha-hewo-1',
        'container exited with code 1 before coming online',
        'Traceback\nValueError: x',
      ),
      'agent_start',
      'agent asha-hewo-1 did not come online: container exited with code 1 before coming online:\nTraceback\nValueError: x',
    ],
    [
      'an agent that did not come online, with no log',
      new AgentStartFailed('asha-hewo-1', 'not online within 60000 ms'),
      'agent_start',
      'agent asha-hewo-1 did not come online: not online within 60000 ms',
    ],
    ['a defect', new Error('a defect in the launch'), 'internal', 'a defect in the launch'],
  ])(
    '%s: its phases, then one error event with its reason and detail; logged launch.failed',
    async (_label, failure, reason, detail) => {
      const launchNew = vi.fn<AgentSupervisor['launchNew']>((_recipe, _channel, sink) => {
        sink.phase('model', 'qwen3-8b-q4_k_m is cached');
        return Promise.reject(failure);
      });
      h = await serverHarness({ launchNew });
      const response = await launching({ channel: 'lab', recipe: 'hello-world' });
      expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
      expect(await events(response)).toEqual([
        { type: 'phase', phase: 'model', detail: 'qwen3-8b-q4_k_m is cached' },
        { type: 'error', reason, detail },
      ]);
      expect(launchNew.mock.calls).toEqual([['hello-world', h.channels.get('lab'), ONLINE_SINK, {}]]);
      expect(h.logger.entries).toEqual([
        {
          level: 'error',
          event: 'launch.failed',
          fields: { channel: 'lab', recipe: 'hello-world', reason, error: failure },
        },
      ]);
    },
  );

  it('a rejection that is not an Error: one error event, internal, its detail the value as a string; logged', async () => {
    const launchNew = vi.fn<AgentSupervisor['launchNew']>().mockRejectedValue('not an error');
    h = await serverHarness({ launchNew });
    const response = await launching({ channel: 'lab', recipe: 'hello-world' });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    expect(await events(response)).toEqual([{ type: 'error', reason: 'internal', detail: 'not an error' }]);
    expect(launchNew.mock.calls).toEqual([['hello-world', h.channels.get('lab'), ONLINE_SINK, {}]]);
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'launch.failed',
        fields: { channel: 'lab', recipe: 'hello-world', reason: 'internal', error: 'not an error' },
      },
    ]);
  });
});

describe('POST /v1/agents {channel, team}: each member, its phases and launched, then team_launched (collaborating-agents R5)', () => {
  it('every event in order — each member announced as its sink says, resumed and exposesFiles only when so — then the stream ends', async () => {
    const lead = online('lead-1', 'p05-lead', true);
    const worker = online('worker-1', 'p05-worker');
    const launchTeam = vi.fn<AgentSupervisor['launchTeam']>((_team, _channel, sink) => {
      sink.member('lead', 'p05-lead');
      sink.phase('image', 'asha-image-p05 is current');
      sink.announced(announcement('lead-1'), { savedAt: SAVED_AT, previousHandle: 'lead-2' });
      sink.launched(lead);
      sink.member('worker', 'p05-worker');
      sink.announced(announcement('worker-1'));
      sink.launched(worker);
      sink.teamLaunched([lead, worker]);
      return Promise.resolve([lead, worker]);
    });
    h = await serverHarness({ launchTeam });
    const response = await launching({ channel: 'lab', team: 'p05' });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    const leadSummary = { handle: 'lead-1', channel: 'lab', recipe: 'p05-lead', image: 'p05-lead-image' };
    const workerSummary = { handle: 'worker-1', channel: 'lab', recipe: 'p05-worker', image: 'p05-worker-image' };
    expect(await events(response)).toEqual([
      { type: 'member', name: 'lead', recipe: 'p05-lead' },
      { type: 'phase', phase: 'image', detail: 'asha-image-p05 is current' },
      {
        type: 'announced',
        message: announcement('lead-1'),
        resumed: { savedAt: SAVED_AT, previousHandle: 'lead-2' },
      },
      { type: 'launched', agent: leadSummary, exposesFiles: true },
      { type: 'member', name: 'worker', recipe: 'p05-worker' },
      { type: 'announced', message: announcement('worker-1') },
      { type: 'launched', agent: workerSummary },
      { type: 'team_launched', team: 'p05', agents: [leadSummary, workerSummary] },
    ]);
    expect(launchTeam.mock.calls).toEqual([['p05', h.channels.get('lab'), TEAM_SINK, {}]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    [
      "a member's start that failed, with its log",
      new TeamLaunchFailed(
        'p05',
        'worker',
        new AgentStartFailed('asha-worker-1', 'container exited with code 2 before coming online', 'boom'),
      ),
      'agent_start',
      'team p05: member "worker" did not start: agent asha-worker-1 did not come online: container exited with code 2 before coming online:\nboom',
    ],
    [
      "a member's start that failed, with no log",
      new TeamLaunchFailed('p05', 'worker', new AgentStartFailed('asha-worker-1', 'not online within 30000 ms'), [
        'lead-1',
      ]),
      'agent_start',
      'team p05: member "worker" did not start: agent asha-worker-1 did not come online: not online within 30000 ms; and the rollback could not stop lead-1, still online',
    ],
    [
      "a member's recipe that does not exist",
      new TeamLaunchFailed('p05', 'worker', new UnknownRecipe('p05-worker')),
      'unknown_recipe',
      'team p05: member "worker" did not start: no recipe named "p05-worker" (no recipes/p05-worker.json)',
    ],
  ])(
    "%s: the events so far, then one error event with the cause's reason; logged launch.failed naming the team",
    async (_label, failure, reason, detail) => {
      const launchTeam = vi.fn<AgentSupervisor['launchTeam']>((_team, _channel, sink) => {
        sink.member('worker', 'p05-worker');
        return Promise.reject(failure);
      });
      h = await serverHarness({ launchTeam });
      const response = await launching({ channel: 'lab', team: 'p05' });
      expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
      expect(await events(response)).toEqual([
        { type: 'member', name: 'worker', recipe: 'p05-worker' },
        { type: 'error', reason, detail },
      ]);
      expect(launchTeam.mock.calls).toEqual([['p05', h.channels.get('lab'), TEAM_SINK, {}]]);
      expect(h.logger.entries).toEqual([
        { level: 'error', event: 'launch.failed', fields: { channel: 'lab', team: 'p05', reason, error: failure } },
      ]);
    },
  );
});

describe('POST /v1/agents: a failure its catch cannot report (its log record not written) cuts the stream', () => {
  it("a recipe's: logged http.handler_failed, and the stream cut after its phase, never ended as if whole", async () => {
    const failure = new Error('the image build broke');
    const starting = Promise.withResolvers<OnlineAgent>();
    const launchNew = vi.fn<AgentSupervisor['launchNew']>((_recipe, _channel, sink) => {
      sink.phase('image', 'building');
      return starting.promise;
    });
    h = await serverHarness({ launchNew });
    const full = diskFull();
    const error = failingErrorRecord(h.logger, 'launch.failed', full);
    const response = await launching({ channel: 'lab', recipe: 'hello-world' });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    // The connection cut, as the CLI reads it, never a clean end: launch.failed could not be written, nor its error event.
    expect(
      await readThenFail(response, () => {
        starting.reject(failure);
      }),
    ).toEqual({
      first: 'event: phase\ndata: {"type":"phase","phase":"image","detail":"building"}\n\n',
      then: { cut: 'TypeError: terminated (UND_ERR_SOCKET: other side closed)' },
    });
    expect(launchNew.mock.calls).toEqual([['hello-world', h.channels.get('lab'), ONLINE_SINK, {}]]);
    expect(error.mock.calls).toEqual([
      ['launch.failed', { channel: 'lab', recipe: 'hello-world', reason: 'internal', error: failure }],
      ['http.handler_failed', { method: 'POST', url: Routes.agents, error: full }],
    ]);
    expect(h.logger.entries).toEqual([
      { level: 'error', event: 'http.handler_failed', fields: { method: 'POST', url: Routes.agents, error: full } },
    ]);
  });

  it("a team's: logged http.handler_failed, and the stream cut after its member, never ended as if whole", async () => {
    const failure = new TeamLaunchFailed('p05', 'worker', new UnknownRecipe('p05-worker'));
    const starting = Promise.withResolvers<OnlineAgent[]>();
    const launchTeam = vi.fn<AgentSupervisor['launchTeam']>((_team, _channel, sink) => {
      sink.member('worker', 'p05-worker');
      return starting.promise;
    });
    h = await serverHarness({ launchTeam });
    const full = diskFull();
    const error = failingErrorRecord(h.logger, 'launch.failed', full);
    const response = await launching({ channel: 'lab', team: 'p05' });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    expect(
      await readThenFail(response, () => {
        starting.reject(failure);
      }),
    ).toEqual({
      first: 'event: member\ndata: {"type":"member","name":"worker","recipe":"p05-worker"}\n\n',
      then: { cut: 'TypeError: terminated (UND_ERR_SOCKET: other side closed)' },
    });
    expect(launchTeam.mock.calls).toEqual([['p05', h.channels.get('lab'), TEAM_SINK, {}]]);
    expect(error.mock.calls).toEqual([
      ['launch.failed', { channel: 'lab', team: 'p05', reason: 'unknown_recipe', error: failure }],
      ['http.handler_failed', { method: 'POST', url: Routes.agents, error: full }],
    ]);
    expect(h.logger.entries).toEqual([
      { level: 'error', event: 'http.handler_failed', fields: { method: 'POST', url: Routes.agents, error: full } },
    ]);
  });
});

// ------------------------------------------------------------------ followResent (agent-persistence R9 (i))

/**
 * The real channel's watch and whenSettled, each drop recorded: what a follower watches, and that it drops it. A
 * conversation the follower follows is one ivy started, as a re-send starts it, which no agent has answered.
 */
function followed(lab: ReturnType<ServerHarness['channels']['get']>) {
  const record: string[] = [];
  const watch = lab.watch.bind(lab);
  const whenSettled = lab.whenSettled.bind(lab);
  vi.spyOn(lab, 'watch').mockImplementation((conversation, watcher) => {
    record.push(`watch ${conversation}`);
    const drop = watch(conversation, watcher);
    return () => {
      record.push(`unwatch ${conversation}`);
      drop();
    };
  });
  vi.spyOn(lab, 'whenSettled').mockImplementation((conversation, callback) => {
    record.push(`whenSettled ${conversation}`);
    const drop = whenSettled(conversation, callback);
    return () => {
      record.push(`drop whenSettled ${conversation}`);
      drop();
    };
  });
  lab.claimUser('ivy');
  lab.postToConversation({ from: 'ivy', kind: 'input', text: 'what did I ask?' });
  return record;
}

const delta = (seq: number, text: string) =>
  ({ type: 'model_delta', handle: 'hewo-1', conversation: 'id1', call: 'c1', seq, text, part: 'text' }) as const;

/** The log of followed()'s conversation: ivy online, her message posted. */
const IVY_ASKED = [
  { level: 'info', event: 'channel.user_online', fields: { channel: 'lab', user: 'ivy' } },
  {
    level: 'info',
    event: 'channel.posted',
    fields: { channel: 'lab', id: 'id1', conversation: 'id1', from: 'ivy', to: null, kind: 'input', length: 15 },
  },
];

describe('POST /v1/agents with followResent: the conversations its launch re-sends, followed (agent-persistence R9 (i))', () => {
  it("a recipe's: events held until launched, then resending and them in order, live after; settled ends the stream", async () => {
    const launchNew = vi.fn<AgentSupervisor['launchNew']>((_recipe, channel, sink) => {
      sink.phase('image', 'asha-image-default-image is current');
      sink.resent('id1', SAVED_AT);
      // Before launched: held.
      channel.publishModel(delta(0, 'You'));
      return Promise.resolve(online('hewo-1', 'hello-world'));
    });
    h = await serverHarness({ launchNew });
    const lab = h.channels.get('lab');
    const record = followed(lab);
    const response = await launching({ channel: 'lab', recipe: 'hello-world', followResent: true });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    const stream = reading(response);
    expect(await stream.until('model_delta')).toEqual([
      { type: 'phase', phase: 'image', detail: 'asha-image-default-image is current' },
      {
        type: 'launched',
        agent: { handle: 'hewo-1', channel: 'lab', recipe: 'hello-world', image: 'hello-world-image' },
      },
      { type: 'resending', conversation: 'id1', savedAt: SAVED_AT },
      delta(0, 'You'),
    ]);
    // After launched: live. The conversation's error is not the launch's (LaunchEvent's error is the launch's own).
    lab.publishModel(delta(1, ' asked'));
    lab.end('id1', 'budget_exceeded', 'conversation id1 reached its budget of 8 agent posts');
    expect(await stream.rest()).toEqual([delta(1, ' asked'), { type: 'settled', conversation: 'id1' }]);
    expect(launchNew.mock.calls).toEqual([['hello-world', lab, ONLINE_SINK, {}]]);
    // Watched in the tick the re-send was reported, and both dropped once it settled.
    expect(record).toEqual(['watch id1', 'whenSettled id1', 'unwatch id1', 'drop whenSettled id1']);
    expect(h.logger.entries).toEqual([
      ...IVY_ASKED,
      {
        level: 'error',
        event: 'channel.conversation_ended',
        fields: {
          channel: 'lab',
          conversation: 'id1',
          reason: 'budget_exceeded',
          detail: 'conversation id1 reached its budget of 8 agent posts',
          error: new Error('budget_exceeded: conversation id1 reached its budget of 8 agent posts'),
        },
      },
    ]);
  });

  it("a team's: re-sends released after team_launched are followed from there; the harness's reply, then settled", async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    const keep = online('keep-1', 'p20-keep');
    const launchTeam = vi.fn<AgentSupervisor['launchTeam']>((_team, _channel, sink) => {
      sink.member('keep', 'p20-keep');
      sink.launched(keep);
      sink.teamLaunched([keep]);
      // The members' re-sends are released after team_launched, in the tick launchTeam returns from (R9 (e)).
      sink.resent('id1', SAVED_AT);
      return Promise.resolve([keep]);
    });
    h = await serverHarness({ launchTeam });
    const lab = h.channels.get('lab');
    const record = followed(lab);
    const response = await launching({ channel: 'lab', team: 'p20', followResent: true });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    const stream = reading(response);
    const summary = { handle: 'keep-1', channel: 'lab', recipe: 'p20-keep', image: 'p20-keep-image' };
    expect(await stream.until('resending')).toEqual([
      { type: 'member', name: 'keep', recipe: 'p20-keep' },
      { type: 'launched', agent: summary },
      { type: 'team_launched', team: 'p20', agents: [summary] },
      { type: 'resending', conversation: 'id1', savedAt: SAVED_AT },
    ]);
    // No agent received it: the harness replies, and the conversation settles.
    lab.concludeIfUnanswered('id1');
    expect(await stream.rest()).toEqual([
      {
        type: 'message',
        message: {
          // The harness's fourth draw: its channels' ids and its tracer's span ids share one count.
          id: 'id3',
          channel: 'lab',
          conversation: 'id1',
          user: 'ivy',
          from: 'asha',
          to: 'ivy',
          kind: 'output',
          text: 'No agent on channel "lab" received this, so nobody could answer it.',
          at: NOW,
        },
        working: [],
      },
      { type: 'settled', conversation: 'id1' },
    ]);
    expect(launchTeam.mock.calls).toEqual([['p20', lab, TEAM_SINK, {}]]);
    expect(record).toEqual(['watch id1', 'whenSettled id1', 'unwatch id1', 'drop whenSettled id1']);
    expect(h.logger.entries).toEqual([
      ...IVY_ASKED,
      {
        level: 'info',
        event: 'channel.no_reply',
        fields: { channel: 'lab', conversation: 'id1', to: 'ivy', agents: {} },
      },
    ]);
  });

  it.each([
    ['recipe', 'hello-world'],
    ['team', 'p20'],
  ])(
    "a %s's launch that fails after a re-send: one error event, every watch dropped, logged launch.failed",
    async (key, name) => {
      const failure = new AgentStartFailed('asha-keep-1', 'not online within 30000 ms');
      const fail = (sink: { resent(conversation: string, savedAt: string): void }) => {
        sink.resent('id1', SAVED_AT);
        return Promise.reject(failure);
      };
      const launchNew = vi.fn<AgentSupervisor['launchNew']>((_recipe, _channel, sink) => fail(sink));
      const launchTeam = vi.fn<AgentSupervisor['launchTeam']>((_team, _channel, sink) => fail(sink));
      h = await serverHarness({ launchNew, launchTeam });
      const lab = h.channels.get('lab');
      const record = followed(lab);
      const response = await launching({ channel: 'lab', [key]: name, followResent: true });
      expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
      expect(await events(response)).toEqual([
        {
          type: 'error',
          reason: 'agent_start',
          detail: 'agent asha-keep-1 did not come online: not online within 30000 ms',
        },
      ]);
      expect([launchNew.mock.calls, launchTeam.mock.calls]).toEqual(
        key === 'recipe' ? [[['hello-world', lab, ONLINE_SINK, {}]], []] : [[], [['p20', lab, TEAM_SINK, {}]]],
      );
      expect(record).toEqual(['watch id1', 'whenSettled id1', 'unwatch id1', 'drop whenSettled id1']);
      expect(h.logger.entries).toEqual([
        ...IVY_ASKED,
        {
          level: 'error',
          event: 'launch.failed',
          fields: { channel: 'lab', [key]: name, reason: 'agent_start', error: failure },
        },
      ]);
    },
  );

  it('a client that hangs up before team_launched: the stream ends, and a re-send reported after it is not followed', async () => {
    const keep = online('keep-1', 'p20-keep');
    const hungUp = Promise.withResolvers<undefined>();
    const launchTeam = vi.fn<AgentSupervisor['launchTeam']>(async (_team, _channel, sink) => {
      sink.member('keep', 'p20-keep');
      await hungUp.promise;
      sink.launched(keep);
      sink.teamLaunched([keep]);
      sink.resent('id1', SAVED_AT);
      return [keep];
    });
    const ended = Promise.withResolvers<undefined>();
    h = await serverHarness(
      { launchTeam },
      {
        activity: () => () => {
          ended.resolve(undefined);
        },
      },
    );
    const lab = h.channels.get('lab');
    const record = followed(lab);
    const response = await launching({ channel: 'lab', team: 'p20', followResent: true });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    const stream = reading(response);
    expect(await stream.until('member')).toEqual([{ type: 'member', name: 'keep', recipe: 'p20-keep' }]);
    await stream.hangUp();
    // The response has closed: its stream has ended.
    await ended.promise;
    hungUp.resolve(undefined);
    await expect(present(launchTeam.mock.results[0], 'the launch').value).resolves.toEqual([keep]);
    expect(launchTeam.mock.calls).toEqual([['p20', lab, TEAM_SINK, {}]]);
    // The route's steps after the launch await nothing but promises already settled: they have all run once a
    // setImmediate callback has, which runs after every queued microtask. Nothing failed, so nothing was logged.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    // The re-send, reported after the stream ended, watched nothing.
    expect(record).toEqual([]);
    expect(h.logger.entries).toEqual(IVY_ASKED);
  });

  it.each([
    ['recipe', 'hello-world'],
    ['team', 'p20'],
  ])(
    "a %s's client that hangs up while a re-sent conversation is followed: its watch and whenSettled dropped and its heartbeat cleared at the hang-up",
    async (key, name) => {
      // The heartbeat is the stream's one interval: counted while it runs, and gone once cleared.
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const hewo = online('hewo-1', 'hello-world');
      const keep = online('keep-1', 'p20-keep');
      const launchNew = vi.fn<AgentSupervisor['launchNew']>((_recipe, _channel, sink) => {
        sink.resent('id1', SAVED_AT);
        return Promise.resolve(hewo);
      });
      const launchTeam = vi.fn<AgentSupervisor['launchTeam']>((_team, _channel, sink) => {
        sink.member('keep', 'p20-keep');
        sink.launched(keep);
        sink.teamLaunched([keep]);
        sink.resent('id1', SAVED_AT);
        return Promise.resolve([keep]);
      });
      const ended = Promise.withResolvers<undefined>();
      h = await serverHarness(
        { launchNew, launchTeam },
        {
          activity: () => () => {
            ended.resolve(undefined);
          },
        },
      );
      const lab = h.channels.get('lab');
      const record = followed(lab);
      const response = await launching({ channel: 'lab', [key]: name, followResent: true });
      expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
      const stream = reading(response);
      const keepSummary = { handle: 'keep-1', channel: 'lab', recipe: 'p20-keep', image: 'p20-keep-image' };
      expect(await stream.until('resending')).toEqual(
        key === 'recipe'
          ? [
              {
                type: 'launched',
                agent: { handle: 'hewo-1', channel: 'lab', recipe: 'hello-world', image: 'hello-world-image' },
              },
              { type: 'resending', conversation: 'id1', savedAt: SAVED_AT },
            ]
          : [
              { type: 'member', name: 'keep', recipe: 'p20-keep' },
              { type: 'launched', agent: keepSummary },
              { type: 'team_launched', team: 'p20', agents: [keepSummary] },
              { type: 'resending', conversation: 'id1', savedAt: SAVED_AT },
            ],
      );
      // Followed, live: id1 is watched and waited on, and nothing settles it; the heartbeat runs.
      expect(record).toEqual(['watch id1', 'whenSettled id1']);
      expect(vi.getTimerCount()).toBe(1);
      await stream.hangUp();
      // The response has closed: its stream has ended, and with it the follow and the heartbeat.
      await ended.promise;
      expect(record).toEqual(['watch id1', 'whenSettled id1', 'unwatch id1', 'drop whenSettled id1']);
      expect(vi.getTimerCount()).toBe(0);
      expect([launchNew.mock.calls, launchTeam.mock.calls]).toEqual(
        key === 'recipe' ? [[['hello-world', lab, ONLINE_SINK, {}]], []] : [[], [['p20', lab, TEAM_SINK, {}]]],
      );
      // The route's steps after the follow's end await nothing but promises already settled: they have all run once a
      // setImmediate callback has. Nothing failed, so nothing was logged, and nothing was watched again.
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(record).toEqual(['watch id1', 'whenSettled id1', 'unwatch id1', 'drop whenSettled id1']);
      expect(h.logger.entries).toEqual(IVY_ASKED);
    },
  );
});

// ------------------------------------------------------------------ the control stream's bound (model-streaming R6)

describe("a control stream's unwritten bound (model-streaming R6)", () => {
  it('a reader more than 1 MiB behind gets what was buffered, then one slow_reader error; its stream alone ends, logged', async () => {
    const flushed = Promise.withResolvers<undefined>();
    const launchNew = vi.fn<AgentSupervisor['launchNew']>(async (_recipe, _channel, sink) => {
      sink.phase('container_runtime', 'colima is running');
      await flushed.promise;
      sink.phase('image', 'x'.repeat(1024 * 1024));
      sink.phase('model', 'never written');
      return online('hewo-1', 'hello-world');
    });
    h = await serverHarness({ launchNew });
    const response = await launching({ channel: 'lab', recipe: 'hello-world' });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    const stream = reading(response);
    expect(await stream.until('phase')).toEqual([
      { type: 'phase', phase: 'container_runtime', detail: 'colima is running' },
    ]);
    // The first event is read, so its bytes have left the server: the next write starts from an empty buffer.
    flushed.resolve(undefined);
    expect(await stream.rest()).toEqual([
      { type: 'phase', phase: 'image', detail: 'x'.repeat(1024 * 1024) },
      {
        type: 'error',
        reason: 'slow_reader',
        detail: 'the stream fell more than 1048576 bytes behind its reader, and was ended',
      },
    ]);
    // The launch went on: its later phase and its launched were not written, and it did not fail.
    await expect(present(launchNew.mock.results[0], 'the launch').value).resolves.toEqual(
      online('hewo-1', 'hello-world'),
    );
    expect(launchNew.mock.calls).toEqual([['hello-world', h.channels.get('lab'), ONLINE_SINK, {}]]);
    // Unwritten when the bound was checked: the event, 1,048,641 bytes (its 1 MiB detail and 65 of SSE and JSON),
    // and its chunk's framing, the size line `100041\r\n` and the closing `\r\n` — written in one tick, so all of it
    // waits in the socket's buffer, which Node corks for a response's writes until the next tick.
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'stream.slow_reader',
        fields: {
          route: '/v1/agents',
          channel: 'lab',
          unwrittenBytes: 1048651,
          error: new Error('the reader of /v1/agents fell 1048651 bytes behind, over 1048576; its stream was ended'),
        },
      },
    ]);
  });
});

describe('POST /v1/agents with rungs (docs/plans/archive/model-ladder.md R9, A9)', () => {
  it.each([
    ['recipe', 'launchNew'],
    ['team', 'launchTeam'],
  ] as const)('a %s launch hands the rungs to the supervisor', async (key, method) => {
    const launchNew = vi.fn<AgentSupervisor['launchNew']>(() => Promise.resolve(online('coder-1', 'coder')));
    const launchTeam = vi.fn<AgentSupervisor['launchTeam']>(() => Promise.resolve([]));
    h = await serverHarness({ launchNew, launchTeam });
    await (await launching({ channel: 'lab', [key]: 'coder', rungs: { coding: 'mid-model' } })).text();
    const calls = { launchNew: launchNew.mock.calls, launchTeam: launchTeam.mock.calls };
    expect(calls[method].map((c) => [c[0], c[3]])).toEqual([['coder', { coding: 'mid-model' }]]);
    // The short review's R1-ASR-002: the other launch method is never called.
    expect(calls[method === 'launchNew' ? 'launchTeam' : 'launchNew']).toEqual([]);
  });
});
