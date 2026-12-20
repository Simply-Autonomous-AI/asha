// The route of an application's page to its agent's API (docs/plans/chat.md, step 7; design 5.6, 5.9, 5.11; R2, R17, R18,
// R23, R29 to R32), end to end over the real server with a fake agent on its own stream: `/v1/apps/<slug>/api/<path>` is
// checked in the order that tells each caller only what it may know (the caller and its slug, the request's size, the
// running team and its document, the operation, the parameters and body, the limits, the container); the operation is
// sent down the agent's stream and answered with what the agent posts back, its status and body and nothing it sends as
// a header; every answer that is not the agent's own, the guard's refusals included, has design 5.11's form; an
// unexpected failure is logged under an id the page is given alone; each way a call ends (its answer, 15 s, the page
// hanging up, the agent leaving, the key ending, the daemon stopping) leaves no timer, listener or count; and the one
// line a call logs holds the application (`<slug>` for a name that is none), the operation, the status, the time and the
// sizes, and no value of the call. A call whose key ends or whose page hangs up while its body arrives is never sent, and
// a body not in within 15 s is `timeout`, each with no timer, listener or count left; a second agent of the API member is
// refused and its stream ended while the serving handle is a member of the channel, suspended for its restart or not,
// and accepted once it is no member, its old stream open or not (R33, R35); a call whose agent a restart replaced while
// its body arrived is `not_running`, to be tried again, and sent to neither; a document whose GET could match
// `/openapi.json` fails the launch, and a spelling of it that only decodes to it is no operation (R34); a value nested
// 30,000 deep is refused at once; and a launch an API document's refusal fails, as the supervisor fails a team's, is
// told to its caller and logs nothing but the registry's one error line, one that is no refusal logging `launch.failed`. Every
// failure the daemon answers itself carries the header `asha-failure: 1` and no answer of the agent's does, whatever its status
// (chat step 9, R40).
// A call made while its agent's document is still being asked for (R163), in the order the test builds (the agent joined, its ask unanswered)
// waits for it, once, and goes to the agent, or is told what it would have been: a refused document and the ask's 15 s are `not_running` for good, an
// agent that leaves is the answer it was, a page that hangs up is sent nothing, a team that is not running is refused at once, and a flood of waits is
// held to a page's 8 calls.
// A stream operation is no longer `unknown_operation` (R31, superseded in step 8): it is checked as any operation is, and its own
// tests are tests/unit/apps-api-stream-route.test.ts, which shares this file's world (tests/helpers/api-route-world.ts).

import { EventEmitter, getEventListeners } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { serveApiCall, type ApiRouteProps } from '../../src/daemon/apps/api-route.js';
import { ApiLaunchRefused, TeamLaunchFailed } from '../../src/daemon/agents/index.js';
import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { streamTeamLaunch } from '../../src/daemon/server.js';
import type { Channel } from '../../src/daemon/channel/index.js';
import { present } from '../../src/shared/assert-present.js';
import type { ApiCallEvent, LaunchEvent } from '../../src/shared/protocol.js';
import { counterDocument } from '../helpers/api-documents.js';
import { RecordingLogger } from '../helpers/fakes.js';

import {
  MAIN,
  RELAY,
  AGENT_TOKEN,
  OTHER_AGENT_TOKEN,
  RESTART_TOKEN,
  WRONG,
  LOGIN_USER,
  CALL_MS,
  BODY_MAX,
  PAGE_LIMIT,
  APP_LIMIT,
  SECRET_QUERY,
  SECRET_NAME,
  SECRET_ID,
  type Agent,
  type World,
  world,
  json,
  failureOf,
  COUNTER,
  expectNothingLeft,
  slowPost,
  callStatuses,
} from '../helpers/api-route-world.js';

describe('openapi.json', () => {
  it('is served while the team runs, the checked copy of the document and never the agent bytes, and is not_running after', async () => {
    const w = await world();
    try {
      // Before any agent joined: the team is not running.
      expect(await failureOf(await w.page('/v1/apps/chat/api/openapi.json', w.key.secret))).toEqual({
        status: 409,
        body: { code: 'not_running', message: "the application chat's team is not running", retryable: false },
      });
      // A document with an extra top-level field is refused; this one is exact, and its copy is what is served.
      const agent = await w.serve();
      const served = await w.page('/v1/apps/chat/api/openapi.json', w.key.secret);
      expect(served.status).toBe(200);
      expect(served.headers.get('content-type')).toBe('application/json');
      expect(await served.json()).toEqual(counterDocument());
      // Also to the main key.
      expect((await w.page('/v1/apps/chat/api/openapi.json', MAIN)).status).toBe(200);
      agent.close();
      await vi.waitFor(async () => {
        expect((await failureOf(await w.page('/v1/apps/chat/api/openapi.json', w.key.secret))).status).toBe(409);
      });
      expect(w.calls.counts()).toEqual({ agents: 0, calls: 0, asks: 0 });
    } finally {
      await w.close();
    }
  });
});

describe('a call', () => {
  it('is sent down the agent as the operation with the user the key names, and answered with the status and the body the agent posts', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters', w.key.secret, json({ name: 'beans' }));
      const sent = await agent.call();
      expect(sent).toEqual({
        type: 'api_call',
        id: sent.id,
        operation: 'createCounter',
        user: 'olga',
        params: {},
        query: {},
        body: { name: 'beans' },
        deadlineMs: CALL_MS,
      });
      expect((await agent.post(sent.id, { status: 200, body: COUNTER })).status).toBe(200);
      const answer = await pending;
      expect(await failureOf(answer)).toEqual({ status: 200, body: COUNTER });
      expect(answer.headers.get('content-type')).toBe('application/json');
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('carries the path parameters decoded once and the query as text, and an operation with no output answers a status alone', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const get = w.page('/v1/apps/chat/api/counters/c%201?x=1', w.key.secret);
      // `x` is no parameter of getCounter: refused as the operation's own problem before anything is sent.
      expect(await failureOf(await get)).toEqual({
        status: 400,
        body: { code: 'bad_request', message: '/query/x: unknown field', retryable: false },
      });
      const listed = w.page('/v1/apps/chat/api/counters?limit=3', w.key.secret);
      const list = await agent.call();
      expect([list.operation, list.params, list.query]).toEqual(['listCounters', {}, { limit: '3' }]);
      await agent.post(list.id, { status: 200, body: { counters: [] } });
      expect((await listed).status).toBe(200);
      const one = w.page('/v1/apps/chat/api/counters/c%201', w.key.secret);
      const sent = await agent.call();
      expect([sent.operation, sent.params, sent.query]).toEqual(['getCounter', { id: 'c 1' }, {}]);
      expect('body' in sent).toBe(false);
      await agent.post(sent.id, { status: 200, body: COUNTER });
      expect((await one).status).toBe(200);
      const ping = w.page('/v1/apps/chat/api/ping', w.key.secret);
      const pinged = await agent.call();
      await agent.post(pinged.id, { status: 200 });
      const empty = await ping;
      expect([empty.status, await empty.text(), empty.headers.get('content-length')]).toEqual([200, '', '0']);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("passes the agent's own failure through, status and body as it posted them", async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      const failure = { code: 'no_such_counter', message: 'there is no such counter', retryable: false };
      await agent.post(sent.id, { status: 404, body: failure });
      expect(await failureOf(await pending)).toEqual({ status: 404, body: failure });
    } finally {
      await w.close();
    }
  });

  it('turns nothing the agent sends into a response header: an answer with more than a status and a body is refused', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      const posted = await agent.post(sent.id, {
        status: 200,
        body: COUNTER,
        headers: { 'set-cookie': 'session=1', location: 'https://example.invalid/' },
      });
      expect(posted.status).toBe(400);
      const answer = await pending;
      expect(answer.headers.get('set-cookie')).toBeNull();
      expect(answer.headers.get('location')).toBeNull();
      const { status, body } = await failureOf(answer);
      expect([status, (body as { code: string }).code]).toEqual([502, 'api_failed']);
      expect((body as { message: string }).message).toMatch(/^the call failed unexpectedly; its id is [0-9a-f]{16}$/);
    } finally {
      await w.close();
    }
  });

  it.each<readonly [string, unknown]>([
    ['a redirect', { status: 302, body: COUNTER }],
    ['a status above 599', { status: 600, body: COUNTER }],
    ['a status that is no number', { status: '200', body: COUNTER }],
  ])('is api_failed for an answer with %s, and the agent is told it was refused', async (_name, answer) => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      expect((await agent.post(sent.id, answer)).status).toBe(400);
      expect(((await failureOf(await pending)).body as { code: string }).code).toBe('api_failed');
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('the user of a call (R18, R30)', () => {
  async function userOf(
    w: World,
    agent: Agent,
    bearer: string,
    headers: Record<string, string> = {},
  ): Promise<unknown> {
    const pending = w.page('/v1/apps/chat/api/counters', bearer, json({ name: 'beans' }, headers));
    const sent = await agent.call();
    await agent.post(sent.id, { status: 200, body: COUNTER });
    expect((await pending).status).toBe(200);
    return sent.user;
  }

  it("is the key's own for an application key, this Mac's account for the main key, and the one the relay states", async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      expect(await userOf(w, agent, w.key.secret)).toBe('olga');
      expect(await userOf(w, agent, MAIN)).toBe(LOGIN_USER);
      expect(await userOf(w, agent, RELAY, { 'asha-user': 'user-7' })).toBe('user-7');
    } finally {
      await w.close();
    }
  });

  it.each<readonly [string, string, Record<string, string>, number, string]>([
    ['the relay without a user', RELAY, {}, 400, 'user: the relay must state the user of an application with an API'],
    [
      'the relay with a name that is no user id',
      RELAY,
      { 'asha-user': 'Not A User' },
      400,
      'user: must be 1 to 32 characters: lower-case letters, digits and -, beginning with a letter',
    ],
    [
      'the main key naming a user',
      MAIN,
      { 'asha-user': 'olga' },
      403,
      'forbidden: only the relay states the user of a call',
    ],
    [
      'an application key naming a user',
      '',
      { 'asha-user': 'olga' },
      403,
      'forbidden: this credential does not reach that',
    ],
  ])(
    'is refused for %s, in design 5.11s form, and nothing is sent',
    async (_name, bearer, headers, status, message) => {
      const w = await world();
      try {
        const agent = await w.serve();
        const sent: ApiCallEvent[] = [];
        const answer = await w.page(
          '/v1/apps/chat/api/counters',
          bearer === '' ? w.key.secret : bearer,
          json({ name: 'beans' }, headers),
        );
        expect(await failureOf(answer)).toEqual({
          status,
          body: {
            code: status === 400 ? 'bad_request' : 'forbidden',
            // A 403 says its words to the main key and nothing but the guard's own to an application key (Forbidden.shown).
            message: status === 403 ? message : (expect.stringContaining(message.split(': ')[0] ?? '') as string),
            retryable: false,
          },
        });
        expect(sent).toEqual([]);
        expect(w.calls.counts().calls).toBe(0);
        agent.close();
      } finally {
        await w.close();
      }
    },
  );
});

describe('the order of the checks', () => {
  it('learns a caller nothing of an application that is not its own, and an unknown application or none with an API is told only to the main key', async () => {
    const w = await world();
    try {
      await w.serve();
      const other = w.issue('ana');
      // An application key of another application is refused before anything else is read: the same for a slug that
      // exists and one that does not.
      for (const slug of ['other', 'ghost'])
        expect(
          await failureOf(await w.page(`/v1/apps/${slug}/api/counters`, w.key.secret, json({ name: 'beans' }))),
        ).toEqual({
          status: 403,
          body: {
            code: 'forbidden',
            message: 'forbidden: this credential does not reach that',
            retryable: false,
          },
        });
      expect(other.secret).not.toBe(w.key.secret);
      expect(await failureOf(await w.page('/v1/apps/ghost/api/counters', MAIN))).toEqual({
        status: 404,
        body: { code: 'unknown_app', message: 'no application ghost', retryable: false },
      });
      expect(await failureOf(await w.page('/v1/apps/other/api/counters', MAIN))).toEqual({
        status: 404,
        body: { code: 'no_api', message: 'the application other serves no API', retryable: false },
      });
    } finally {
      await w.close();
    }
  });

  it('is the size first, then the running team, then the operation, then the parameters and body, then the limits', async () => {
    const w = await world();
    try {
      const big = JSON.stringify({ name: 'x'.repeat(BODY_MAX) });
      // 1. A body past 32,768 bytes is too_large before the team is looked for, though none runs.
      expect(
        (await failureOf(await w.page('/v1/apps/chat/api/nothing', w.key.secret, { method: 'POST', body: big }))).body,
      ).toMatchObject({ code: 'too_large' });
      // 2. No team running, and an operation that does not exist: not_running.
      expect((await failureOf(await w.page('/v1/apps/chat/api/nothing', w.key.secret))).body).toMatchObject({
        code: 'not_running',
      });
      const agent = await w.serve();
      // 3. An operation that does not exist, with a body no operation takes: unknown_operation.
      expect(
        (await failureOf(await w.page('/v1/apps/chat/api/nothing', w.key.secret, json({ bad: 1 })))).body,
      ).toMatchObject({ code: 'unknown_operation' });
      // 4. A stream is checked as every operation is (step 8 serves it, and R31's unknown_operation is superseded): a query
      // it has no field for is bad_request, before any stream is opened.
      expect(await failureOf(await w.page('/v1/apps/chat/api/changes?x=1', w.key.secret))).toEqual({
        status: 400,
        body: { code: 'bad_request', message: '/query/x: unknown field', retryable: false },
      });
      expect(w.calls.openStreams()).toBe(0);
      // 5. A known operation with a body that is no JSON, and with a field it does not have: bad_request, naming a place.
      expect(
        await failureOf(await w.page('/v1/apps/chat/api/counters', w.key.secret, { method: 'POST', body: '{' })),
      ).toEqual({
        status: 400,
        body: { code: 'bad_request', message: '/: the body is not JSON', retryable: false },
      });
      expect(
        await failureOf(
          await w.page('/v1/apps/chat/api/counters', w.key.secret, json({ name: SECRET_NAME, extra: 1 })),
        ),
      ).toEqual({
        status: 400,
        body: { code: 'bad_request', message: '/extra: unknown field', retryable: false },
      });
      // 6. Bad parameters come before the limits: a page at its limit with a bad query still hears bad_request.
      const held = Array.from({ length: PAGE_LIMIT }, () => w.page('/v1/apps/chat/api/counters/c1', w.key.secret));
      await vi.waitFor(() => {
        expect(w.calls.counts().calls).toBe(PAGE_LIMIT);
      });
      expect((await failureOf(await w.page('/v1/apps/chat/api/counters?limit=0', w.key.secret))).body).toMatchObject({
        code: 'bad_request',
      });
      expect((await failureOf(await w.page('/v1/apps/chat/api/counters/c1', w.key.secret))).body).toMatchObject({
        code: 'busy',
      });
      agent.close();
      await Promise.all(held);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('the size of a request', () => {
  /** A body of exactly `bytes` bytes of JSON text for `createCounter`. */
  const bodyOf = (bytes: number): string => `{"name":"${'x'.repeat(bytes - '{"name":""}'.length)}"}`;

  it('is 32,768 bytes that pass and 32,769 that are too_large, by what the request says and by what it sends', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      // 32,768 bytes reach the agent as a body (its own shape check, a name longer than its maximum, is the agent's).
      expect(Buffer.byteLength(bodyOf(BODY_MAX))).toBe(BODY_MAX);
      const fits = w.page('/v1/apps/chat/api/counters', w.key.secret, { method: 'POST', body: bodyOf(BODY_MAX) });
      // The document says a name is at most 40 characters: the daemon's own check of the body (problemOf) answers it
      // before the agent, and so a body that fits the size is not the same as a body that fits the shape.
      expect(await failureOf(await fits)).toEqual({
        status: 400,
        body: { code: 'bad_request', message: '/name: must be at most 40 characters long', retryable: false },
      });
      // The size limit is proven by the one that is over it.
      const over = await w.page('/v1/apps/chat/api/counters', w.key.secret, {
        method: 'POST',
        body: bodyOf(BODY_MAX + 1),
      });
      expect(await failureOf(over)).toEqual({
        status: 413,
        body: { code: 'too_large', message: 'a request holds at most 32768 bytes', retryable: false },
      });
      expect(w.calls.counts().calls).toBe(0);
      agent.close();
    } finally {
      await w.close();
    }
  });

  it('is held to the same bytes when it says nothing of its length: a chunked body is read no further than one byte past them', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const chunked = (text: string): RequestInit => {
        const bytes = new TextEncoder().encode(text);
        const half = Math.floor(bytes.byteLength / 2);
        return {
          method: 'POST',
          duplex: 'half',
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes.subarray(0, half));
              controller.enqueue(bytes.subarray(half));
              controller.close();
            },
          }),
        };
      };
      const fits = await w.page('/v1/apps/chat/api/counters', w.key.secret, chunked(bodyOf(BODY_MAX)));
      expect((await failureOf(fits)).body).toEqual({
        code: 'bad_request',
        message: '/name: must be at most 40 characters long',
        retryable: false,
      });
      const over = await w.page('/v1/apps/chat/api/counters', w.key.secret, chunked(bodyOf(BODY_MAX + 1)));
      expect(await failureOf(over)).toEqual({
        status: 413,
        body: { code: 'too_large', message: 'a request holds at most 32768 bytes', retryable: false },
      });
      expect(w.calls.counts().calls).toBe(0);
      agent.close();
    } finally {
      await w.close();
    }
  });
});

describe('the limits', () => {
  it('is 8 calls at once for a page, and the ninth is busy with the time the soonest is due; another page goes on', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const held = Array.from({ length: PAGE_LIMIT }, () => w.page('/v1/apps/chat/api/counters/c1', w.key.secret));
      const ids: string[] = [];
      for (let i = 0; i < PAGE_LIMIT; i += 1) ids.push((await agent.call()).id);
      const ninth = await w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      expect(ninth.status).toBe(429);
      expect(ninth.headers.get('retry-after')).toBe('15');
      expect(await ninth.json()).toEqual({
        code: 'busy',
        message: 'this page has 8 calls in flight already',
        retryable: true,
        retryAfterMs: CALL_MS,
      });
      const elsewhere = w.page('/v1/apps/chat/api/counters/c1', w.issue('ana').secret);
      const sent = await agent.call();
      await agent.post(sent.id, { status: 200, body: COUNTER });
      expect((await elsewhere).status).toBe(200);
      agent.close();
      await Promise.all(held);
      expect(ids).toHaveLength(PAGE_LIMIT);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('is 32 calls at once for an application, and the thirty-third is busy whichever page it is of', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pages = ['ana', 'bea', 'cy', 'dee'].map((user) => w.issue(user).secret);
      const held = pages.flatMap((secret) =>
        Array.from({ length: PAGE_LIMIT }, () => w.page('/v1/apps/chat/api/counters/c1', secret)),
      );
      for (let i = 0; i < APP_LIMIT; i += 1) await agent.call();
      const last = await w.page('/v1/apps/chat/api/counters/c1', w.issue('eve').secret);
      expect(await failureOf(last)).toEqual({
        status: 429,
        body: {
          code: 'busy',
          message: 'this application has 32 calls in flight already',
          retryable: true,
          retryAfterMs: CALL_MS,
        },
      });
      agent.close();
      await Promise.all(held);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('the ways a call ends', () => {
  it('is 504 timeout at 15,000 ms, and the agent is told api_cancel and its late answer is 404', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      w.fire();
      expect(await failureOf(await pending)).toEqual({
        status: 504,
        body: { code: 'timeout', message: 'the agent did not answer within 15000 ms', retryable: true },
      });
      expect(await agent.next()).toEqual({ type: 'api_cancel', id: sent.id });
      const late = await agent.post(sent.id, { status: 200, body: COUNTER });
      expect(late.status).toBe(404);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('is cancelled to the agent when the page hangs up, and nothing is left', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const hangUp = new AbortController();
      const pending = w
        .page('/v1/apps/chat/api/counters/c1', w.key.secret, { signal: hangUp.signal })
        .catch((error: unknown) => error);
      const sent = await agent.call();
      hangUp.abort();
      await pending;
      expect(await agent.next()).toEqual({ type: 'api_cancel', id: sent.id });
      expect((await agent.post(sent.id, { status: 200, body: COUNTER })).status).toBe(404);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('is answered agent_left at once when the agent leaves', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      await agent.call();
      agent.close();
      expect(await failureOf(await pending)).toEqual({
        status: 503,
        body: { code: 'agent_left', message: 'the agent left before it answered', retryable: true },
      });
      await expectNothingLeft(w);
      expect(w.calls.counts()).toEqual({ agents: 0, calls: 0, asks: 0 });
    } finally {
      await w.close();
    }
  });

  it('is answered 401 unauthenticated and cancelled to the agent when its key ends meanwhile', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      w.keys.end(w.key.key.id);
      const ended = await pending;
      // The same 401 as the guard's own, with its challenge.
      expect(ended.headers.get('www-authenticate')).toBe('Bearer');
      expect(await failureOf(ended)).toEqual({
        status: 401,
        body: { code: 'unauthenticated', message: 'the key ended', retryable: false },
      });
      expect(await agent.next()).toEqual({ type: 'api_cancel', id: sent.id });
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('is sent nothing and answered nothing when the page has gone by the time it would be sent, whatever it was sent', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const request = Object.assign(new PassThrough(), { method: 'GET', headers: {} });
      request.end();
      const written: unknown[] = [];
      const response = Object.assign(new EventEmitter(), {
        destroyed: true,
        writeHead: (...args: unknown[]) => written.push(args),
        end: (...args: unknown[]) => written.push(args),
      });
      await serveApiCall(w.route, request as unknown as IncomingMessage, response as unknown as ServerResponse, {
        slug: 'chat',
        rest: '/counters/c1',
        search: new URLSearchParams(),
        caller: { kind: 'control' },
        user: LOGIN_USER,
      });
      expect(written).toEqual([]);
      expect(w.calls.counts().calls).toBe(0);
      expect(response.listenerCount('close')).toBe(0);
      expect(
        w.h.logger.entries.filter((entry) => entry.event === 'api.call').map((entry) => entry.fields['status']),
      ).toEqual([499]);
      agent.close();
    } finally {
      await w.close();
    }
  });

  it('is answered not_running and cancelled to the agent when the daemon stops', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      w.calls.stop();
      // 503, as a call that comes after the stop is answered too (finding 9).
      expect(await failureOf(await pending)).toEqual({
        status: 503,
        body: { code: 'not_running', message: 'the daemon is stopping', retryable: false },
      });
      expect(await agent.next()).toEqual({ type: 'api_cancel', id: sent.id });
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe("an agent's answer, over the wire", () => {
  it('is 404 and changes nothing for another agent, for a second answer and for a late one, the same body for each', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      // Another agent of the team: it serves no API, so it is sent no call and holds none.
      await w.open(OTHER_AGENT_TOKEN, 'helper-1');
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      const stranger = await agent.post(sent.id, { status: 200, body: { other: 'agent' } }, OTHER_AGENT_TOKEN);
      const strangerBody = await stranger.text();
      expect(stranger.status).toBe(404);
      expect(w.calls.counts().calls).toBe(1);
      const first = await agent.post(sent.id, { status: 200, body: COUNTER });
      expect(first.status).toBe(200);
      expect(await failureOf(await pending)).toEqual({ status: 200, body: COUNTER });
      const second = await agent.post(sent.id, { status: 200, body: { second: 'answer' } });
      expect(second.status).toBe(404);
      expect(await second.text()).toBe(strangerBody);
      const never = await agent.post('f'.repeat(32), { status: 200, body: {} });
      expect([never.status, await never.text()]).toEqual([404, strangerBody]);
      const badId = await agent.post('not%20an%20id', { status: 200, body: {} });
      expect([badId.status, await badId.text()]).toEqual([404, strangerBody]);
    } finally {
      await w.close();
    }
  });

  it('is too_large to the page when its body holds 65,537 bytes, and passes at 65,536', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const bodyOf = (bytes: number): unknown => ({ note: 'x'.repeat(bytes - '{"note":""}'.length) });
      const fits = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      await agent.post((await agent.call()).id, { status: 200, body: bodyOf(65_536) });
      expect((await fits).status).toBe(200);
      const over = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const posted = await agent.post((await agent.call()).id, { status: 200, body: bodyOf(65_537) });
      expect(posted.status).toBe(400);
      expect(await failureOf(await over)).toEqual({
        status: 413,
        body: {
          code: 'too_large',
          message: 'the answer holds 65537 bytes, more than the 65536 an answer may hold',
          retryable: false,
        },
      });
    } finally {
      await w.close();
    }
  });

  it('is read within its cap: a body far past it ends the call too_large and is refused 413', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      const posted = await fetch(`${w.h.base}/agent/v1/api/${sent.id}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AGENT_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 200, body: { note: 'x'.repeat(200_000) } }),
      });
      expect(posted.status).toBe(413);
      expect(((await failureOf(await pending)).body as { code: string }).code).toBe('too_large');
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('ends the call api_failed when what it posts is no JSON, and is refused 400', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      const posted = await fetch(`${w.h.base}/agent/v1/api/${sent.id}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AGENT_TOKEN}`, 'content-type': 'application/json' },
        body: '{"status":',
      });
      expect(posted.status).toBe(400);
      expect(((await failureOf(await pending)).body as { code: string }).code).toBe('api_failed');
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('design 5.11 on every answer of the API path (R17)', () => {
  it('is unauthenticated 401, with its challenge, for a request with no key and for one with a wrong key', async () => {
    const w = await world();
    try {
      for (const bearer of [undefined, WRONG]) {
        const answer = await w.page('/v1/apps/chat/api/counters', bearer);
        expect(await failureOf(answer)).toEqual({
          status: 401,
          body: {
            code: 'unauthenticated',
            message:
              bearer === undefined
                ? 'missing control credential; the CLI reads it from daemon.json'
                : 'invalid control credential',
            retryable: false,
          },
        });
        expect(answer.headers.get('www-authenticate')).toBe('Bearer');
      }
    } finally {
      await w.close();
    }
  });

  it('is forbidden 403 for the key of another application, and for a method no operation can have: unknown_operation', async () => {
    const w = await world();
    try {
      await w.serve();
      expect(await failureOf(await w.page('/v1/apps/chat/api/counters', MAIN, { method: 'PUT', body: '{}' }))).toEqual({
        status: 404,
        body: { code: 'unknown_operation', message: 'no operation answers this method', retryable: false },
      });
      expect(
        (await failureOf(await w.page('/v1/apps/chat/api/counters', w.key.secret, { method: 'HEAD' }))).status,
      ).toBe(403);
    } finally {
      await w.close();
    }
  });

  it('is not_running 503 while the daemon is stopping, and an unexpected failure is the id alone, logged with it', async () => {
    let stopping = false;
    const w = await world({ overrides: { stopping: () => stopping } });
    try {
      stopping = true;
      expect(await failureOf(await w.page('/v1/apps/chat/api/counters', w.key.secret))).toEqual({
        status: 503,
        body: { code: 'not_running', message: 'the daemon is stopping', retryable: false },
      });
    } finally {
      await w.close();
    }
    const failing = await world({
      overrides: {
        apps: {
          file: () => undefined,
          get: () => {
            throw new Error('the application list failed: secret detail');
          },
        },
      },
    });
    try {
      const answer = await failureOf(await failing.page('/v1/apps/chat/api/counters', MAIN));
      const body = answer.body as { code: string; message: string; retryable: boolean };
      expect([answer.status, body.code, body.retryable]).toEqual([500, 'api_failed', false]);
      const id = /^the call failed unexpectedly; its id is ([0-9a-f]{16})$/.exec(body.message)?.[1];
      expect(id).toBeDefined();
      expect(JSON.stringify(body)).not.toContain('secret detail');
      const logged = failing.h.logger.entries.filter((entry) => entry.event === 'http.handler_failed');
      expect(logged.map((entry) => [entry.fields['url'], entry.fields['failure']])).toEqual([
        ['/v1/apps/chat/api/*', id],
      ]);
    } finally {
      await failing.close();
    }
  });
});

describe('the line a call logs', () => {
  it('holds the application, the operation, the status, the time and the sizes, and no value of the call', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const body = { name: SECRET_NAME };
      // A method no operation of this path answers names no operation, and the line says so.
      const pending = w.page(`/v1/apps/chat/api/counters/${SECRET_ID}?x=${SECRET_QUERY}`, w.key.secret, json(body));
      expect((await failureOf(await pending)).status).toBe(404);
      const created = w.page('/v1/apps/chat/api/counters', w.key.secret, json(body));
      const sent = await agent.call();
      const answer = JSON.stringify({ ...COUNTER, name: SECRET_NAME });
      await agent.post(sent.id, { status: 200, body: JSON.parse(answer) as unknown });
      expect((await created).status).toBe(200);
      const lines = w.h.logger.entries.filter((entry) => entry.event === 'api.call');
      expect(lines.map((entry) => [entry.level, entry.fields])).toEqual([
        [
          'info',
          {
            application: 'chat',
            operation: null,
            status: 404,
            ms: expect.any(Number) as unknown,
            requestBytes: 0,
            responseBytes: expect.any(Number) as unknown,
          },
        ],
        [
          'info',
          {
            application: 'chat',
            operation: 'createCounter',
            status: 200,
            ms: expect.any(Number) as unknown,
            requestBytes: Buffer.byteLength(JSON.stringify(body)),
            responseBytes: Buffer.byteLength(answer),
          },
        ],
      ]);
      const everything = JSON.stringify([w.h.logger.entries, w.callsLog.entries]);
      for (const value of [SECRET_NAME, SECRET_QUERY, SECRET_ID, w.key.secret, MAIN, RELAY])
        expect(everything).not.toContain(value);
    } finally {
      await w.close();
    }
  });
});

describe('who is sent a call', () => {
  it('is only the member the application names: an agent of another member, another channel, or an application with no API is sent none', async () => {
    const w = await world({ heartbeatMs: 20 });
    try {
      for (const [token, handle, channel] of [
        [AGENT_TOKEN, 'helper-1', 'app-chat'],
        [OTHER_AGENT_TOKEN, 'chat-1', 'app-other'],
      ] as const) {
        const agent = await w.open(token, handle, channel);
        expect((await agent.next())?.type).toBe('welcome');
        // The next thing it is sent is a heartbeat: no call, and the registry holds nothing of it.
        expect((await agent.next())?.type).toBe('heartbeat');
        expect(w.calls.counts()).toEqual({ agents: 0, calls: 0, asks: 0 });
        agent.close();
      }
    } finally {
      await w.close();
    }
  });

  it('is told, as every launch is, by the launch stream: a document that is not served fails it as api_invalid, and a good one lets it be whole', async () => {
    const w = await world();
    try {
      const events: LaunchEvent[] = [];
      const logger = new RecordingLogger();
      const supervisor = {
        launchTeam: async (_team: string, _channel: Channel, sink: Parameters<AgentSupervisor['launchTeam']>[2]) => {
          const agent = { handle: 'chat-1', channel: 'app-chat', recipe: { id: 'chat' }, image: { name: 'chat' } };
          sink.member('chat', 'chat');
          const gate = sink.joined?.(agent as never);
          // As the supervisor's rollback fails a team's launch: the member's own failure is the cause of the team's
          // (`TeamLaunchFailed`), never thrown bare.
          if (gate !== undefined)
            await gate.catch((error: unknown) => {
              throw new TeamLaunchFailed('chat_team', 'chat', error);
            });
          sink.launched(agent as never);
          sink.teamLaunched([agent as never]);
          return [];
        },
      } as unknown as AgentSupervisor;
      const channel = { name: 'app-chat' } as Channel;
      // A document of another major: the launch fails with api_version, said where its other failures are.
      const stale = await w.open(AGENT_TOKEN);
      await stale.post((await stale.call()).id, { status: 200, body: counterDocument(2) });
      expect(
        await streamTeamLaunch(
          { supervisor, logger, apiCalls: w.calls },
          channel,
          'chat_team',
          (e) => events.push(e),
          {},
        ),
      ).toBe(false);
      expect(events.map((e) => e.type)).toEqual(['member', 'error']);
      expect(events[1]).toEqual({
        type: 'error',
        reason: 'api_version',
        detail:
          'team chat_team: member "chat" did not start: the application chat: its manifest names API major 1 and its agent serves major 2',
      });
      // One error line for the one failure, the registry's, that names the application and says why (finding 11); the
      // launch, failed as the supervisor fails it, tells its caller and logs nothing more of it.
      expect(logger.entries).toEqual([]);
      expect(w.callsLog.entries.map((entry) => [entry.level, entry.event, entry.fields['application']])).toEqual([
        ['error', 'api.document_refused', 'chat'],
      ]);
      stale.close();
      await vi.waitFor(() => {
        expect(w.calls.counts().agents).toBe(0);
      });
      // A good document: whole.
      events.length = 0;
      const good = await w.serve(OTHER_AGENT_TOKEN);
      expect(
        await streamTeamLaunch(
          { supervisor, logger, apiCalls: w.calls },
          channel,
          'chat_team',
          (e) => events.push(e),
          {},
        ),
      ).toBe(true);
      expect(events.map((e) => e.type)).toEqual(['member', 'launched', 'team_launched']);
      good.close();
    } finally {
      await w.close();
    }
  });

  it('logs the launch.failed line it always did for a failure that is no API refusal, as a team fails with it, and tells its caller', async () => {
    const w = await world();
    try {
      const events: LaunchEvent[] = [];
      const logger = new RecordingLogger();
      const cause = new Error('the container exited');
      const supervisor = {
        launchTeam: () => Promise.reject(new TeamLaunchFailed('chat_team', 'chat', cause)),
      } as unknown as AgentSupervisor;
      expect(
        await streamTeamLaunch(
          { supervisor, logger, apiCalls: w.calls },
          { name: 'app-chat' } as Channel,
          'chat_team',
          (e) => events.push(e),
          {},
        ),
      ).toBe(false);
      expect(events.map((e) => e.type)).toEqual(['error']);
      expect(logger.entries.map((entry) => [entry.level, entry.event, entry.fields['channel']])).toEqual([
        ['error', 'launch.failed', 'app-chat'],
      ]);
      expect(w.callsLog.entries).toEqual([]);
    } finally {
      await w.close();
    }
  });
});

describe('the listeners of a call (finding 10)', () => {
  it('is one on its own signal while it waits, one on the page and one on its key, and none on any once it ends', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const signals: AbortSignal[] = [];
      const route: ApiRouteProps = {
        ...w.route,
        apiCalls: {
          serving: (slug) => w.calls.serving(slug),
          documentDecided: (slug, signal, page) => w.calls.documentDecided(slug, signal, page),
          now: () => w.calls.now(),
          timer: (ms, run) => w.calls.timer(ms, run),
          request: (call, signal) => {
            signals.push(signal);
            return w.calls.request(call, signal);
          },
        },
      };
      const request = Object.assign(new PassThrough(), { method: 'GET', headers: {} });
      request.end();
      const written: unknown[] = [];
      const response = Object.assign(new EventEmitter(), {
        destroyed: false,
        writeHead: (...args: unknown[]) => written.push(args),
        end: (...args: unknown[]) => written.push(args),
      });
      expect(w.listeners()).toBe(0);
      const done = serveApiCall(route, request as unknown as IncomingMessage, response as unknown as ServerResponse, {
        slug: 'chat',
        rest: '/counters/c1',
        search: new URLSearchParams(),
        caller: { kind: 'app', key: w.key.key },
        user: 'olga',
      });
      const sent = await agent.call();
      const signal = present(signals[0], "the call's own signal");
      expect(signals).toHaveLength(1);
      expect(getEventListeners(signal, 'abort')).toHaveLength(1);
      expect(response.listenerCount('close')).toBe(1);
      expect(w.listeners()).toBe(1);
      await agent.post(sent.id, { status: 200, body: COUNTER });
      await done;
      expect(written).toHaveLength(2);
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
      expect(response.listenerCount('close')).toBe(0);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('a call whose body is still arriving (findings 1, 5, 6)', () => {
  const PARTIAL = '{"name":"be';
  const REST = 'ans"}';

  /** The next call the agent is sent is the one made now: so nothing of the call cut short was ever sent to it. */
  async function expectNextCallIs(w: World, agent: Agent, secret: string): Promise<void> {
    const next = w.page('/v1/apps/chat/api/counters/c9', secret);
    const sent = await agent.call();
    expect([sent.operation, sent.params]).toEqual(['getCounter', { id: 'c9' }]);
    await agent.post(sent.id, { status: 200, body: COUNTER });
    expect((await next).status).toBe(200);
  }

  it('is never sent when its key ends while its body arrives: the page is 401, the agent is sent nothing, nothing is left', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const post = slowPost(w, '/v1/apps/chat/api/counters', w.key.secret, PARTIAL);
      // The route has begun to read the body once it listens for its key's end.
      await vi.waitFor(() => {
        expect(w.listeners()).toBe(1);
      });
      w.keys.end(w.key.key.id);
      const answered = await post.response;
      expect(answered.status).toBe(401);
      expect(answered.headers['www-authenticate']).toBe('Bearer');
      expect(answered.body).toEqual({ code: 'unauthenticated', message: 'the key ended', retryable: false });
      // What was left of the body comes to a server that has answered, and makes no call of it.
      post.finish(REST);
      await expectNextCallIs(w, agent, w.issue('olga').secret);
      await expectNothingLeft(w);
      expect(callStatuses(w)).toEqual([401, 200]);
    } finally {
      await w.close();
    }
  });

  it('is never sent when its page hangs up while its body arrives: the line says 499, the agent is sent nothing, nothing is left', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const post = slowPost(w, '/v1/apps/chat/api/counters', w.key.secret, PARTIAL);
      await vi.waitFor(() => {
        expect(w.listeners()).toBe(1);
      });
      post.hangUp();
      await vi.waitFor(() => {
        expect(callStatuses(w)).toEqual([499]);
      });
      await expectNextCallIs(w, agent, w.key.secret);
      await expectNothingLeft(w);
      expect(callStatuses(w)).toEqual([499, 200]);
    } finally {
      await w.close();
    }
  });

  it('is answered timeout when its body has not arrived within 15,000 ms of its start, and is never sent', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const post = slowPost(w, '/v1/apps/chat/api/counters', w.key.secret, PARTIAL);
      await vi.waitFor(() => {
        expect(w.waiting()).toBe(1);
      });
      expect(w.timers.filter((each) => !each.cancelled && !each.ran).map((each) => each.ms)).toEqual([CALL_MS]);
      w.fire();
      const answered = await post.response;
      expect(answered.status).toBe(504);
      expect(answered.body).toEqual({
        code: 'timeout',
        message: 'the request body did not arrive within 15000 ms',
        retryable: true,
      });
      post.finish(REST);
      await expectNextCallIs(w, agent, w.key.secret);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("is held to its own 15,000 ms once its body is in, and the body's deadline is gone by then", async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const post = slowPost(w, '/v1/apps/chat/api/counters', w.key.secret, PARTIAL);
      await vi.waitFor(() => {
        expect(w.waiting()).toBe(1);
      });
      post.finish(REST);
      const sent = await agent.call();
      expect(sent.operation).toBe('createCounter');
      // The deadline of the body was taken back with its end: the one timer left is the call's own.
      expect(w.waiting()).toBe(1);
      w.fire();
      const answered = await post.response;
      expect(answered.status).toBe(504);
      expect(answered.body).toEqual({
        code: 'timeout',
        message: 'the agent did not answer within 15000 ms',
        retryable: true,
      });
      expect(await agent.next()).toEqual({ type: 'api_cancel', id: sent.id });
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('is answered not_running, to be tried again, when its agent leaves while its body arrives and its team still runs', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const post = slowPost(w, '/v1/apps/chat/api/counters', w.key.secret, PARTIAL);
      await vi.waitFor(() => {
        expect(w.waiting()).toBe(1);
      });
      agent.close();
      await vi.waitFor(() => {
        expect(w.calls.counts().agents).toBe(0);
      });
      w.team.runs = true;
      post.finish(REST);
      const answered = await post.response;
      expect(answered.status).toBe(409);
      expect(answered.body).toEqual({
        code: 'not_running',
        message: "the application chat's agent is not serving its API yet",
        retryable: true,
      });
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('is not sent to the agent a restart replaced while its body arrived: not_running, to be tried again, and the call never reaches either agent', async () => {
    const w = await world();
    try {
      const first = await w.serve();
      const post = slowPost(w, '/v1/apps/chat/api/counters', w.key.secret, PARTIAL);
      await vi.waitFor(() => {
        expect(w.waiting()).toBe(1);
      });
      // The daemon's own restart, under the handle the old agent had, describes its API while the body is still arriving.
      const second = await w.serve(OTHER_AGENT_TOKEN);
      post.finish(REST);
      const answered = await post.response;
      expect(answered.status).toBe(409);
      expect(answered.body).toEqual({
        code: 'not_running',
        message: "the application chat's agent was replaced; the call is to be tried again",
        retryable: true,
      });
      expect(w.calls.counts()).toEqual({ agents: 2, calls: 0, asks: 0 });
      await expectNothingLeft(w);
      // Tried again, it is found afresh and sent to the new agent, the first call of that agent.
      await expectNextCallIs(w, second, w.key.secret);
      first.close();
    } finally {
      await w.close();
    }
  });
});

describe('a value nested too deep (finding 2)', () => {
  const DEEP = 30_000;
  const arrays = (levels: number): string => `${'['.repeat(levels)}${']'.repeat(levels)}`;

  it("is refused at once as the container's answer: the agent is told 400, the page api_failed with an id, and nothing waits", async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      const text = `{"status":200,"body":${arrays(DEEP)}}`;
      expect(Buffer.byteLength(text)).toBeLessThan(65_536);
      expect((await agent.postText(sent.id, text)).status).toBe(400);
      const answer = await failureOf(await pending);
      expect(answer.status).toBe(502);
      expect(answer.body).toMatchObject({ code: 'api_failed', retryable: false });
      expect(w.callsLog.entries.find((entry) => entry.event === 'api.answer_refused')?.fields['reason']).toBe(
        'the body is nested deeper than 32 levels',
      );
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('fails the launch as api_invalid for a document nested that deep: the agent is told 400, and the launch is told why', async () => {
    const w = await world();
    try {
      const agent = await w.open();
      const ask = await agent.call();
      expect((await agent.postText(ask.id, `{"status":200,"body":${arrays(DEEP)}}`)).status).toBe(400);
      const error: unknown = await present(w.calls.joined('app-chat', 'chat-1'), 'the launch gate').catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(ApiLaunchRefused);
      expect(error).toMatchObject({
        reason: 'api_invalid',
        message: 'the application chat: its API document is nested deeper than 32 levels',
      });
      expect(w.waiting()).toBe(0);
      expect(w.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
    } finally {
      await w.close();
    }
  });

  it("is a bad request when a page's body is nested 16,000 deep, in arrays or in objects: nothing recurses and nothing reaches the agent", async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const inArrays = arrays(16_000);
      const inObjects = `${'{"a":'.repeat(5_000)}0${'}'.repeat(5_000)}`;
      expect(Buffer.byteLength(inArrays)).toBeLessThanOrEqual(BODY_MAX);
      expect(Buffer.byteLength(inObjects)).toBeLessThanOrEqual(BODY_MAX);
      for (const [text, message] of [
        [inArrays, '/: must be an object'],
        [inObjects, '/a: unknown field'],
      ] as const) {
        const answer = await failureOf(
          await w.page('/v1/apps/chat/api/counters', w.key.secret, { method: 'POST', body: text }),
        );
        expect(answer).toEqual({ status: 400, body: { code: 'bad_request', message, retryable: false } });
      }
      const next = w.page('/v1/apps/chat/api/counters/c9', w.key.secret);
      const sent = await agent.call();
      expect(sent.operation).toBe('getCounter');
      await agent.post(sent.id, { status: 200, body: COUNTER });
      expect((await next).status).toBe(200);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('the one agent that serves an application (R33, R35)', () => {
  it('refuses a second agent under another handle: its stream ends after its welcome, it is never asked for a document, and the first serves on', async () => {
    const disconnect = vi.fn();
    const w = await world({ supervisor: { disconnect } });
    try {
      const first = await w.serve();
      const second = await w.open(OTHER_AGENT_TOKEN, 'chat-2');
      expect((await second.next())?.type).toBe('welcome');
      expect(await second.next()).toBeUndefined();
      // It leaves its channel as any agent whose stream closed does.
      await vi.waitFor(() => {
        expect(disconnect).toHaveBeenCalledWith(OTHER_AGENT_TOKEN);
      });
      expect(w.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
      expect(w.callsLog.entries.map((entry) => [entry.level, entry.event, entry.fields['handle']])).toContainEqual([
        'warn',
        'api.attach_refused',
        'chat-2',
      ]);
      // The call goes to the first, and the refused agent can answer nothing.
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await first.call();
      expect((await second.post(sent.id, { status: 200, body: COUNTER })).status).toBe(404);
      await first.post(sent.id, { status: 200, body: COUNTER });
      expect((await pending).status).toBe(200);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('serves a replacement: once the old agent has left the channel, an agent of any handle takes the application', async () => {
    const w = await world();
    try {
      const first = await w.serve();
      first.close();
      await vi.waitFor(() => {
        expect(w.calls.counts().agents).toBe(0);
      });
      // Its stream's close left the channel: chat-1 is no member, and nothing of its member is there.
      expect(w.team.handles).toEqual([]);
      const second = await w.open(OTHER_AGENT_TOKEN, 'chat-2');
      const ask = await second.call();
      expect(ask.operation).toBe('openapi');
      expect((await second.post(ask.id, { status: 200, body: counterDocument() })).status).toBe(200);
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await second.call();
      await second.post(sent.id, { status: 200, body: COUNTER });
      expect((await pending).status).toBe(200);
      second.close();
    } finally {
      await w.close();
    }
  });

  it("keeps the application for the daemon's restart of it in the gap: a newcomer under another handle is refused while the old handle is suspended on the channel, and the restart is accepted (R35)", async () => {
    const w = await world();
    try {
      const first = await w.serve();
      // Its restart is under way: its stream's close suspends it on the channel, as the supervisor does.
      w.team.restarting.add('chat-1');
      w.team.runs = true;
      first.close();
      await vi.waitFor(() => {
        expect(w.calls.counts().agents).toBe(0);
      });
      expect(w.team.handles).toEqual(['chat-1']);
      // Another agent joins in the gap, under the next number: its stream ends after its welcome, and nothing asks it.
      const newcomer = await w.open(OTHER_AGENT_TOKEN, 'chat-2');
      expect((await newcomer.next())?.type).toBe('welcome');
      expect(await newcomer.next()).toBeUndefined();
      await vi.waitFor(() => {
        expect(w.team.handles).toEqual(['chat-1']);
      });
      expect(w.calls.counts()).toEqual({ agents: 0, calls: 0, asks: 0 });
      // A call in the gap is told to be tried again, and nobody is sent it.
      const gap = await failureOf(await w.page('/v1/apps/chat/api/counters/c1', w.key.secret));
      expect(gap).toEqual({
        status: 409,
        body: {
          code: 'not_running',
          message: "the application chat's agent is not serving its API yet",
          retryable: true,
        },
      });
      // The restart rejoins the handle it had: accepted, asked for its document, and it serves.
      const restart = await w.serve(RESTART_TOKEN);
      const pending = w.page('/v1/apps/chat/api/counters/c2', w.key.secret);
      const sent = await restart.call();
      expect(sent.params).toEqual({ id: 'c2' });
      expect((await newcomer.post(sent.id, { status: 200, body: COUNTER }, OTHER_AGENT_TOKEN)).status).toBe(404);
      await restart.post(sent.id, { status: 200, body: COUNTER });
      expect((await pending).status).toBe(200);
      restart.close();
    } finally {
      await w.close();
    }
  });

  it('is never refused for an old stream that has not closed yet: after a stop, a launch under another number takes the application, and the old agent answers nothing it is sent (R35)', async () => {
    const w = await world();
    try {
      const first = await w.serve();
      // The stop took chat-1 off the channel; its stream is not seen to close yet. The launch joins chat-2.
      w.team.handles = [];
      const second = await w.open(OTHER_AGENT_TOKEN, 'chat-2');
      const ask = await second.call();
      expect(ask.operation).toBe('openapi');
      expect((await second.post(ask.id, { status: 200, body: counterDocument() })).status).toBe(200);
      expect(w.calls.counts()).toEqual({ agents: 2, calls: 0, asks: 0 });
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await second.call();
      expect(sent.params).toEqual({ id: 'c1' });
      // The old agent was sent none: it cannot answer the id, and the call is in nobody's hands but the new one's.
      expect((await first.post(sent.id, { status: 200, body: COUNTER }, AGENT_TOKEN)).status).toBe(404);
      await second.post(sent.id, { status: 200, body: COUNTER });
      expect((await pending).status).toBe(200);
      // The old stream closes at last, and takes nothing of the new agent's.
      first.close();
      await vi.waitFor(() => {
        expect(w.calls.counts().agents).toBe(1);
      });
      expect(w.calls.serving('chat')).toMatchObject({ token: OTHER_AGENT_TOKEN });
      second.close();
    } finally {
      await w.close();
    }
  });

  it("serves the daemon's own restart under the old handle before its old stream is seen to close, and the old one closing takes nothing of the new one's", async () => {
    const w = await world();
    try {
      const first = await w.serve();
      const second = await w.serve(OTHER_AGENT_TOKEN);
      expect(w.calls.counts().agents).toBe(2);
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await second.call();
      await second.post(sent.id, { status: 200, body: COUNTER });
      expect((await pending).status).toBe(200);
      first.close();
      await vi.waitFor(() => {
        expect(w.calls.counts().agents).toBe(1);
      });
      expect(w.calls.joined('app-chat', 'chat-1')).toBeDefined();
      const again = w.page('/v1/apps/chat/api/counters/c2', w.key.secret);
      const next = await second.call();
      expect(next.params).toEqual({ id: 'c2' });
      await second.post(next.id, { status: 200, body: COUNTER });
      expect((await again).status).toBe(200);
      second.close();
    } finally {
      await w.close();
    }
  });
});

describe("the daemon's own /openapi.json (R34)", () => {
  it('answers a spelling of it that only decodes to it as no operation, and never sends it to the agent', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      for (const path of ['/openapi%2Ejson', '/openapi%2ejson', '/%6Fpenapi.json', '/openapi.js%6Fn']) {
        expect(await failureOf(await w.page(`/v1/apps/chat/api${path}`, w.key.secret))).toEqual({
          status: 404,
          body: {
            code: 'unknown_operation',
            message: 'no operation of this application answers this request',
            retryable: false,
          },
        });
      }
      const next = w.page('/v1/apps/chat/api/counters/c9', w.key.secret);
      const sent = await agent.call();
      expect(sent.operation).toBe('getCounter');
      await agent.post(sent.id, { status: 200, body: COUNTER });
      expect((await next).status).toBe(200);
    } finally {
      await w.close();
    }
  });

  it('fails the launch as api_invalid for a document whose GET of one parameter segment could match it', async () => {
    const w = await world();
    try {
      const agent = await w.open();
      const ask = await agent.call();
      const any = {
        openapi: '3.2.0',
        info: { title: 'Any', version: '1.0.0' },
        paths: {
          '/{x}': {
            get: {
              operationId: 'readAny',
              summary: 'Reads anything.',
              parameters: [
                { name: 'x', in: 'path', required: true, schema: { type: 'string', minLength: 1, maxLength: 64 } },
              ],
              responses: { '200': { description: 'Done.' } },
            },
          },
        },
      };
      expect((await agent.post(ask.id, { status: 200, body: any })).status).toBe(400);
      const error: unknown = await present(w.calls.joined('app-chat', 'chat-1'), 'the launch gate').catch(
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({
        reason: 'api_invalid',
        message:
          'the application chat: its API document is invalid: /paths/~1{x}/get: could match /openapi.json, which the daemon answers itself',
      });
    } finally {
      await w.close();
    }
  });
});

describe('the line a call logs, for an application no caller may name (finding 7)', () => {
  it('names a slug that is none as <slug>, as the server does its paths, and one that is one as itself', async () => {
    const w = await world();
    try {
      await w.serve();
      expect((await w.page('/v1/apps/Evil.Name%20x/api/counters', MAIN)).status).toBe(404);
      expect((await w.page('/v1/apps/other/api/counters', MAIN)).status).toBe(404);
      const lines = w.h.logger.entries.filter((entry) => entry.event === 'api.call');
      expect(lines.map((entry) => [entry.fields['application'], entry.fields['status']])).toEqual([
        ['<slug>', 404],
        ['other', 404],
      ]);
      expect(JSON.stringify(w.h.logger.entries)).not.toContain('Evil');
    } finally {
      await w.close();
    }
  });
});

describe('the header asha-failure (R40)', () => {
  /** A response's status and its mark: `'1'` on an answer the daemon wrote as a failure, none on any other. */
  const marked = (response: Response): readonly [number, string | null] => [
    response.status,
    response.headers.get('asha-failure'),
  ];

  it('is on every failure the daemon answers itself, whichever of them, and the 401 still has its challenge', async () => {
    let stopping = false;
    const w = await world({ overrides: { stopping: () => stopping } });
    try {
      // The guard: no key, a wrong key, the key of another application's path.
      const none = await w.page('/v1/apps/chat/api/counters', undefined);
      expect(marked(none)).toEqual([401, '1']);
      expect(none.headers.get('www-authenticate')).toBe('Bearer');
      expect(marked(await w.page('/v1/apps/chat/api/counters', WRONG))).toEqual([401, '1']);
      expect(marked(await w.page('/v1/apps/other/api/counters', w.key.secret))).toEqual([403, '1']);
      expect(marked(await w.page('/v1/apps/chat/api/counters', w.key.secret, { method: 'HEAD' }))).toEqual([403, '1']);
      // The application, the running team, the size.
      expect(marked(await w.page('/v1/apps/ghost/api/counters', MAIN))).toEqual([404, '1']);
      expect(marked(await w.page('/v1/apps/other/api/counters', MAIN))).toEqual([404, '1']);
      expect(marked(await w.page('/v1/apps/chat/api/counters', w.key.secret))).toEqual([409, '1']);
      const big = JSON.stringify({ name: 'x'.repeat(BODY_MAX) });
      expect(marked(await w.page('/v1/apps/chat/api/counters', w.key.secret, { method: 'POST', body: big }))).toEqual([
        413,
        '1',
      ]);
      const agent = await w.serve();
      // The operation, the method no operation can have, the parameters and the body.
      expect(marked(await w.page('/v1/apps/chat/api/nothing', w.key.secret))).toEqual([404, '1']);
      expect(marked(await w.page('/v1/apps/chat/api/counters', MAIN, { method: 'PUT', body: '{}' }))).toEqual([
        404,
        '1',
      ]);
      expect(marked(await w.page('/v1/apps/chat/api/counters', w.key.secret, { method: 'POST', body: '{' }))).toEqual([
        400,
        '1',
      ]);
      // The relay that states no user.
      expect(marked(await w.page('/v1/apps/chat/api/counters', RELAY))).toEqual([400, '1']);
      // The limit: the ninth call of a page, with `retry-after` where the time is known.
      const held = Array.from({ length: PAGE_LIMIT }, () => w.page('/v1/apps/chat/api/counters/c1', w.key.secret));
      await vi.waitFor(() => {
        expect(w.calls.counts().calls).toBe(PAGE_LIMIT);
      });
      expect(marked(await w.page('/v1/apps/chat/api/counters/c1', w.key.secret))).toEqual([429, '1']);
      // The agent leaving, with calls in flight.
      agent.close();
      const left = await Promise.all(held);
      expect(left.map(marked)).toEqual(Array.from({ length: PAGE_LIMIT }, () => [503, '1']));
      // The daemon stopping.
      stopping = true;
      expect(marked(await w.page('/v1/apps/chat/api/counters', w.key.secret))).toEqual([503, '1']);
    } finally {
      await w.close();
    }
  });

  it('is on the ways a call in flight ends: the 15 s timeout, the key ending, the daemon stopping, and an answer that is none', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const timedOut = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      await agent.call();
      w.fire();
      expect(marked(await timedOut)).toEqual([504, '1']);
      const ended = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      await agent.call();
      w.keys.end(w.key.key.id);
      const unauthenticated = await ended;
      expect(marked(unauthenticated)).toEqual([401, '1']);
      expect(unauthenticated.headers.get('www-authenticate')).toBe('Bearer');
      const again = w.issue('mona');
      const unanswered = w.page('/v1/apps/chat/api/counters/c1', again.secret);
      const sent = await agent.call();
      expect((await agent.post(sent.id, { status: 600, body: COUNTER })).status).toBe(400);
      expect(marked(await unanswered)).toEqual([502, '1']);
      const stopped = w.page('/v1/apps/chat/api/counters/c1', again.secret);
      await agent.call();
      w.calls.stop();
      expect(marked(await stopped)).toEqual([503, '1']);
    } finally {
      await w.close();
    }
  });

  it('is on an unexpected failure, which is the page’s api_failed 500 with an id alone', async () => {
    const failing = await world({
      overrides: {
        apps: {
          file: () => undefined,
          get: () => {
            throw new Error('the application list failed: secret detail');
          },
        },
      },
    });
    try {
      expect(marked(await failing.page('/v1/apps/chat/api/counters', MAIN))).toEqual([500, '1']);
    } finally {
      await failing.close();
    }
  });

  it('is on none of the container’s answers, whatever their status, a 401 and a 403 and a 500 among them, nor on a success', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const failure = { code: 'unauthenticated', message: 'the application’s own', retryable: false };
      const answers: readonly (readonly [number, unknown])[] = [
        [200, COUNTER],
        [404, { code: 'no_such_counter', message: 'there is no such counter', retryable: false }],
        [401, failure],
        [403, { ...failure, code: 'forbidden' }],
        [500, { code: 'api_failed', message: 'the application failed', retryable: false }],
        [204, undefined],
      ];
      const seen: (readonly [number, string | null])[] = [];
      for (const [status, body] of answers) {
        const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
        const sent = await agent.call();
        await agent.post(sent.id, body === undefined ? { status } : { status, body });
        seen.push(marked(await pending));
      }
      expect(seen).toEqual(answers.map(([status]) => [status, null]));
      // The daemon's own copy of the document is a success, and is no failure either.
      expect(marked(await w.page('/v1/apps/chat/api/openapi.json', w.key.secret))).toEqual([200, null]);
      expect(w.calls.counts().calls).toBe(0);
    } finally {
      await w.close();
    }
  });
});

/** How long a test waits to be sure that something that should not happen has not: a loopback's turn, many times over. */
const QUIET_MS = 50;

describe("a call made while its agent's document is still being asked for (R163)", () => {
  /** What a promise holds a turn of the event loop later, or the marker that it holds nothing yet. */
  const NOT_YET = Symbol('not yet');
  const afterATurn = <T>(promise: Promise<T>): Promise<T | typeof NOT_YET> =>
    Promise.race([
      promise,
      new Promise<typeof NOT_YET>((resolve) =>
        setTimeout(() => {
          resolve(NOT_YET);
        }, QUIET_MS),
      ),
    ]);
  /** The agent has joined and been asked, and has not answered: the order the test builds, which no real run can be made to. */
  async function joinedNotDescribed(w: World): Promise<{ readonly agent: Agent; readonly ask: ApiCallEvent }> {
    const agent = await w.open();
    const ask = await agent.call();
    expect(ask.operation).toBe('openapi');
    return { agent, ask };
  }

  it('waits for the document, then goes to the agent as any call does, and is answered with what the agent answers', async () => {
    const w = await world();
    try {
      const { agent, ask } = await joinedNotDescribed(w);
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      // Nothing is written to the page, and the agent is sent nothing, while the document is on its way.
      expect(await afterATurn(pending)).toBe(NOT_YET);
      expect(w.calls.waitingForDocument()).toBe(1);
      expect(w.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 1 });
      expect((await agent.post(ask.id, { status: 200, body: counterDocument() })).status).toBe(200);
      const sent = await agent.call();
      expect([sent.operation, sent.params, sent.user]).toEqual(['getCounter', { id: 'c1' }, 'olga']);
      expect((await agent.post(sent.id, { status: 200, body: COUNTER })).status).toBe(200);
      expect(await failureOf(await pending)).toEqual({ status: 200, body: COUNTER });
      expect(w.calls.waitingForDocument()).toBe(0);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('is answered not_running for good when the agent’s document is refused while it waits, and is sent to no one', async () => {
    const w = await world();
    try {
      const { agent, ask } = await joinedNotDescribed(w);
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      expect(await afterATurn(pending)).toBe(NOT_YET);
      // The document is refused: the agent is told so, as it is told of any answer that cannot be used.
      expect((await agent.post(ask.id, { status: 500, body: {} })).status).toBe(400);
      expect(await failureOf(await pending)).toEqual({
        status: 409,
        body: { code: 'not_running', message: "the application chat's team is not running", retryable: false },
      });
      expect(w.calls.waitingForDocument()).toBe(0);
    } finally {
      await w.close();
    }
  });

  it('is refused at once, with no wait, by a team that is not running; and waits for nothing when no agent is being asked, though its team runs', async () => {
    const w = await world();
    try {
      const decided = vi.spyOn(w.calls, 'documentDecided');
      const stopped = await failureOf(await w.page('/v1/apps/chat/api/counters/c1', w.key.secret));
      expect(stopped).toEqual({
        status: 409,
        body: { code: 'not_running', message: "the application chat's team is not running", retryable: false },
      });
      expect(decided).not.toHaveBeenCalled();
      // To be tried again, but nothing is asked for: the wait settles at once and the answer is the one it was.
      w.team.runs = true;
      const away = await failureOf(await w.page('/v1/apps/chat/api/counters/c1', w.key.secret));
      expect(away).toEqual({
        status: 409,
        body: {
          code: 'not_running',
          message: "the application chat's agent is not serving its API yet",
          retryable: true,
        },
      });
      expect(decided).toHaveBeenCalledTimes(1);
      expect(w.calls.waitingForDocument()).toBe(0);
    } finally {
      await w.close();
    }
  });

  it('is answered not_running for good when the ask’s own 15 s pass while it waits', async () => {
    const w = await world();
    try {
      await joinedNotDescribed(w);
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      expect(await afterATurn(pending)).toBe(NOT_YET);
      w.fire();
      expect(await failureOf(await pending)).toMatchObject({
        status: 409,
        body: { code: 'not_running', retryable: false },
      });
      expect(w.calls.waitingForDocument()).toBe(0);
    } finally {
      await w.close();
    }
  });

  it('is answered as it was before there was a wait when its agent leaves while it waits: to be tried again while the team runs', async () => {
    const w = await world();
    try {
      const { agent } = await joinedNotDescribed(w);
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      expect(await afterATurn(pending)).toBe(NOT_YET);
      w.team.runs = true;
      agent.close();
      expect(await failureOf(await pending)).toEqual({
        status: 409,
        body: {
          code: 'not_running',
          message: "the application chat's agent is not serving its API yet",
          retryable: true,
        },
      });
      expect(w.calls.waitingForDocument()).toBe(0);
    } finally {
      await w.close();
    }
  });

  it('is sent nothing and nothing is left when its page hangs up while it waits: the next call is the agent’s first', async () => {
    const w = await world();
    try {
      const { agent, ask } = await joinedNotDescribed(w);
      const hangUp = new AbortController();
      const gone = w.page('/v1/apps/chat/api/counters/c1', w.key.secret, { signal: hangUp.signal });
      gone.catch(() => undefined);
      await vi.waitFor(() => {
        expect(w.calls.waitingForDocument()).toBe(1);
      });
      hangUp.abort();
      await vi.waitFor(() => {
        expect(w.calls.waitingForDocument()).toBe(0);
      });
      // Logged as a page that went, and not as the answer it would have been told.
      await vi.waitFor(() => {
        expect(callStatuses(w)).toEqual([499]);
      });
      expect((await agent.post(ask.id, { status: 200, body: counterDocument() })).status).toBe(200);
      // The call of the page that went is not sent: the next one the agent is sent is this one.
      const next = w.page('/v1/apps/chat/api/counters/c9', w.key.secret);
      const sent = await agent.call();
      expect([sent.operation, sent.params]).toEqual(['getCounter', { id: 'c9' }]);
      await agent.post(sent.id, { status: 200, body: COUNTER });
      expect((await next).status).toBe(200);
      expect(callStatuses(w)).toEqual([499, 200]);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('holds a page to its 8 calls and an application to its 32 even for calls that wait: the 9th of a page is busy at once, and the agent is sent 8', async () => {
    const w = await world();
    try {
      const { agent, ask } = await joinedNotDescribed(w);
      const path = (n: number): string => `/v1/apps/chat/api/counters/c${String(n)}`;
      const flood = Array.from({ length: PAGE_LIMIT + 4 }, (_, n) => w.page(path(n), w.key.secret));
      const early = await Promise.all(flood.map((each) => afterATurn(each)));
      const refused = early.filter((each): each is Response => each !== NOT_YET);
      expect(refused).toHaveLength(4);
      for (const answer of refused) {
        expect(await failureOf(answer)).toMatchObject({
          status: 429,
          body: { code: 'busy', message: 'this page has 8 calls in flight already', retryable: true },
        });
      }
      expect(w.calls.waitingForDocument()).toBe(PAGE_LIMIT);
      await agent.post(ask.id, { status: 200, body: counterDocument() });
      // One after the other: the agent's stream is read in order.
      const sent: ApiCallEvent[] = [];
      for (let n = 0; n < PAGE_LIMIT; n += 1) sent.push(await agent.call());
      expect(new Set(sent.map((each) => each.operation))).toEqual(new Set(['getCounter']));
      await Promise.all(sent.map((each) => agent.post(each.id, { status: 200, body: COUNTER })));
      const answered = await Promise.all(flood.filter((_, n) => early[n] === NOT_YET));
      expect(answered.map((each) => each.status)).toEqual(Array.from({ length: PAGE_LIMIT }, () => 200));
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});
