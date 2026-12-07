// docs/plans/archive/coding-agent.md R6, A6: the coding image's SDK serves POST /v1/chat/completions on 127.0.0.1 for its own
// agent loop and forwards each request, unchanged, to the harness's /agent/v1/chat/completions with only content-type,
// the run's token and the delivery's traceparent, bounded by silence alone: R8's headerTimeout before the answer's
// head and its chunkTimeout after any byte, never by a clock on the whole call. It refuses outside a task,
// past callLimit, a stream that does not ask for usage and a body over 1 MiB; an answer without usage becomes an error.
import { request as httpRequest } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import { LoopShim, SHIM_BODY_MAX_BYTES, type ShimTask } from '../../src/agent-sdk/loop-shim.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingAgentLog } from '../helpers/fakes.js';

const TOKEN = 'run-token-1';
const HARNESS = 'http://127.0.0.1:9999';
const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
const TASK: ShimTask = { callLimit: 2, headerTimeoutMs: 107_000, chunkTimeoutMs: 38_000, traceparent: TRACEPARENT };

interface Forwarded {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/**
 * A fake harness: records each forward, answers with `answer(signal)`. Like the image's own `harnessFetch`
 * (src/agent-sdk/http-fetch.ts), it refuses a body that is not a string: M1's dry run found the shim sending a Buffer,
 * which every real call refused.
 */
function harness(answer: (signal: AbortSignal) => Response | Promise<Response>) {
  const forwarded: Forwarded[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body;
    if (typeof body !== 'string') throw new TypeError('harnessFetch sends a string body only');
    forwarded.push({ url: input as string, headers, body });
    const signal = init?.signal;
    if (signal === null || signal === undefined) throw new Error('the forward has no signal');
    return answer(signal);
  }) as typeof globalThis.fetch;
  return { fetch, forwarded };
}

const sse = (...events: readonly string[]): Response =>
  new Response(events.map((e) => `data: ${e}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });

const CHUNK = JSON.stringify({ choices: [{ delta: { content: 'hi' } }] });
const USAGE = JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } });
const STREAMED = JSON.stringify({ model: 'm-1', stream: true, stream_options: { include_usage: true }, messages: [] });
const PLAIN = JSON.stringify({ model: 'm-1', messages: [] });

let shim: LoopShim | undefined;
afterEach(async () => {
  await shim?.close();
  shim = undefined;
});

/**
 * A clock the test moves itself, in place of setTimeout: `advance(ms)` fires every timer due by then, in order, and
 * `armed` counts the timers ever set, so a test can wait for the shim to have taken a byte (it re-arms on each).
 */
function manualClock() {
  let now = 0;
  let armed = 0;
  const timers = new Map<number, { due: number; fire: () => void }>();
  return {
    now: (): number => now,
    armed: (): number => armed,
    pending: (): readonly number[] => [...timers.values()].map((t) => t.due - now),
    timer: (ms: number, fire: () => void): (() => void) => {
      armed += 1;
      const id = armed;
      timers.set(id, { due: now + ms, fire });
      return () => {
        timers.delete(id);
      };
    },
    advance: (ms: number): void => {
      now += ms;
      for (const [id, t] of [...timers.entries()].sort((a, b) => a[1].due - b[1].due))
        if (t.due <= now && timers.delete(id)) t.fire();
    },
  };
}

async function started(
  fetch: typeof globalThis.fetch,
  log = new RecordingAgentLog(),
  timer?: (ms: number, fire: () => void) => () => void,
  now?: () => number,
) {
  shim = new LoopShim({
    harnessUrl: HARNESS,
    agentToken: TOKEN,
    fetch,
    log,
    port: 0,
    ...(timer === undefined ? {} : { timer }),
    ...(now === undefined ? {} : { now }),
  });
  const address = await shim.listen();
  return { url: `http://${address.address}:${String(address.port)}`, log, address };
}

/** A POST whose head is sent at once and whose body only when `finish()` is called. */
function heldPost(url: string, body: string): { finish: () => void; status: Promise<number> } {
  const req = httpRequest(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
  });
  const status = new Promise<number>((resolve, reject) => {
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
  });
  req.flushHeaders();
  return {
    finish: () => {
      req.end(body);
    },
    status,
  };
}

/** The shim's open connections, as its server counts them. */
const shimConnections = (): Promise<number> =>
  new Promise((resolve, reject) => {
    present(shim, 'the shim').connections((error, count) => {
      if (error === null) resolve(count);
      else reject(error);
    });
  });

const post = (url: string, body: string | Buffer, path = '/v1/chat/completions') =>
  globalThis.fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

describe('the loop shim (coding-agent R6, A6)', () => {
  it('listens on 127.0.0.1 alone', async () => {
    const { address } = await started(harness(() => sse()).fetch);
    expect(address.address).toBe('127.0.0.1');
  });

  it('forwards a streamed request with usage asked: body unchanged, exactly the three headers, chunks in order', async () => {
    const h = harness(() => sse(CHUNK, USAGE, '[DONE]'));
    const { url } = await started(h.fetch);
    shim?.startTask(TASK);
    const answer = await post(url, STREAMED);
    expect([answer.status, answer.headers.get('content-type'), await answer.text()]).toEqual([
      200,
      'text/event-stream',
      `data: ${CHUNK}\n\ndata: ${USAGE}\n\ndata: [DONE]\n\n`,
    ]);
    expect(h.forwarded).toEqual([
      {
        url: `${HARNESS}/agent/v1/chat/completions`,
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', traceparent: TRACEPARENT },
        body: STREAMED,
      },
    ]);
  });

  it('refuses a stream without stream_options, and forwards a JSON request once, its answer unchanged', async () => {
    const json = { id: 'c-1', choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } };
    const h = harness(() => Response.json(json));
    const { url } = await started(h.fetch);
    shim?.startTask(TASK);
    const refused = await post(url, JSON.stringify({ model: 'm-1', stream: true, messages: [] }));
    expect([refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([
      400,
      'usage_required',
    ]);
    const answer = await post(url, PLAIN);
    expect([answer.status, await answer.json()]).toEqual([200, json]);
    expect(h.forwarded.map((f) => f.body)).toEqual([PLAIN]);
  });

  it('answers an error in place of a stream with no usage chunk, and of a JSON answer with no usage', async () => {
    const streamed = harness(() => sse(CHUNK, '[DONE]'));
    const { url } = await started(streamed.fetch);
    shim?.startTask(TASK);
    expect(await (await post(url, STREAMED)).text()).toBe(
      `data: ${CHUNK}\n\ndata: {"error":{"message":"the model's answer carried no usage, so the agent's loop would run on a guessed context (docs/plans/archive/coding-agent.md R6)","type":"server_error","param":null,"code":"usage_missing"}}\n\n`,
    );
    await shim?.close();
    const plain = harness(() => Response.json({ id: 'c-1', choices: [] }));
    const second = await started(plain.fetch);
    shim?.startTask(TASK);
    const answer = await post(second.url, PLAIN);
    expect([answer.status, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([
      502,
      'usage_missing',
    ]);
  });

  it('refuses a request past callLimit, counting every request it forwards, and one outside a task', async () => {
    const h = harness(() => Response.json({ usage: { total_tokens: 1 } }));
    const { url } = await started(h.fetch);
    const outside = await post(url, PLAIN);
    expect([outside.status, ((await outside.json()) as { error: { code: string } }).error.code]).toEqual([
      400,
      'not_in_task',
    ]);
    shim?.startTask(TASK);
    await post(url, PLAIN);
    await post(url, PLAIN);
    const third = await post(url, PLAIN);
    expect([third.status, ((await third.json()) as { error: { code: string } }).error.code]).toEqual([
      400,
      'call_limit',
    ]);
    expect(h.forwarded).toHaveLength(2);
    // The task's end gives its forwarded calls, the refused third not among them (R16's opencode.exited); none after.
    expect([shim?.endTask(), shim?.endTask()]).toEqual([2, 0]);
    const ended = await post(url, PLAIN);
    expect(((await ended.json()) as { error: { code: string } }).error.code).toBe('not_in_task');
    shim?.startTask(TASK);
    expect((await post(url, PLAIN)).status).toBe(200);
  });

  it('answers a body of 1 MiB + 1 byte with 413, forwarding nothing', async () => {
    const h = harness(() => Response.json({ usage: {} }));
    const { url } = await started(h.fetch);
    shim?.startTask(TASK);
    expect(SHIM_BODY_MAX_BYTES).toBe(1_048_576);
    expect((await post(url, Buffer.alloc(SHIM_BODY_MAX_BYTES + 1, 0x20))).status).toBe(413);
    expect(h.forwarded).toEqual([]);
  });

  it('answers GET /v1/models and POST /v1/other with 404, each logged shim.path_refused', async () => {
    const h = harness(() => Response.json({}));
    const { url, log } = await started(h.fetch);
    shim?.startTask(TASK);
    const models = await globalThis.fetch(`${url}/v1/models`);
    const other = await post(url, PLAIN, '/v1/other');
    expect([models.status, other.status]).toEqual([404, 404]);
    expect(log.entries.filter((e) => e.event === 'shim.path_refused').map((e) => e.fields)).toEqual([
      { method: 'GET', path: '/v1/models' },
      { method: 'POST', path: '/v1/other' },
    ]);
    expect(h.forwarded).toEqual([]);
  });

  /** An upstream whose stream the test feeds: `send` enqueues one SSE event, `end` closes it; aborts error it. */
  function fedStream(signal: AbortSignal) {
    let feed: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        feed = controller;
        signal.addEventListener('abort', () => {
          controller.error(signal.reason);
        });
      },
    });
    const controller = present(feed, "the stream's controller");
    return {
      response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      send: (event: string): void => {
        controller.enqueue(new TextEncoder().encode(`data: ${event}\n\n`));
      },
      /** An SSE comment, the route's keep-alive. */
      comment: (): void => {
        controller.enqueue(new TextEncoder().encode(': keep-alive\n\n'));
      },
      end: (): void => {
        controller.close();
      },
    };
  }

  const timedOut = (bound: string, ms: number) =>
    `no byte from the harness within the call's ${bound} of ${String(ms)} ms (docs/plans/archive/coding-agent.md R6)`;

  it('answers 504 when no byte comes for headerTimeout before the head, not 1 ms earlier, logged shim.call_timed_out', async () => {
    const clock = manualClock();
    let aborted = false;
    const h = harness(
      (signal) =>
        new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(signal.reason as Error);
          });
        }),
    );
    const { url, log } = await started(h.fetch, new RecordingAgentLog(), clock.timer, clock.now);
    shim?.startTask(TASK);
    const answer = post(url, PLAIN);
    await expect.poll(() => h.forwarded.length).toBe(1);
    // One timer, the head's, and no clock on the whole call.
    expect(clock.pending()).toEqual([107_000]);
    clock.advance(106_999);
    await new Promise((resolve) => setImmediate(resolve));
    expect(aborted).toBe(false);
    clock.advance(1);
    const settled = await answer;
    expect([settled.status, await settled.json()]).toEqual([
      504,
      { error: { message: timedOut('headerTimeout', 107_000), type: 'server_error', param: null, code: 'timeout' } },
    ]);
    expect(log.entries).toEqual([
      { level: 'warn', event: 'shim.call_timed_out', fields: { bound: 'headerTimeout', ms: 107_000 } },
      {
        level: 'info',
        event: 'shim.call_ended',
        fields: { status: 504, ms: 107_000, firstChunkMs: null, longestGapMs: 0, tools: [] },
      },
    ]);
  });

  it('ends a stream that stalls chunkTimeout after a chunk with an error event, not 1 ms earlier, logged shim.call_timed_out', async () => {
    const clock = manualClock();
    let fed: ReturnType<typeof fedStream> | undefined;
    const h = harness((signal) => {
      fed = fedStream(signal);
      return fed.response;
    });
    const { url, log } = await started(h.fetch, new RecordingAgentLog(), clock.timer, clock.now);
    shim?.startTask(TASK);
    const answer = post(url, STREAMED);
    // The head re-arms the bound at chunkTimeout.
    await expect.poll(() => clock.armed()).toBe(2);
    present(fed, 'the upstream').send(CHUNK);
    await expect.poll(() => clock.armed()).toBe(3);
    expect(clock.pending()).toEqual([38_000]);
    clock.advance(37_999);
    await new Promise((resolve) => setImmediate(resolve));
    expect(log.entries).toEqual([]);
    clock.advance(1);
    expect(await (await answer).text()).toBe(
      `data: ${CHUNK}\n\ndata: {"error":{"message":"${timedOut('chunkTimeout', 38_000)}","type":"server_error","param":null,"code":"timeout"}}\n\n`,
    );
    expect(log.entries).toEqual([
      { level: 'warn', event: 'shim.call_timed_out', fields: { bound: 'chunkTimeout', ms: 38_000 } },
      {
        level: 'info',
        event: 'shim.call_ended',
        fields: { status: 200, ms: 38_000, firstChunkMs: 0, longestGapMs: 0, tools: [] },
      },
    ]);
  });

  it('passes whole a call that sends a chunk every 37,999 ms for 7,200,000 ms, with no shim.call_timed_out', async () => {
    const clock = manualClock();
    let fed: ReturnType<typeof fedStream> | undefined;
    const h = harness((signal) => {
      fed = fedStream(signal);
      return fed.response;
    });
    const { url, log } = await started(h.fetch, new RecordingAgentLog(), clock.timer, clock.now);
    shim?.startTask(TASK);
    const answer = post(url, STREAMED);
    await expect.poll(() => clock.armed()).toBe(2);
    const upstream = present(fed, 'the upstream');
    let elapsed = 0;
    let chunks = 0;
    while (elapsed < 7_200_000) {
      clock.advance(37_999);
      elapsed += 37_999;
      const armed = clock.armed();
      upstream.send(CHUNK);
      chunks += 1;
      await expect.poll(() => clock.armed()).toBe(armed + 1);
    }
    upstream.send(USAGE);
    upstream.send('[DONE]');
    upstream.end();
    const text = await (await answer).text();
    const each = `data: ${CHUNK}\n\n`;
    expect([chunks, text]).toEqual([190, `${each.repeat(190)}data: ${USAGE}\n\ndata: [DONE]\n\n`]);
    // No shim.call_timed_out; the call's end, its first chunk at 37,999 ms and every gap 37,999 ms (the usage chunk
    // came with the last).
    expect(log.entries).toEqual([
      {
        level: 'info',
        event: 'shim.call_ended',
        fields: { status: 200, ms: 7_219_810, firstChunkMs: 37_999, longestGapMs: 37_999, tools: [] },
      },
    ]);
    // Nothing left armed once the call has ended.
    expect(clock.pending()).toEqual([]);
  });

  it("answers 504 when a JSON answer's body stalls chunkTimeout after its head", async () => {
    const clock = manualClock();
    const h = harness(
      (signal) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"usage":'));
              signal.addEventListener('abort', () => {
                controller.error(signal.reason);
              });
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const { url, log } = await started(h.fetch, new RecordingAgentLog(), clock.timer, clock.now);
    shim?.startTask(TASK);
    const answer = post(url, PLAIN);
    await expect.poll(() => clock.armed()).toBe(3);
    clock.advance(38_000);
    const settled = await answer;
    expect([settled.status, await settled.json()]).toEqual([
      504,
      { error: { message: timedOut('chunkTimeout', 38_000), type: 'server_error', param: null, code: 'timeout' } },
    ]);
    expect(log.entries).toEqual([
      { level: 'warn', event: 'shim.call_timed_out', fields: { bound: 'chunkTimeout', ms: 38_000 } },
      {
        level: 'info',
        event: 'shim.call_ended',
        fields: { status: 504, ms: 38_000, firstChunkMs: 0, longestGapMs: 0, tools: [] },
      },
    ]);
  });

  it("logs each answered call's first chunk, longest gap and offered tools as shim.call_ended (M1, R22)", async () => {
    const clock = manualClock();
    let fed: ReturnType<typeof fedStream> | undefined;
    const h = harness((signal) => {
      fed = fedStream(signal);
      return fed.response;
    });
    const { url, log } = await started(h.fetch, new RecordingAgentLog(), clock.timer, clock.now);
    shim?.startTask(TASK);
    const tooled = JSON.stringify({
      model: 'm-1',
      stream: true,
      stream_options: { include_usage: true },
      messages: [],
      tools: [
        { type: 'function', function: { name: 'bash', parameters: {} } },
        { type: 'function', function: { name: 'read', parameters: {} } },
        { type: 'function', function: {} },
      ],
    });
    const answer = post(url, tooled);
    await expect.poll(() => clock.armed()).toBe(2);
    const upstream = present(fed, 'the upstream');
    // 1,200 ms to the first chunk; a keep-alive comment at 5,000 is not a chunk; gaps of 9,000 and 300 ms.
    const step = async (ms: number, send: () => void): Promise<void> => {
      clock.advance(ms);
      const armed = clock.armed();
      send();
      await expect.poll(() => clock.armed()).toBe(armed + 1);
    };
    await step(1_200, () => {
      upstream.send(CHUNK);
    });
    await step(3_800, () => {
      upstream.comment();
    });
    await step(5_200, () => {
      upstream.send(CHUNK);
    });
    await step(300, () => {
      upstream.send(USAGE);
    });
    clock.advance(30_000);
    upstream.send('[DONE]');
    upstream.end();
    expect((await answer).status).toBe(200);
    await expect.poll(() => log.entries.length).toBe(1);
    expect(log.entries).toEqual([
      {
        level: 'info',
        event: 'shim.call_ended',
        fields: { status: 200, ms: 40_500, firstChunkMs: 1_200, longestGapMs: 9_000, tools: ['bash', 'read'] },
      },
    ]);
  });

  it('answers 500 and logs shim.failed when the forward fails other than by its bound', async () => {
    const failure = new Error('the harness socket closed');
    const h = harness(() => Promise.reject(failure));
    const { url, log } = await started(h.fetch);
    shim?.startTask(TASK);
    const answer = await post(url, PLAIN);
    expect([answer.status, await answer.json()]).toEqual([
      500,
      { error: { message: 'the shim failed', type: 'server_error', param: null, code: 'internal_error' } },
    ]);
    expect(log.entries).toEqual([{ level: 'error', event: 'shim.failed', fields: { error: failure } }]);
  });

  it('cuts a stream that fails other than by its bound, after its head, and logs shim.failed', async () => {
    const failure = new Error('upstream reset');
    const h = harness(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`data: ${CHUNK}\n\n`));
              setImmediate(() => {
                controller.error(failure);
              });
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const { url, log } = await started(h.fetch);
    shim?.startTask(TASK);
    const answer = await post(url, STREAMED);
    expect(answer.status).toBe(200);
    await expect(answer.text()).rejects.toThrow();
    expect(log.entries).toEqual([{ level: 'error', event: 'shim.failed', fields: { error: failure } }]);
  });

  it('forwards a body that is not JSON, and one that is JSON but not an object, as they are', async () => {
    const h = harness(() => Response.json({ usage: { total_tokens: 1 } }));
    const { url } = await started(h.fetch);
    shim?.startTask(TASK);
    expect([(await post(url, 'not json')).status, (await post(url, '5')).status]).toEqual([200, 200]);
    expect(h.forwarded.map((f) => f.body)).toEqual(['not json', '5']);
  });

  it('forwards exactly callLimit of two requests sent together at callLimit - 1, refusing the other', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness(async () => {
      await held;
      return Response.json({ usage: { total_tokens: 1 } });
    });
    const { url } = await started(h.fetch);
    shim?.startTask(TASK);
    const first = post(url, PLAIN);
    // The first is forwarded and held: the task's count is callLimit - 1 = 1.
    await expect.poll(() => h.forwarded.length).toBe(1);
    // Both heads arrive and both bodies are held open, so each request's limit check runs before either body is read.
    const both = [heldPost(url, PLAIN), heldPost(url, PLAIN)];
    await expect.poll(() => shimConnections()).toBe(3);
    for (const b of both) b.finish();
    const statuses: number[] = [];
    const settled = both.map(async (b) => {
      statuses.push(await b.status);
    });
    // One is refused at once; the other, if forwarded, waits on the held harness.
    await expect.poll(() => statuses).toEqual([400]);
    release();
    await Promise.all(settled);
    expect([(await first).status, statuses.toSorted((a, b) => a - b)]).toEqual([200, [200, 400]]);
    expect(h.forwarded).toHaveLength(2);
  });

  it('gives back the slot of a request whose body read fails (the client aborts mid-body)', async () => {
    const h = harness(() => Response.json({ usage: { total_tokens: 1 } }));
    const { url, log } = await started(h.fetch);
    shim?.startTask({ ...TASK, callLimit: 1 });
    const req = httpRequest(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '100' },
    });
    const failed = new Promise<void>((resolve) => {
      req.on('error', () => {
        resolve();
      });
    });
    req.write('{"model":');
    await expect.poll(() => shimConnections()).toBe(1);
    req.destroy();
    await failed;
    await expect.poll(() => log.entries.some((e) => e.event === 'shim.failed')).toBe(true);
    // The aborted request was never forwarded: the task's one call is still there.
    expect((await post(url, PLAIN)).status).toBe(200);
    expect(h.forwarded).toHaveLength(1);
  });

  it("refuses a request held across a task change without touching the next task's count", async () => {
    const h = harness(() => Response.json({ usage: { total_tokens: 1 } }));
    const { url } = await started(h.fetch);
    shim?.startTask({ ...TASK, callLimit: 1 });
    // Its head reaches the shim in task A; its body, one byte over the cap, only after task B has started.
    const big = SHIM_BODY_MAX_BYTES + 1;
    const req = httpRequest(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-length': String(big) },
    });
    const status = new Promise<number>((resolve, reject) => {
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
    });
    req.flushHeaders();
    await expect.poll(() => shimConnections()).toBe(1);
    shim?.endTask();
    shim?.startTask({ ...TASK, callLimit: 1 });
    req.end(Buffer.alloc(big, 0x20));
    expect(await status).toBe(413);
    // Task B forwards its one call and refuses the second: the late release gave it no extra slot.
    expect([(await post(url, PLAIN)).status, (await post(url, PLAIN)).status]).toEqual([200, 400]);
    expect(h.forwarded).toHaveLength(1);
  });

  it('does not count a request it refuses before forwarding', async () => {
    const h = harness(() => Response.json({ usage: { total_tokens: 1 } }));
    const { url } = await started(h.fetch);
    shim?.startTask({ ...TASK, callLimit: 1 });
    expect((await post(url, Buffer.alloc(SHIM_BODY_MAX_BYTES + 1, 0x20))).status).toBe(413);
    expect((await post(url, JSON.stringify({ stream: true }))).status).toBe(400);
    expect((await post(url, PLAIN)).status).toBe(200);
    expect((await post(url, PLAIN)).status).toBe(400);
  });

  it("passes the daemon's 400 unchanged", async () => {
    const body = {
      error: { message: 'tool "x" is not offered', type: 'invalid_request_error', param: null, code: 'x' },
    };
    const h = harness(() => Response.json(body, { status: 400 }));
    const { url } = await started(h.fetch);
    shim?.startTask(TASK);
    const answer = await post(url, PLAIN);
    expect([answer.status, answer.headers.get('content-type'), await answer.json()]).toEqual([
      400,
      'application/json',
      body,
    ]);
  });
});
