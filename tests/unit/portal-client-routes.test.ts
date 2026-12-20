// The page's one client of the daemon (src/portal/client.ts; docs/plans/archive/portal.md R6, R7, R14, R18; agent-files R8a,
// R12a), route by route, against a stubbed `fetch` whose bodies the test feeds and which ends a request as the browser
// does when its signal aborts; timers faked, so every bound is passed by the test's clock, never waited for. Each
// request's credential, method, headers and body; each answer taken as data; each failure as the view shows it and the
// report it carries (a refused credential, a stopping daemon, a request that fails, a bound passed, a status the route
// does not answer, an answer cut short, a body that is not JSON); a stream's events, its idle bound restarted by every
// chunk, its end, the caller's abort and its cut; an upload's refusals; a download's checks of size and sha256; the
// stop view's health; a report's answers; the fixed parts a report's detail is built from; and an application's API call
// (chat step 9, R40): any answer of a container a success whatever its status, the daemon's own failure told by its mark, a
// marked 401 alone the key's end, its own bound, its abort, and a stream's `last-event-id`, no report ever naming a path under
// the API.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

import {
  API_CALL_WAIT_MS,
  DaemonClient,
  PortalFailure,
  detailOf,
  nameOf,
  sha256Hex,
  type DownloadAnswer,
  type Leaving,
} from '../../src/portal/client.js';
import { STOPPING_LINE, UNAUTHORIZED_LINE } from '../../src/portal/messages.js';
import { present } from '../../src/shared/assert-present.js';
import { API_CALL_MAX_MS, Routes } from '../../src/shared/protocol.js';
import { sseEvent } from '../../src/shared/sse.js';
import { DOWNLOAD_IDLE_MS, HEALTH_TIMEOUT_MS, STREAM_IDLE_MS, UPLOAD_ANSWER_MS } from '../../src/shared/timing.js';

/** The page's credential in these tests, and the authorization it sends. */
const CREDENTIAL = 'credential-for-the-test';
const BEARER = `Bearer ${CREDENTIAL}`;
/** A page that never begins to leave. */
const STAYING: Leaving = { stayed: () => Promise.resolve(undefined) };
/** The body a stopping daemon answers 503 with: since debt-paydown R15 with reason stopping, and before it without. */
const STOPPING_BODY = JSON.stringify({ error: 'the daemon is stopping', reason: 'stopping' });
const STOPPING_BODY_BEFORE_R15 = JSON.stringify({ error: 'the daemon is stopping' });

/** One request fetch was asked for: its URL, method, authorization, content type and body as text. */
interface Sent {
  readonly url: string;
  readonly method: string;
  readonly auth: string | null;
  readonly type: string | null;
  readonly body: string | undefined;
  /** The header `last-event-id` of an application API stream (chat step 9), absent from every other request. */
  readonly lastEventId?: string;
}

/** A body the test feeds: text pushed as chunks, then closed or errored; errored as the browser does on abort. */
function liveBody(signal: AbortSignal | null | undefined) {
  let feed: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      feed = controller;
      signal?.addEventListener(
        'abort',
        () => {
          controller.error(new DOMException('The operation was aborted.', 'AbortError'));
        },
        { once: true },
      );
    },
  });
  const controller = present(feed, 'the body’s controller');
  return {
    body,
    push: (text: string | Uint8Array) => {
      controller.enqueue(typeof text === 'string' ? new TextEncoder().encode(text) : text);
    },
    close: () => {
      controller.close();
    },
    error: (error: Error) => {
      controller.error(error);
    },
  };
}

/** What a scripted fetch does with one request: answer it, or fail it. */
type Script = (init: RequestInit) => Promise<Response>;

/** Answers `status` with `text` as the whole body. */
const answer =
  (status: number, text: string | null = null): Script =>
  () =>
    Promise.resolve(new Response(text, { status }));

/** Never answers: the request fails as the browser fails it once its signal aborts (with the signal's reason). */
const silent: Script = (init) =>
  new Promise((_, reject) => {
    const signal = present(init.signal, 'the request’s signal');
    signal.addEventListener(
      'abort',
      () => {
        reject(signal.reason instanceof Error ? signal.reason : new DOMException('aborted', 'AbortError'));
      },
      { once: true },
    );
  });

/** Answers `status` with a body the test feeds, handed to `take`. */
const live =
  (status: number, take: (body: ReturnType<typeof liveBody>) => void): Script =>
  (init) => {
    const b = liveBody(init.signal);
    take(b);
    return Promise.resolve(new Response(b.body, { status }));
  };

/** fetch stubbed to run `scripts` in order, one per request, recording each request. */
function stubFetch(...scripts: Script[]): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const body = init.body;
    sent.push({
      url: input,
      method: init.method ?? 'GET',
      auth: headers.get('authorization'),
      type: headers.get('content-type'),
      body: body instanceof Blob ? await body.text() : (body as string | undefined),
      lastEventId: headers.get('last-event-id') ?? undefined,
    });
    const script = scripts.shift();
    if (script === undefined) throw new Error(`no fetch scripted for ${input}`);
    return script(init);
  });
  return sent;
}

/** A settled promise's outcome, so a rejection is compared whole. */
async function outcome<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
}

/** A PortalFailure's fields, for an exact comparison. */
function failure(error: unknown): unknown {
  if (!(error instanceof PortalFailure)) return { notAPortalFailure: error };
  return { kind: error.kind, line: error.line, reason: error.reason, detail: error.detail };
}

/** Whether `p` has settled once the pending microtasks and zero-delay timers have run. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  await vi.advanceTimersByTimeAsync(0);
  return done;
}

const client = (): DaemonClient => new DaemonClient({ credential: CREDENTIAL, leaving: STAYING });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('json: a JSON route under HEALTH_TIMEOUT_MS', () => {
  it('a GET sends the credential and no content type or body; a 200’s body is parsed', async () => {
    const sent = stubFetch(answer(200, '{"pid":7}'));
    expect(await client().json('GET', Routes.health)).toEqual({ status: 200, body: { pid: 7 } });
    expect(sent).toEqual([{ url: Routes.health, method: 'GET', auth: BEARER, type: null, body: undefined }]);
  });

  it('a POST with a body sends it as JSON with its content type; a status listed as data is answered', async () => {
    const sent = stubFetch(answer(409, '{"error":"x","reason":"online"}'));
    expect(await client().json('POST', Routes.stateReset, { all: true }, [200, 409])).toEqual({
      status: 409,
      body: { error: 'x', reason: 'online' },
    });
    expect(sent).toEqual([
      { url: Routes.stateReset, method: 'POST', auth: BEARER, type: 'application/json', body: '{"all":true}' },
    ]);
  });

  it('401: unauthorized, the line telling the user to run asha --portal', async () => {
    stubFetch(answer(401, '{}'));
    const got = await outcome(client().json('GET', Routes.health));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'unauthorized',
      line: UNAUTHORIZED_LINE,
      reason: undefined,
      detail: undefined,
    });
  });

  it.each([
    ['with reason stopping', STOPPING_BODY],
    ['without a reason (before debt-paydown R15)', STOPPING_BODY_BEFORE_R15],
  ])('503 from a stopping daemon %s: stopping, never reported', async (_, body) => {
    stubFetch(answer(503, body));
    const got = await outcome(client().json('GET', Routes.state));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'stopping',
      line: STOPPING_LINE,
      reason: undefined,
      detail: undefined,
    });
  });

  it.each([
    [503, JSON.stringify({ error: 'the daemon is stopping', reason: 'busy' })],
    [503, JSON.stringify({ error: 'something else', reason: 'stopping' })],
    [500, STOPPING_BODY],
  ])('HTTP %i with %s: bad_status naming the path without its query and the status', async (status, body) => {
    stubFetch(answer(status, body));
    const got = await outcome(client().json('GET', `${Routes.state}?secret=1`));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ bad_status: ${Routes.state} answered HTTP ${String(status)}\n`,
      reason: 'bad_status',
      detail: `${Routes.state} ${String(status)}`,
    });
  });

  it('a request that cannot be sent: request_failed, by the error’s name alone', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch secret')));
    const got = await outcome(client().json('GET', `${Routes.state}?q=1`));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ request_failed: ${Routes.state} could not be sent (TypeError)\n`,
      reason: 'request_failed',
      detail: `${Routes.state} TypeError`,
    });
  });

  it('no answer within HEALTH_TIMEOUT_MS: a timeout, not before', async () => {
    stubFetch(silent);
    const p = outcome(client().json('GET', Routes.health));
    await vi.advanceTimersByTimeAsync(HEALTH_TIMEOUT_MS - 1);
    const early = await settled(p);
    await vi.advanceTimersByTimeAsync(1);
    const got = await p;
    expect([early, got.ok ? got : failure(got.error)]).toEqual([
      false,
      {
        kind: 'report',
        line: `✗ timeout: ${Routes.health} did not answer in time\n`,
        reason: 'timeout',
        detail: Routes.health,
      },
    ]);
  });

  it('an answer whose body stalls past HEALTH_TIMEOUT_MS: a timeout naming the bound', async () => {
    stubFetch(live(200, () => undefined));
    const p = outcome(client().json('GET', Routes.state));
    await vi.advanceTimersByTimeAsync(HEALTH_TIMEOUT_MS);
    const got = await p;
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ timeout: ${Routes.state} did not answer in ${String(HEALTH_TIMEOUT_MS)} ms\n`,
      reason: 'timeout',
      detail: Routes.state,
    });
  });

  it('an answer whose body is cut: stream_cut, by the error’s name', async () => {
    stubFetch(
      live(200, (b) => {
        b.push('{"pi');
        b.error(new TypeError('network error'));
      }),
    );
    const got = await outcome(client().json('GET', Routes.state));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ stream_cut: ${Routes.state}'s answer was cut short (TypeError)\n`,
      reason: 'stream_cut',
      detail: `${Routes.state} TypeError`,
    });
  });

  it('an answer that is not JSON: its SyntaxError thrown, for the view to report as the page’s exception', async () => {
    stubFetch(answer(200, 'not json'));
    const got = await outcome(client().json('GET', Routes.state));
    expect(got.ok ? got : (got.error as Error).name).toBe('SyntaxError');
  });

  it('the bound’s timer is cleared once answered: no timer left behind', async () => {
    stubFetch(answer(200, '{}'));
    await client().json('GET', Routes.health);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('stream: a streaming route under STREAM_IDLE_MS of silence', () => {
  const EVENT_A = { type: 'reply', text: 'a' };
  const EVENT_B = { type: 'reply', text: 'b' };

  it('a POST sends its body as JSON; each event to the handler until it says done; then done, and the body cancelled', async () => {
    let body: ReturnType<typeof liveBody> | undefined;
    const sent = stubFetch(
      live(200, (b) => {
        body = b;
        b.push(`${sseEvent(EVENT_A)}${sseEvent(EVENT_B)}${sseEvent({ type: 'never' })}`);
      }),
    );
    const events: unknown[] = [];
    const got = await client().stream(Routes.conversations, { method: 'POST', body: { text: 'hi' } }, (e) => {
      events.push(e);
      return events.length === 2;
    });
    expect([got, events, sent, vi.getTimerCount(), present(body, 'the body').body.locked]).toEqual([
      'done',
      [EVENT_A, EVENT_B],
      [{ url: Routes.conversations, method: 'POST', auth: BEARER, type: 'application/json', body: '{"text":"hi"}' }],
      0,
      false,
    ]);
  });

  it('a GET sends no content type or body; a body that ends first: ended', async () => {
    const sent = stubFetch(
      live(200, (b) => {
        b.push(sseEvent(EVENT_A));
        b.close();
      }),
    );
    const events: unknown[] = [];
    expect(await client().stream(Routes.channel, { method: 'GET' }, (e) => (events.push(e), false))).toBe('ended');
    expect([events, sent]).toEqual([
      [EVENT_A],
      [{ url: Routes.channel, method: 'GET', auth: BEARER, type: null, body: undefined }],
    ]);
  });

  it('every chunk — a heartbeat too — restarts the idle bound; silence for STREAM_IDLE_MS after the last is a timeout', async () => {
    let body: ReturnType<typeof liveBody> | undefined;
    stubFetch(live(200, (b) => (body = b)));
    const p = outcome(client().stream(Routes.channel, { method: 'GET' }, () => false));
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS - 1);
    present(body, 'the body').push(': heartbeat\n\n');
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS - 1);
    present(body, 'the body').push(sseEvent(EVENT_A));
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS - 1);
    const early = await settled(p);
    await vi.advanceTimersByTimeAsync(1);
    const got = await p;
    expect([early, got.ok ? got : failure(got.error)]).toEqual([
      false,
      {
        kind: 'report',
        line: `✗ timeout: no word from the daemon for ${String(STREAM_IDLE_MS)} ms on ${Routes.channel}\n`,
        reason: 'timeout',
        detail: Routes.channel,
      },
    ]);
  });

  it('no answer at all for STREAM_IDLE_MS: the stream’s timeout, not the request’s', async () => {
    stubFetch(silent);
    const p = outcome(client().stream(`${Routes.channel}?channel=x`, { method: 'GET' }, () => false));
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS);
    const got = await p;
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ timeout: no word from the daemon for ${String(STREAM_IDLE_MS)} ms on ${Routes.channel}\n`,
      reason: 'timeout',
      detail: Routes.channel,
    });
  });

  it('the caller’s abort before an answer: aborted, its listener removed', async () => {
    stubFetch(silent);
    const caller = new AbortController();
    const remove = vi.spyOn(caller.signal, 'removeEventListener');
    const p = client().stream(Routes.channel, { method: 'GET' }, () => false, caller.signal);
    await vi.advanceTimersByTimeAsync(10);
    caller.abort();
    expect([await p, remove.mock.calls.map((c) => c[0]), vi.getTimerCount()]).toEqual(['aborted', ['abort'], 0]);
  });

  it('the caller’s abort while events are read: aborted', async () => {
    stubFetch(
      live(200, (b) => {
        b.push(sseEvent(EVENT_A));
      }),
    );
    const caller = new AbortController();
    const events: unknown[] = [];
    const p = client().stream(Routes.channel, { method: 'GET' }, (e) => (events.push(e), false), caller.signal);
    await vi.advanceTimersByTimeAsync(10);
    caller.abort();
    expect([await p, events]).toEqual(['aborted', [EVENT_A]]);
  });

  it('a request that fails: request_failed, as for every route', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    const got = await outcome(client().stream(Routes.channel, { method: 'GET' }, () => false));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ request_failed: ${Routes.channel} could not be sent (TypeError)\n`,
      reason: 'request_failed',
      detail: `${Routes.channel} TypeError`,
    });
  });

  it('401: unauthorized', async () => {
    stubFetch(answer(401, '{}'));
    const got = await outcome(client().stream(Routes.channel, { method: 'GET' }, () => false));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'unauthorized',
      line: UNAUTHORIZED_LINE,
      reason: undefined,
      detail: undefined,
    });
  });

  it('a body the daemon cuts (a TypeError): stream_cut naming the path and the error', async () => {
    stubFetch(
      live(200, (b) => {
        b.push(sseEvent(EVENT_A));
        b.error(new TypeError('terminated'));
      }),
    );
    const got = await outcome(client().stream(Routes.channel, { method: 'GET' }, () => false));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ stream_cut: the daemon closed ${Routes.channel} before it was done (TypeError)\n`,
      reason: 'stream_cut',
      detail: `${Routes.channel} TypeError`,
    });
  });

  it('a body that breaks the event format: its SseProtocolError thrown, a defect and not data', async () => {
    stubFetch(
      live(200, (b) => {
        b.push('garbage\n');
      }),
    );
    const got = await outcome(client().stream(Routes.channel, { method: 'GET' }, () => false));
    expect(got.ok ? got : (got.error as Error).name).toBe('SseProtocolError');
  });

  it('a status listed as data: its text, the events never read', async () => {
    stubFetch(answer(409, '{"error":"busy"}'));
    const onEvent = vi.fn(() => false);
    expect(await client().stream(Routes.stateReset, { method: 'POST', body: {} }, onEvent, undefined, [409])).toEqual({
      status: 409,
      text: '{"error":"busy"}',
    });
    expect(onEvent.mock.calls).toEqual([]);
  });

  it.each([
    [500, 'oops', 'report'],
    [503, STOPPING_BODY, 'stopping'],
  ] as const)('HTTP %i not listed (%j): a failure, not data', async (status, text, kind) => {
    stubFetch(answer(status, text));
    const got = await outcome(client().stream(Routes.agents, { method: 'POST', body: {} }, () => false));
    expect(got.ok ? got : failure(got.error)).toEqual(
      kind === 'stopping'
        ? { kind, line: STOPPING_LINE, reason: undefined, detail: undefined }
        : {
            kind,
            line: `✗ bad_status: ${Routes.agents} answered HTTP 500\n`,
            reason: 'bad_status',
            detail: `${Routes.agents} 500`,
          },
    );
  });

  it('a 200 with no body: bad_status, never read as events', async () => {
    stubFetch(answer(200, null));
    const got = await outcome(client().stream(Routes.agents, { method: 'POST', body: {} }, () => false));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ bad_status: ${Routes.agents} answered HTTP 200\n`,
      reason: 'bad_status',
      detail: `${Routes.agents} 200`,
    });
  });

  it('a listed status whose body is cut: the read’s own error thrown', async () => {
    stubFetch(
      live(409, (b) => {
        b.error(new RangeError('cut'));
      }),
    );
    const got = await outcome(client().stream(Routes.stateReset, { method: 'POST' }, () => false, undefined, [409]));
    expect(got.ok ? got : (got.error as Error).name).toBe('RangeError');
  });

  it('a handler that throws: its error thrown as it is', async () => {
    stubFetch(
      live(200, (b) => {
        b.push(sseEvent(EVENT_A));
      }),
    );
    const got = await outcome(
      client().stream(Routes.channel, { method: 'GET' }, () => {
        throw new RangeError('handler');
      }),
    );
    expect(got.ok ? got : (got.error as Error).message).toBe('handler');
  });

  it('cut: the stream_cut failure for a stream that ended before it was done', () => {
    expect(failure(client().cut(`${Routes.channel}?channel=x`))).toEqual({
      kind: 'report',
      line: `✗ stream_cut: the daemon closed ${Routes.channel} before it was done\n`,
      reason: 'stream_cut',
      detail: Routes.channel,
    });
  });
});

describe('upload (agent-files R8a): one body under UPLOAD_ANSWER_MS', () => {
  const ANSWER = { upload: 'u1', files: [] };
  const upload = (c: DaemonClient): Promise<unknown> =>
    c.upload('lobby', 'ann', '{"files":[]}\n', [new Blob(['one']), new Blob(['two'])]);

  it('POSTs the manifest line then the files as one octet stream, the channel and user in the query; 200 is accepted', async () => {
    const sent = stubFetch(answer(200, JSON.stringify(ANSWER)));
    expect(await upload(client())).toEqual({ ok: true, answer: ANSWER });
    expect([sent, vi.getTimerCount()]).toEqual([
      [
        {
          url: `${Routes.channelFiles}?channel=lobby&user=ann`,
          method: 'POST',
          auth: BEARER,
          type: 'application/octet-stream',
          body: '{"files":[]}\nonetwo',
        },
      ],
      0,
    ]);
  });

  it('a refusal of UPLOAD_REFUSALS at its own status: the CLI’s line, not a failure', async () => {
    stubFetch(answer(413, JSON.stringify({ error: 'too many entries', reason: 'space_entries' })));
    expect(await upload(client())).toEqual({
      ok: false,
      line: '✗ upload to channel lobby: 413 space_entries: too many entries\n',
    });
  });

  it.each([
    ['a refusal at another status than its own', 400, JSON.stringify({ error: 'x', reason: 'space_entries' })],
    ['a reason not in the table', 400, JSON.stringify({ error: 'x', reason: 'nope' })],
    ['a reason with no error', 413, JSON.stringify({ reason: 'space_entries' })],
    ['a body that is not JSON', 500, 'oops'],
  ])('%s: bad_status', async (_, status, text) => {
    stubFetch(answer(status, text));
    const got = await outcome(upload(client()));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ bad_status: ${Routes.channelFiles} answered HTTP ${String(status)}\n`,
      reason: 'bad_status',
      detail: `${Routes.channelFiles} ${String(status)}`,
    });
  });

  it.each([
    ['with reason stopping', STOPPING_BODY],
    ['without a reason', STOPPING_BODY_BEFORE_R15],
  ])('503 from a stopping daemon %s: stopping', async (_, text) => {
    stubFetch(answer(503, text));
    const got = await outcome(upload(client()));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'stopping',
      line: STOPPING_LINE,
      reason: undefined,
      detail: undefined,
    });
  });

  it('503 with reason stopping and another error: not the daemon stopping, but the table’s refusal, its line', async () => {
    stubFetch(answer(503, JSON.stringify({ error: 'other', reason: 'stopping' })));
    expect(await upload(client())).toEqual({ ok: false, line: '✗ upload to channel lobby: 503 stopping: other\n' });
  });

  it('an answer whose body stalls past UPLOAD_ANSWER_MS and its bytes at half a megabyte a second (2026-12-07): a timeout naming the bound', async () => {
    stubFetch(live(200, () => undefined));
    const p = outcome(upload(client()));
    // 260 s, and the files' 6 bytes at half a megabyte a second: a millisecond more.
    expect(UPLOAD_ANSWER_MS).toBe(260_000);
    await vi.advanceTimersByTimeAsync(260_000);
    let settled = false;
    void p.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const got = await p;
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ timeout: ${Routes.channelFiles} did not answer in 260001 ms\n`,
      reason: 'timeout',
      detail: Routes.channelFiles,
    });
  });

  it('an answer whose body is cut: stream_cut', async () => {
    stubFetch(
      live(200, (b) => {
        b.error(new TypeError('terminated'));
      }),
    );
    const got = await outcome(upload(client()));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ stream_cut: ${Routes.channelFiles}'s answer was cut short (TypeError)\n`,
      reason: 'stream_cut',
      detail: `${Routes.channelFiles} TypeError`,
    });
  });

  it('a request that fails: request_failed, the path without its query', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    const got = await outcome(upload(client()));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ request_failed: ${Routes.channelFiles} could not be sent (TypeError)\n`,
      reason: 'request_failed',
      detail: `${Routes.channelFiles} TypeError`,
    });
  });
});

describe('download (agent-files R12a): each read under DOWNLOAD_IDLE_MS, checked by size and sha256', () => {
  const BYTES = 'hello';
  /** sha256("hello"). */
  const SHA = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
  const FILE = { id: 'f1', size: BYTES.length, sha256: SHA };
  const bytesOf = async (got: DownloadAnswer): Promise<unknown> =>
    got.ok ? { ok: true, text: await got.blob.text() } : got;

  it('GETs the file by its id with the credential; bytes of its size and sha256: the bytes, no timer left', async () => {
    const sent = stubFetch(
      live(200, (b) => {
        b.push('hel');
        b.push('lo');
        b.close();
      }),
    );
    expect(await bytesOf(await client().download(FILE))).toEqual({ ok: true, text: BYTES });
    expect([sent, vi.getTimerCount()]).toEqual([
      [{ url: `${Routes.channelFiles}/f1`, method: 'GET', auth: BEARER, type: null, body: undefined }],
      0,
    ]);
  });

  it('one byte more than its size: refused at once, the body cancelled', async () => {
    const cancelled = vi.fn();
    // One chunk of size + 1 bytes, and then the body would end: refused by the count, never by the total at the end.
    const reads = ['hello!'];
    stubFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                const next = reads.shift();
                if (next === undefined) controller.close();
                else controller.enqueue(new TextEncoder().encode(next));
              },
              cancel: cancelled,
            },
            // Each chunk pulled only when read, so the end is not queued before the refusal cancels the body.
            { highWaterMark: 0 },
          ),
          { status: 200 },
        ),
      ),
    );
    expect(await client().download(FILE)).toEqual({ ok: false, rule: 'more than its 5 bytes arrived' });
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('fewer bytes than its size: refused, not reported', async () => {
    stubFetch(answer(200, 'hell'));
    expect(await client().download(FILE)).toEqual({ ok: false, rule: '4 bytes arrived, not 5' });
  });

  it('bytes whose sha256 is not the one the reply named: refused, naming both', async () => {
    stubFetch(answer(200, 'HELLO'));
    expect(await client().download(FILE)).toEqual({
      ok: false,
      rule: `its sha256 is ${await sha256Hex(new Blob(['HELLO']))}, not the ${SHA} the reply named`,
    });
  });

  it('a status other than 200: the daemon’s answer, its first 200 characters, reported as bad_status', async () => {
    stubFetch(answer(404, 'x'.repeat(250)));
    expect(await client().download(FILE)).toEqual({
      ok: false,
      rule: `the daemon answered HTTP 404: ${'x'.repeat(200)}`,
      report: { reason: 'bad_status', detail: `${Routes.channelFiles} 404` },
    });
  });

  it('a 200 with no body: bad_status', async () => {
    stubFetch(answer(200, null));
    expect(await client().download(FILE)).toEqual({
      ok: false,
      rule: 'the daemon answered HTTP 200: ',
      report: { reason: 'bad_status', detail: `${Routes.channelFiles} 200` },
    });
  });

  it('503 from a stopping daemon: stopping', async () => {
    stubFetch(answer(503, STOPPING_BODY));
    const got = await outcome(client().download(FILE));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'stopping',
      line: STOPPING_LINE,
      reason: undefined,
      detail: undefined,
    });
  });

  it('no answer within DOWNLOAD_IDLE_MS: no bytes, reported as a timeout', async () => {
    stubFetch(silent);
    const p = client().download(FILE);
    await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_MS);
    expect(await p).toEqual({
      ok: false,
      rule: 'no bytes for 30 s',
      report: { reason: 'timeout', detail: Routes.channelFiles },
    });
  });

  it('each chunk restarts the bound; a body silent DOWNLOAD_IDLE_MS after its last chunk: no bytes, a timeout', async () => {
    let body: ReturnType<typeof liveBody> | undefined;
    stubFetch(live(200, (b) => (body = b)));
    const p = client().download(FILE);
    await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_MS - 1);
    present(body, 'the body').push('he');
    await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_MS - 1);
    const early = await settled(p);
    await vi.advanceTimersByTimeAsync(1);
    expect([early, await p]).toEqual([
      false,
      { ok: false, rule: 'no bytes for 30 s', report: { reason: 'timeout', detail: Routes.channelFiles } },
    ]);
  });

  it('a body cut part way: the bytes that arrived named, reported as stream_cut', async () => {
    // The cut comes on the read after the first chunk's: erroring a stream drops the chunks it still queues.
    const reads = [
      (c: ReadableStreamDefaultController<Uint8Array>) => {
        c.enqueue(new TextEncoder().encode('he'));
      },
      (c: ReadableStreamDefaultController<Uint8Array>) => {
        c.error(new TypeError('terminated'));
      },
    ];
    stubFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (c) => {
              present(reads.shift(), 'a read')(c);
            },
          }),
          { status: 200 },
        ),
      ),
    );
    expect(await client().download(FILE)).toEqual({
      ok: false,
      rule: 'the download was cut short after 2 of 5 bytes (TypeError)',
      report: { reason: 'stream_cut', detail: `${Routes.channelFiles} TypeError` },
    });
  });

  it('a request that fails before the bound: request_failed thrown', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    const got = await outcome(client().download(FILE));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ request_failed: ${Routes.channelFiles}/f1 could not be sent (TypeError)\n`,
      reason: 'request_failed',
      detail: `${Routes.channelFiles}/f1 TypeError`,
    });
  });
});

describe('health (R14): the stop view’s poll under HEALTH_TIMEOUT_MS', () => {
  it.each([
    [200, 'up'],
    [500, 'up'],
    [503, 'stopping'],
  ])('HTTP %i: %s, the credential sent and the body cancelled', async (status, state) => {
    const cancelled = vi.fn();
    const sent = stubFetch(() => Promise.resolve(new Response(new ReadableStream({ cancel: cancelled }), { status })));
    expect([await client().health(), cancelled.mock.calls.length, vi.getTimerCount()]).toEqual([state, 1, 0]);
    expect(sent).toEqual([{ url: Routes.health, method: 'GET', auth: BEARER, type: null, body: undefined }]);
  });

  it('an answer with no body: answered by its status', async () => {
    stubFetch(answer(204, null));
    expect(await client().health()).toBe('up');
  });

  it('a request that cannot connect (a TypeError): unreachable', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(await client().health()).toBe('unreachable');
  });

  it('no answer within HEALTH_TIMEOUT_MS: unreachable', async () => {
    stubFetch(silent);
    const p = client().health();
    await vi.advanceTimersByTimeAsync(HEALTH_TIMEOUT_MS);
    expect(await p).toBe('unreachable');
  });

  it('any other error: thrown as it is', async () => {
    stubFetch(() => Promise.reject(new RangeError('odd')));
    const got = await outcome(client().health());
    expect(got.ok ? got : (got.error as Error).message).toBe('odd');
  });
});

describe('report (R6): the answers a report can meet', () => {
  it.each([
    [401, { line: UNAUTHORIZED_LINE }],
    [500, { line: '✗ the failure could not be reported to the daemon: it answered HTTP 500\n' }],
  ])('HTTP %i: the line shown, never reported again', async (status, line) => {
    stubFetch(answer(status, '{}'));
    expect(await client().report('timeout', '/v1/state')).toEqual(line);
  });

  it('HTTP 401 for a page that holds a key: the page is told once to let go of it, and the line is the page’s own', async () => {
    const unauthorized = vi.fn();
    stubFetch(answer(401, '{}'));
    const own = new DaemonClient({
      credential: CREDENTIAL,
      leaving: STAYING,
      unauthorizedLine: '✗ open it again\n',
      onUnauthorized: unauthorized,
    });
    expect(await own.report('timeout', '/v1/state')).toEqual({ line: '✗ open it again\n' });
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it.each([
    [204, 'reported'],
    [500, { line: '✗ the failure could not be reported to the daemon: it answered HTTP 500\n' }],
  ])('HTTP %i: the page is not told to let go of its key', async (status, expected) => {
    const unauthorized = vi.fn();
    stubFetch(answer(status, null));
    const own = new DaemonClient({ credential: CREDENTIAL, leaving: STAYING, onUnauthorized: unauthorized });
    expect(await own.report('timeout', '/v1/state')).toEqual(expected);
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it('a report that cannot connect (a TypeError): the daemon is unreachable', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(await client().report('timeout', '/v1/state')).toBe('unreachable');
  });

  it('a report not answered within HEALTH_TIMEOUT_MS: the line naming the abort', async () => {
    stubFetch(silent);
    const p = client().report('timeout', '/v1/state');
    await vi.advanceTimersByTimeAsync(HEALTH_TIMEOUT_MS);
    expect(await p).toEqual({ line: '✗ the failure could not be reported to the daemon (TimeoutError)\n' });
  });

  it('a report that fails otherwise: the line naming the error', async () => {
    stubFetch(() => Promise.reject(new RangeError('odd')));
    expect(await client().report('timeout', '/v1/state')).toEqual({
      line: '✗ the failure could not be reported to the daemon (RangeError)\n',
    });
  });
});

describe('a report’s detail: fixed parts only (R6)', () => {
  it('the parts present, in order, joined by spaces; an empty one left out', () => {
    expect([
      detailOf({ path: '/v1/x', status: 500, eventReason: 'internal', errorName: 'TypeError' }),
      detailOf({ path: '', status: 0, errorName: 'E' }),
      detailOf({}),
    ]).toEqual(['/v1/x 500 internal TypeError', '0 E', '']);
  });

  it('at most 200 characters', () => {
    expect(detailOf({ path: `/${'p'.repeat(300)}` })).toBe(`/${'p'.repeat(199)}`);
  });

  it('nameOf: an error’s name, never its message; anything else by its type', () => {
    expect([nameOf(new RangeError('secret')), nameOf('secret'), nameOf(undefined), nameOf(null)]).toEqual([
      'RangeError',
      'string',
      'undefined',
      'object',
    ]);
  });

  it('sha256Hex: the digest in lowercase hex', async () => {
    expect(await sha256Hex(new Blob(['']))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('sha256Hex: a file past one 4 MiB slice, 9,000,001 bytes, hashed in three slices to the whole digest', async () => {
    const bytes = new Uint8Array(9_000_001);
    for (let at = 0; at < bytes.length; at += 1) bytes[at] = (at * 31) % 256;
    const blob = new Blob([bytes]);
    const slice = vi.spyOn(blob, 'slice');
    expect(await sha256Hex(blob)).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(slice.mock.calls).toEqual([
      [0, 4_194_304],
      [4_194_304, 8_388_608],
      [8_388_608, 12_582_912],
    ]);
  });
});

describe('apiCall (chat step 9, R40): an application’s API under API_CALL_WAIT_MS', () => {
  const APP = '/v1/apps/chat/api';
  const FAILURE = { code: 'busy', message: 'this page has 8 calls open already', retryable: true };
  /** A fetch answer that carries the daemon's mark (`asha-failure: 1`), or the container's, which never does. */
  const answered =
    (status: number, body: string | null, marked: boolean): Script =>
    () =>
      Promise.resolve(new Response(body, { status, ...(marked ? { headers: { 'asha-failure': '1' } } : {}) }));

  it('waits the 15 s of a call and 3 s more, so the daemon’s own timeout answers first', () => {
    expect(API_CALL_WAIT_MS).toBe(API_CALL_MAX_MS + HEALTH_TIMEOUT_MS);
  });

  it('a GET sends the credential and no content type or body; a POST its JSON text with its content type', async () => {
    const sent = stubFetch(answered(200, '{"id":"c1"}', false), answered(201, '{"id":"c2"}', false));
    expect(await client().apiCall('GET', `${APP}/counters/c1?limit=2`)).toEqual({
      marked: false,
      status: 200,
      body: { id: 'c1' },
    });
    expect(await client().apiCall('POST', `${APP}/counters`, { body: '{"name":"beans"}' })).toEqual({
      marked: false,
      status: 201,
      body: { id: 'c2' },
    });
    expect(sent).toEqual([
      { url: `${APP}/counters/c1?limit=2`, method: 'GET', auth: BEARER, type: null, body: undefined },
      { url: `${APP}/counters`, method: 'POST', auth: BEARER, type: 'application/json', body: '{"name":"beans"}' },
    ]);
  });

  it('PATCH and DELETE are sent as they are named', async () => {
    const sent = stubFetch(answered(200, '{}', false), answered(204, null, false));
    await client().apiCall('PATCH', `${APP}/counters/c1`, { body: '{"count":2}' });
    await client().apiCall('DELETE', `${APP}/counters/c1`);
    expect(sent.map((each) => [each.method, each.type, each.body])).toEqual([
      ['PATCH', 'application/json', '{"count":2}'],
      ['DELETE', null, undefined],
    ]);
  });

  it('gives a container’s answer as data whatever its status, and a 401 or 403 of its own asks for no new key', async () => {
    const unauthorized = vi.fn();
    stubFetch(
      answered(401, '{"code":"mine","message":"its own","retryable":false}', false),
      answered(403, '{"code":"mine","message":"its own","retryable":false}', false),
      answered(500, '{"code":"mine","message":"its own","retryable":false}', false),
      answered(204, null, false),
    );
    const own = new DaemonClient({ credential: CREDENTIAL, leaving: STAYING, onUnauthorized: unauthorized });
    const got = [];
    for (let count = 0; count < 4; count += 1) got.push(await own.apiCall('GET', `${APP}/counters/c1`));
    const its = { code: 'mine', message: 'its own', retryable: false };
    expect(got).toEqual([
      { marked: false, status: 401, body: its },
      { marked: false, status: 403, body: its },
      { marked: false, status: 500, body: its },
      { marked: false, status: 204, body: undefined },
    ]);
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it('gives the daemon’s own failure marked, with its status and body, for any status but 401', async () => {
    stubFetch(answered(429, JSON.stringify(FAILURE), true), answered(503, JSON.stringify(FAILURE), true));
    expect(await client().apiCall('GET', `${APP}/counters/c1`)).toEqual({ marked: true, status: 429, body: FAILURE });
    expect(await client().apiCall('GET', `${APP}/counters/c1`)).toEqual({ marked: true, status: 503, body: FAILURE });
  });

  it('a marked 401 is the key ended: unauthorized, the page told once to let go of it', async () => {
    const unauthorized = vi.fn();
    stubFetch(answered(401, '{"code":"unauthenticated","message":"the key ended","retryable":false}', true));
    const own = new DaemonClient({
      credential: CREDENTIAL,
      leaving: STAYING,
      unauthorizedLine: '✗ open it again\n',
      onUnauthorized: unauthorized,
    });
    const got = await outcome(own.apiCall('GET', `${APP}/counters/c1`));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'unauthorized',
      line: '✗ open it again\n',
      reason: undefined,
      detail: undefined,
    });
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it('no answer within API_CALL_WAIT_MS is a timeout, not before, and what it reports names no path under the API', async () => {
    stubFetch(silent);
    const p = outcome(client().apiCall('GET', `${APP}/counters/c-secret-id?q=secret-value`));
    await vi.advanceTimersByTimeAsync(API_CALL_WAIT_MS - 1);
    const early = await settled(p);
    await vi.advanceTimersByTimeAsync(1);
    const got = await p;
    expect([early, got.ok ? got : failure(got.error)]).toEqual([
      false,
      {
        kind: 'report',
        line: `✗ timeout: ${APP} did not answer in time\n`,
        reason: 'timeout',
        detail: APP,
      },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a request that cannot be sent is request_failed by the error’s name, and a body that stalls is a timeout', async () => {
    stubFetch(
      () => Promise.reject(new TypeError('Failed to fetch c-secret-id')),
      live(200, () => undefined),
    );
    const failed = await outcome(client().apiCall('GET', `${APP}/counters/c-secret-id`));
    expect(failed.ok ? failed : failure(failed.error)).toEqual({
      kind: 'report',
      line: `✗ request_failed: ${APP} could not be sent (TypeError)\n`,
      reason: 'request_failed',
      detail: `${APP} TypeError`,
    });
    const stalled = outcome(client().apiCall('GET', `${APP}/counters/c-secret-id`));
    await vi.advanceTimersByTimeAsync(API_CALL_WAIT_MS);
    const got = await stalled;
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ timeout: ${APP} did not answer in ${String(API_CALL_WAIT_MS)} ms\n`,
      reason: 'timeout',
      detail: APP,
    });
  });

  it('an answer that is no JSON is the page’s exception: SyntaxError, as every route’s is', async () => {
    stubFetch(answered(200, 'not json', false));
    const got = await outcome(client().apiCall('GET', `${APP}/counters/c1`));
    expect(got.ok ? got : (got.error as Error).name).toBe('SyntaxError');
  });

  it('the caller’s signal ends it: aborted, never an exception, nothing left waiting', async () => {
    stubFetch(silent, silent);
    const controller = new AbortController();
    const first = client().apiCall('GET', `${APP}/counters/c1`, { signal: controller.signal });
    controller.abort();
    expect(await first).toBe('aborted');
    const before = new AbortController();
    before.abort();
    expect(await client().apiCall('GET', `${APP}/counters/c1`, { signal: before.signal })).toBe('aborted');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a stream sends the position as the header last-event-id, and none when it has none', async () => {
    const sent = stubFetch(
      live(200, (b) => {
        b.close();
      }),
      live(200, (b) => {
        b.close();
      }),
    );
    await client().stream(`${APP}/changes`, { method: 'GET', headers: { 'last-event-id': 'p7' } }, () => false);
    await client().stream(`${APP}/changes`, { method: 'GET' }, () => false);
    expect(sent.map((each) => [each.url, each.method, each.auth, each.type, each.lastEventId])).toEqual([
      [`${APP}/changes`, 'GET', BEARER, null, 'p7'],
      [`${APP}/changes`, 'GET', BEARER, null, undefined],
    ]);
  });

  it('a stream’s report names the API alone, never the path or query under it', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    const got = await outcome(
      client().stream(`${APP}/threads/c-secret-id/changes?q=secret-value`, { method: 'GET' }, () => false),
    );
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ request_failed: ${APP} could not be sent (TypeError)\n`,
      reason: 'request_failed',
      detail: `${APP} TypeError`,
    });
  });
});

describe('openApp (chat step 17, R36): the one-time code of an application, from POST /v1/apps/open', () => {
  /** A code as the daemon makes it: 64 lowercase hex characters. */
  const CODE = 'a1'.repeat(32);

  it('sends the application alone, with the credential, as JSON; and the user when one is named', async () => {
    const sent = stubFetch(answer(200, JSON.stringify({ code: CODE })), answer(200, JSON.stringify({ code: CODE })));
    expect(await client().openApp('notes')).toEqual({ code: CODE });
    expect(await client().openApp('notes', 'olga')).toEqual({ code: CODE });
    expect(sent).toEqual([
      { url: Routes.appsOpen, method: 'POST', auth: BEARER, type: 'application/json', body: '{"app":"notes"}' },
      {
        url: Routes.appsOpen,
        method: 'POST',
        auth: BEARER,
        type: 'application/json',
        body: '{"app":"notes","user":"olga"}',
      },
    ]);
  });

  it.each([
    ['no code', '{}'],
    ['a code of the wrong length', JSON.stringify({ code: 'a1'.repeat(31) })],
    ['a code in capitals', JSON.stringify({ code: 'A1'.repeat(32) })],
    ['a code that is no string', JSON.stringify({ code: 7 })],
  ])('an answer with %s is a bad_status that names the route and holds no body', async (_label, body) => {
    stubFetch(answer(200, body));
    const got = await outcome(client().openApp('notes'));
    expect(got.ok ? got : failure(got.error)).toEqual({
      kind: 'report',
      line: `✗ bad_status: ${Routes.appsOpen} did not answer an opening code for notes\n`,
      reason: 'bad_status',
      detail: `${Routes.appsOpen} 200`,
    });
  });

  it('a refusal is a bad_status of its status; a 401 asks to open the portal again', async () => {
    stubFetch(answer(404, '{"error":"no application","reason":"unknown_app"}'), answer(401, '{}'));
    const refused = await outcome(client().openApp('gone'));
    const unauthorized = await outcome(client().openApp('notes'));
    expect([
      refused.ok ? refused : failure(refused.error),
      unauthorized.ok ? unauthorized : failure(unauthorized.error),
    ]).toEqual([
      {
        kind: 'report',
        line: `✗ bad_status: ${Routes.appsOpen} answered HTTP 404\n`,
        reason: 'bad_status',
        detail: `${Routes.appsOpen} 404`,
      },
      { kind: 'unauthorized', line: UNAUTHORIZED_LINE, reason: undefined, detail: undefined },
    ]);
  });
});
