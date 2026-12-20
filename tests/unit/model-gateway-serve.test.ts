// `serveChatCompletion`, the one function the agent route and Cloud Connect 6's relayed requests share (the web plan
// cloud-connect-inference.md R40; docs/plans/archive/openai-compatible-endpoint.md R13, R14, R20): over a recording answer, with
// the keep-alive timer injected, so a caller other than the HTTP route gets the same bytes and the same waits.

import { describe, expect, it } from 'vitest';

import type { ChatCall } from '../../src/daemon/agents/index.js';
import type { CallOutput } from '../../src/daemon/model-gateway/index.js';
import { serveChatCompletion, type ChatAnswer } from '../../src/daemon/model-gateway/serve.js';
import {
  CompletionStream,
  FAILURE_STATUS,
  completionBody,
  completionId,
  finishReasonOf,
  parseOpenAiChat,
} from '../../src/daemon/model-gateway/openai.js';
import { RecordingLogger } from '../helpers/fakes.js';

const BOUNDS = { model: 'qwen3-8b-q4_k_m', maxTokens: 4096, thinking: false };
const NOW = 1_700_000_000_000;
const STATS = { ttfcMs: 5, chunks: 1, promptTokens: 3, completionTokens: 2, cachedTokens: 0 };
const OK: ChatCall = {
  response: { ok: true, text: 'hello', toolCalls: [] },
  call: '00f067aa0ba902b7',
  stats: STATS,
  finishReason: 'stop',
};

/** An answer that records what it was given, in order. */
function recorder(): ChatAnswer & { readonly log: string[] } {
  const log: string[] = [];
  return {
    log,
    json: (status, body, headers) => {
      log.push(`json ${String(status)} ${JSON.stringify(body)} ${JSON.stringify(headers ?? {})}`);
    },
    head: () => {
      log.push('head');
    },
    write: (text) => {
      log.push(`write ${text}`);
    },
    end: () => {
      log.push('end');
    },
    open: () => true,
  };
}

/** A timer the test fires by hand, recording when it is started and stopped. */
function timers(): {
  readonly every: (ms: number, tick: () => void) => () => void;
  readonly fire: () => void;
  readonly events: string[];
} {
  const events: string[] = [];
  let current: (() => void) | undefined;
  return {
    events,
    every: (ms, tick) => {
      events.push(`start ${String(ms)}`);
      current = tick;
      return () => {
        events.push('stop');
        current = undefined;
      };
    },
    fire: () => {
      current?.();
    },
  };
}

describe('serveChatCompletion (R40)', () => {
  it('answers a whole chat.completion as JSON, the call given the translated body and the bounds', async () => {
    const answer = recorder();
    const t = timers();
    const bodies: unknown[] = [];
    await serveChatCompletion(
      { logger: new RecordingLogger(), now: () => NOW, every: t.every },
      (body, _closed, onOutput, dropped) => {
        bodies.push({ body, streams: onOutput !== undefined, dropped });
        return Promise.resolve(OK);
      },
      BOUNDS,
      { model: BOUNDS.model, messages: [{ role: 'user', content: 'hi' }] },
      answer,
      new AbortController().signal,
    );
    const request = { model: BOUNDS.model, messages: [{ role: 'user', content: 'hi' }] };
    expect(bodies).toEqual([{ body: parseOpenAiChat(request, BOUNDS).body, streams: false, dropped: 0 }]);
    expect(bodies[0]).toMatchObject({ body: { messages: [{ role: 'user', content: 'hi' }] } });
    expect(answer.log).toHaveLength(1);
    expect(JSON.parse(answer.log[0]?.split(' ')[2] ?? '')).toMatchObject({
      object: 'chat.completion',
      created: NOW / 1000,
      model: BOUNDS.model,
      choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
    });
    expect(t.events).toEqual([]);
  });

  const REMOTE = { ...BOUNDS, lowersMaxTokens: true as const };
  const ASKED = { model: BOUNDS.model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 32_000 };
  const LOWERED_LOG = {
    level: 'info',
    event: 'model.max_tokens_lowered',
    fields: { model: BOUNDS.model, asked: 32_000, served: 4096 },
  };
  /** One remote call over `request`, answered by `done`, streaming its text when asked: the bodies, log and answer. */
  async function remoteServe(
    request: Record<string, unknown>,
    done: ChatCall = OK,
  ): Promise<{ bodies: unknown[]; logger: RecordingLogger; log: string[] }> {
    const logger = new RecordingLogger();
    const answer = recorder();
    const bodies: unknown[] = [];
    await serveChatCompletion(
      { logger, now: () => NOW, every: timers().every },
      (body, _closed, onOutput) => {
        bodies.push(body);
        onOutput?.({ part: 'begin' }, done.call);
        onOutput?.({ part: 'text', text: 'hello' }, done.call);
        return Promise.resolve(done);
      },
      REMOTE,
      request,
      answer,
      new AbortController().signal,
    );
    return { bodies, logger, log: answer.log };
  }
  /** The whole JSON answer `serveChatCompletion` writes for OK with `usage`. */
  const jsonLine = (usage: unknown): string =>
    `json 200 ${JSON.stringify(
      completionBody(
        { id: completionId(OK.call), created: NOW / 1000, model: BOUNDS.model },
        { ok: true, text: 'hello', toolCalls: [] },
        finishReasonOf('stop', []),
        usage as Parameters<typeof completionBody>[3],
      ),
    )} {}`;
  /** The whole stream written for OK's "hello" with `usage` (undefined: no usage chunk). */
  function streamLines(usage: Parameters<typeof completionBody>[3]): string[] {
    const expected = recorder();
    const stream = new CompletionStream(expected, BOUNDS.model, NOW / 1000);
    stream.begin();
    stream.delta({ part: 'text', text: 'hello' }, OK.call);
    stream.finish(OK.call, { ok: true, text: 'hello', toolCalls: [] }, finishReasonOf('stop', []), usage);
    return expected.log;
  }
  const COUNTS = {
    prompt_tokens: 3,
    completion_tokens: 2,
    total_tokens: 5,
    prompt_tokens_details: { cached_tokens: 0 },
  };

  it("serves a remote caller's max_tokens over the bound at the bound, logged and said in usage (cloud-connect-inference D332)", async () => {
    const t = await remoteServe(ASKED);
    expect(t.bodies).toEqual([{ messages: [{ role: 'user', content: 'hi' }], maxTokens: 4096 }]);
    expect(t.logger.entries).toEqual([LOWERED_LOG]);
    expect(t.log).toEqual([jsonLine({ ...COUNTS, max_tokens_served: 4096 })]);
  });

  it('streamed with include_usage: lowered, logged, and the usage chunk says it (D332)', async () => {
    const t = await remoteServe({ ...ASKED, stream: true, stream_options: { include_usage: true } });
    expect(t.bodies).toEqual([{ messages: [{ role: 'user', content: 'hi' }], maxTokens: 4096 }]);
    expect(t.logger.entries).toEqual([LOWERED_LOG]);
    expect(t.log).toEqual(streamLines({ ...COUNTS, max_tokens_served: 4096 }));
  });

  it('streamed without include_usage, or with no counts: lowered and logged, the answer carrying no usage (D332)', async () => {
    const streamed = await remoteServe({ ...ASKED, stream: true });
    expect(streamed.bodies).toEqual([{ messages: [{ role: 'user', content: 'hi' }], maxTokens: 4096 }]);
    expect(streamed.logger.entries).toEqual([LOWERED_LOG]);
    expect(streamed.log).toEqual(streamLines(undefined));
    const uncounted = await remoteServe(ASKED, {
      ...OK,
      stats: { ...STATS, promptTokens: null, completionTokens: null, cachedTokens: null },
    });
    expect(uncounted.logger.entries).toEqual([LOWERED_LOG]);
    expect(uncounted.log).toEqual([jsonLine(undefined)]);
  });

  it('at or under the bound: as asked, no log line, no max_tokens_served (D332)', async () => {
    const t = await remoteServe({ ...ASKED, max_tokens: 100 });
    expect(t.bodies).toEqual([{ messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 }]);
    expect(t.logger.entries).toEqual([]);
    expect(t.log).toEqual([jsonLine(COUNTS)]);
  });

  it('a request the call refuses is never logged as lowered (D332)', async () => {
    const logger = new RecordingLogger();
    await expect(
      serveChatCompletion(
        { logger, now: () => NOW, every: timers().every },
        () => Promise.reject(new Error('refused')),
        REMOTE,
        ASKED,
        recorder(),
        new AbortController().signal,
      ),
    ).rejects.toThrow('refused');
    expect(logger.entries).toEqual([]);
  });

  it('streams: the head at begin, keep-alives from the injected timer while waiting, stopped at the first delta', async () => {
    const answer = recorder();
    const t = timers();
    await serveChatCompletion(
      { logger: new RecordingLogger(), now: () => NOW, every: t.every },
      (_body, _closed, onOutput) => {
        const output = (each: CallOutput): void => onOutput?.(each, OK.call);
        output({ part: 'begin' });
        t.fire();
        t.fire();
        output({ part: 'text', text: 'hello' });
        t.fire();
        return Promise.resolve(OK);
      },
      BOUNDS,
      { model: BOUNDS.model, messages: [{ role: 'user', content: 'hi' }], stream: true },
      answer,
      new AbortController().signal,
    );
    expect(t.events).toEqual(['start 10000', 'stop']);
    expect(answer.log.slice(0, 3)).toEqual(['head', 'write : keep-alive\n\n', 'write : keep-alive\n\n']);
    expect(answer.log.at(-1)).toBe('end');
    expect(answer.log.filter((each) => each === 'write : keep-alive\n\n')).toHaveLength(2);
  });

  it("stops the wait's timer when the caller hangs up, while the call still waits", async () => {
    const answer = recorder();
    const t = timers();
    const closed = new AbortController();
    const releases: ((done: ChatCall) => void)[] = [];
    const served = serveChatCompletion(
      { logger: new RecordingLogger(), now: () => NOW, every: t.every },
      (_body, _signal, onOutput) => {
        onOutput?.({ part: 'begin' }, OK.call);
        return new Promise((resolve) => {
          releases.push(resolve);
        });
      },
      BOUNDS,
      { model: BOUNDS.model, messages: [{ role: 'user', content: 'hi' }], stream: true },
      answer,
      closed.signal,
    );
    expect(t.events).toEqual(['start 10000']);
    closed.abort();
    expect(t.events).toEqual(['start 10000', 'stop']);
    releases[0]?.({ ...OK, response: { ok: false, reason: 'timeout', detail: 'the caller left' } });
    await served;
    expect(t.events).toEqual(['start 10000', 'stop']);
  });

  it('answers a failure before any head with its status, OpenAI error and x-should-retry: false (R14)', async () => {
    const answer = recorder();
    await serveChatCompletion(
      { logger: new RecordingLogger(), now: () => NOW, every: timers().every },
      () =>
        Promise.resolve({
          ...OK,
          response: { ok: false, reason: 'unavailable', detail: 'the model server could not be reached' },
        }),
      BOUNDS,
      { model: BOUNDS.model, messages: [{ role: 'user', content: 'hi' }] },
      answer,
      new AbortController().signal,
    );
    expect(answer.log).toHaveLength(1);
    expect(answer.log[0]?.startsWith(`json ${String(FAILURE_STATUS.unavailable)} `)).toBe(true);
    expect(answer.log[0]).toContain('"code":"unavailable"');
    expect(answer.log[0]?.endsWith('{"x-should-retry":"false"}')).toBe(true);
  });
});
