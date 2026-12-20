// The gateway's provider path (docs/plans/archive/extension-modules.md R18b, R19; A18, A19): src/daemon/modules/provider.ts
// with a fake host and a fake meter — the provider's container never llama.cpp's means: the request names
// `requireToolCall`, never a prefill; deltas pass on in order; the vendor's usage settles the meter.

import { describe, expect, it } from 'vitest';

import {
  providerChat,
  providerEmbed,
  type CallOutcome,
  type InstalledModule,
  type ProviderCallProps,
  type ProviderModelRef,
  type Reservation,
} from '../../src/daemon/modules/index.js';
import type { ChatRequest } from '../../src/shared/protocol.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { providerManifest, PROVIDER_MODEL } from '../helpers/modules.js';

const INSTALLED: InstalledModule = {
  manifest: parseModuleManifest(
    providerManifest({
      models: [
        PROVIDER_MODEL,
        { ...PROVIDER_MODEL, name: 'embed', kind: 'embedding', id: 'vendor.embed-v1', dimensions: 3, chat: undefined },
      ],
    }),
    'm',
    'fixture_provider',
  ),
  dir: '/m',
};
const MODEL = present(
  (INSTALLED.manifest as unknown as { models: ProviderModelRef['model'][] }).models[0],
  'models[0]',
);
const EMBED = present(
  (INSTALLED.manifest as unknown as { models: ProviderModelRef['model'][] }).models[1],
  'models[1]',
);
const REF: ProviderModelRef = {
  module: 'fixture_provider',
  installed: INSTALLED,
  model: MODEL,
  settings: { temperature: 0 },
};
const EMBED_REF: ProviderModelRef = { ...REF, model: EMBED, settings: {} };

type ProviderRequest = Parameters<ProviderCallProps['host']['provider']>[0];

/**
 * A fake host and meter recording every argument: the host's calls whole, `abandon` named 'props.abandon' only when it
 * is the very signal the props carry, and `onDelta` 'given' or 'none' (a call given none streams nothing, R34); each
 * reservation asked for; and each settle by the index of the reservation the fake issued — compared by identity, so -1
 * is a settle of any other object.
 */
function fakes(
  answer: (request: ProviderRequest) => Promise<CallOutcome>,
  reserve: 'ok' | 'budget' | 'corrupt' | 'disabled' = 'ok',
  ref: ProviderModelRef = REF,
) {
  const calls: unknown[] = [];
  const reserved: { module: string; conversation: string; usd: number }[] = [];
  const issued: Reservation[] = [];
  const settled: { reservation: number; usd: number | 'full' }[] = [];
  const logger = new RecordingLogger();
  const abandon = new AbortController().signal;
  let t = 0;
  const props: ProviderCallProps = {
    host: {
      provider: (request) => {
        calls.push({
          agent: request.agent,
          module: request.module,
          channel: request.channel,
          tool: request.tool,
          arguments: request.arguments,
          abandon: request.abandon === abandon ? 'props.abandon' : request.abandon,
          onDelta: request.onDelta === undefined ? 'none' : 'given',
        });
        return answer(request);
      },
    },
    meter: {
      reserve: (module, conversation, usd) => {
        reserved.push({ module, conversation, usd });
        if (reserve === 'budget')
          return Promise.resolve({ ok: false, reason: 'budget_exceeded', cap: 'day', limit: 2, spent: 2 });
        if (reserve === 'corrupt') return Promise.resolve({ ok: false, reason: 'budget_meter_unavailable' });
        if (reserve === 'disabled') return Promise.resolve({ ok: false, reason: 'not_enabled' });
        const reservation: Reservation = { module, conversation, usd, day: '2026-10-01', month: '2026-10' };
        issued.push(reservation);
        return Promise.resolve({ ok: true, reservation });
      },
      settle: (reservation, usd) => {
        settled.push({ reservation: issued.indexOf(reservation), usd });
        return Promise.resolve();
      },
    },
    logger,
    ref,
    agent: 'greet-1',
    channel: 'main',
    conversation: 'c',
    abandon,
    now: () => (t += 10),
  };
  return { props, calls, reserved, settled, logger };
}

const REQUEST: ChatRequest = { messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 };
const TOOLS = [
  { type: 'function' as const, function: { name: 'search', description: 'Search.', parameters: { type: 'object' } } },
];

/** The host call a chat of REQUEST makes, exactly: the agent named, for the host's lines (R2-DESIGN-007). */
const CHAT_CALL = {
  agent: 'greet-1',
  module: 'fixture_provider',
  channel: 'main',
  tool: 'chat',
  arguments: {
    model: 'vendor.small-model-v1',
    messages: REQUEST.messages,
    maxTokens: 100,
    settings: { temperature: 0 },
  },
  abandon: 'props.abandon',
  onDelta: 'given',
};
/** REQUEST's worst case (R18b): its messages are 32 bytes of JSON, maxTokens 100, at $0.15 per million of each:
 * (32 × 0.15 + 100 × 0.15) / 1e6 = $0.0000198. */
const CHAT_RESERVED = { module: 'fixture_provider', conversation: 'c', usd: 1.98e-5 };
/** An embed of ['a']'s worst case: '["a"]' is 5 bytes, maxTokens 0: 5 × 0.15 / 1e6 = $0.00000075. */
const EMBED_RESERVED = { module: 'fixture_provider', conversation: 'c', usd: 7.5e-7 };
/** One input and one output token at $0.15 per million each: (0.15 + 0.15) / 1e6. */
const ONE_AND_ONE_USD = 3e-7;
const NO_STATS = { ttfcMs: null, chunks: 0, promptTokens: null, completionTokens: null, cachedTokens: null };

const NO_USAGE = 'the call reported no usage: charged its whole reservation';
const BAD_USAGE = 'the call reported a usage that is not two token counts, each a safe integer of at least 0';
const BAD_DELTA = 'the provider streamed a delta that is not thinking, text or tool_args';

/** The module.failed line a provider call's failure is logged as: an agent's call, naming the agent (R35). */
function failed(tool: 'chat' | 'embed', reason: string, message: string) {
  return {
    level: 'error',
    event: 'module.failed',
    fields: { agent: 'greet-1', channel: 'main', module: 'fixture_provider', tool, reason, error: new Error(message) },
  };
}

describe('providerChat (R19)', () => {
  it("sends the model's exact id, the messages, the bound and the settings — no prefill message — and passes deltas on in order", async () => {
    const f = fakes((r) => {
      present(r.onDelta, 'r.onDelta')({ part: 'text', text: 'he' });
      present(r.onDelta, 'r.onDelta')({ part: 'text', text: 'llo' });
      return Promise.resolve({
        ok: true,
        result: { text: 'hello', toolCalls: [] },
        usage: { inputTokens: 10, outputTokens: 2 },
      });
    });
    const deltas: unknown[] = [];
    const out = await providerChat(f.props, REQUEST, (d) => deltas.push(d));
    expect(f.calls).toEqual([CHAT_CALL]);
    expect(deltas).toEqual([
      { part: 'text', text: 'he' },
      { part: 'text', text: 'llo' },
    ]);
    expect(out).toEqual({
      response: { ok: true, text: 'hello', toolCalls: [] },
      stats: { ttfcMs: 10, chunks: 2, promptTokens: 10, completionTokens: 2, cachedTokens: null },
    });
    expect(f.reserved).toEqual([CHAT_RESERVED]);
    // 10 input and 2 output tokens at $0.15 per million each: (1.5 + 0.3) / 1e6.
    expect(f.settled).toEqual([{ reservation: 0, usd: 1.8000000000000001e-6 }]);
    expect(f.logger.entries).toEqual([]);
  });

  it('names requireToolCall and the tools when a tool call is required, and answers truncated when none came', async () => {
    const f = fakes(() =>
      Promise.resolve({
        ok: true,
        result: { text: 'no', toolCalls: [] },
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    );
    const out = await providerChat(f.props, { ...REQUEST, tools: TOOLS, requireToolCall: true }, () => undefined);
    expect(f.calls).toEqual([
      {
        ...CHAT_CALL,
        arguments: {
          model: 'vendor.small-model-v1',
          messages: REQUEST.messages,
          maxTokens: 100,
          tools: TOOLS,
          requireToolCall: true,
          settings: { temperature: 0 },
        },
      },
    ]);
    expect(out).toEqual({
      response: {
        ok: false,
        reason: 'truncated',
        detail: 'a tool call was required and the provider answered with none',
      },
      stats: { ttfcMs: null, chunks: 0, promptTokens: 1, completionTokens: 1, cachedTokens: null },
    });
    // The worst case counts the tools too: 32 bytes of messages and 105 of tools, (137 × 0.15 + 100 × 0.15) / 1e6.
    expect(f.reserved).toEqual([{ ...CHAT_RESERVED, usd: 3.555e-5 }]);
    expect(f.settled).toEqual([{ reservation: 0, usd: ONE_AND_ONE_USD }]);
    expect(f.logger.entries).toEqual([]);
  });

  it('answers the tool call a required tool call brought back, whole, as any other answer', async () => {
    const searched = { id: 'c1', name: 'search', arguments: { q: 'x' } };
    const f = fakes(() =>
      Promise.resolve({
        ok: true,
        result: { text: '', toolCalls: [searched] },
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    );
    const out = await providerChat(f.props, { ...REQUEST, tools: TOOLS, requireToolCall: true }, () => undefined);
    expect(out).toEqual({
      response: { ok: true, text: '', toolCalls: [searched] },
      stats: { ttfcMs: null, chunks: 0, promptTokens: 1, completionTokens: 1, cachedTokens: null },
    });
    expect(f.calls).toEqual([
      {
        ...CHAT_CALL,
        arguments: {
          model: 'vendor.small-model-v1',
          messages: REQUEST.messages,
          maxTokens: 100,
          tools: TOOLS,
          requireToolCall: true,
          settings: { temperature: 0 },
        },
      },
    ]);
    expect(f.reserved).toEqual([{ ...CHAT_RESERVED, usd: 3.555e-5 }]);
    expect(f.settled).toEqual([{ reservation: 0, usd: ONE_AND_ONE_USD }]);
    expect(f.logger.entries).toEqual([]);
  });

  it("reserves a request's worst case by its UTF-8 bytes, not its characters: a non-ASCII message, and an embed text (R18b)", async () => {
    const f = fakes(() =>
      Promise.resolve({ ok: true, result: { text: 'x', toolCalls: [] }, usage: { inputTokens: 1, outputTokens: 1 } }),
    );
    const messages = [{ role: 'user' as const, content: 'é€😀' }];
    expect(await providerChat(f.props, { messages, maxTokens: 100 }, () => undefined)).toEqual({
      response: { ok: true, text: 'x', toolCalls: [] },
      stats: { ttfcMs: null, chunks: 0, promptTokens: 1, completionTokens: 1, cachedTokens: null },
    });
    expect(f.calls).toEqual([{ ...CHAT_CALL, arguments: { ...CHAT_CALL.arguments, messages } }]);
    // '[{"role":"user","content":""}]' is 30 bytes, and é, € and 😀 are 2, 3 and 4 more: 39 bytes (34 UTF-16 code
    // units, which would reserve 2.01e-5): (39 × 0.15 + 100 × 0.15) / 1e6.
    expect(f.reserved).toEqual([{ ...CHAT_RESERVED, usd: 2.0850000000000002e-5 }]);
    expect(f.settled).toEqual([{ reservation: 0, usd: ONE_AND_ONE_USD }]);
    expect(f.logger.entries).toEqual([]);
    const e = fakes(
      () => Promise.resolve({ ok: true, result: { vectors: [[1, 2, 3]] }, usage: { inputTokens: 1, outputTokens: 0 } }),
      'ok',
      EMBED_REF,
    );
    expect(await providerEmbed(e.props, { texts: ['€'], purpose: 'query' })).toEqual({
      ok: true,
      vectors: [[1, 2, 3]],
    });
    // '["€"]' is 4 bytes of ASCII and 3 of €: 7 bytes (5 code units, which would reserve 7.5e-7): 7 × 0.15 / 1e6.
    expect(e.reserved).toEqual([{ ...EMBED_RESERVED, usd: 1.0500000000000001e-6 }]);
    expect(e.settled).toEqual([{ reservation: 0, usd: 1.5e-7 }]);
    expect(e.logger.entries).toEqual([]);
  });

  it('a module whose manifest cost is not metered is reserved as a no-op, the call unencumbered (the s2 review R1-COVERAGE-013)', async () => {
    const ref: ProviderModelRef = {
      ...REF,
      installed: { ...INSTALLED, manifest: { ...INSTALLED.manifest, cost: { model: 'local' } } },
    };
    const f = fakes(
      () =>
        Promise.resolve({
          ok: true,
          result: { text: 'x', toolCalls: [] },
          usage: { inputTokens: 3, outputTokens: 1 },
        }),
      'ok',
      ref,
    );
    const out = await providerChat(f.props, REQUEST, () => undefined);
    expect(out).toEqual({
      response: { ok: true, text: 'x', toolCalls: [] },
      stats: { ttfcMs: null, chunks: 0, promptTokens: 3, completionTokens: 1, cachedTokens: null },
    });
    expect(f.calls).toEqual([CHAT_CALL]);
    expect(f.reserved).toEqual([]);
    expect(f.settled).toEqual([]);
    expect(f.logger.entries).toEqual([]);
  });

  it('asDelta passes a thinking, a text and a tool_args delta with a numeric index and a string name, and drops each other, logged bad_delta: tool_args with no name, tool_args with no index, null, a text that is not a string', async () => {
    const f = fakes((r) => {
      present(r.onDelta, 'r.onDelta')({ part: 'thinking', text: 'hm' });
      present(r.onDelta, 'r.onDelta')({ part: 'text', text: 'ok' });
      present(r.onDelta, 'r.onDelta')({ part: 'tool_args', index: 0, name: 'search', text: '{"q"' });
      present(r.onDelta, 'r.onDelta')({ part: 'tool_args', index: 0, text: '":"x"}' });
      present(r.onDelta, 'r.onDelta')({ part: 'tool_args', name: 'search', text: '":"x"}' });
      present(r.onDelta, 'r.onDelta')(null);
      present(r.onDelta, 'r.onDelta')({ part: 'text', text: 1 });
      return Promise.resolve({
        ok: true,
        result: { text: '', toolCalls: [{ id: 'c1', name: 'search', arguments: { q: 'x' } }] },
        usage: { inputTokens: 1, outputTokens: 1 },
      });
    });
    const deltas: unknown[] = [];
    const out = await providerChat(f.props, REQUEST, (d) => deltas.push(d));
    expect(deltas).toEqual([
      { part: 'thinking', text: 'hm' },
      { part: 'text', text: 'ok' },
      { part: 'tool_args', index: 0, name: 'search', text: '{"q"' },
    ]);
    expect(f.logger.entries).toEqual([
      failed('chat', 'bad_delta', BAD_DELTA),
      failed('chat', 'bad_delta', BAD_DELTA),
      failed('chat', 'bad_delta', BAD_DELTA),
      failed('chat', 'bad_delta', BAD_DELTA),
    ]);
    // Every delta line is a chunk (R34), a dropped one too; the first came 10 ms after the call started.
    expect(out).toEqual({
      response: { ok: true, text: '', toolCalls: [{ id: 'c1', name: 'search', arguments: { q: 'x' } }] },
      stats: { ttfcMs: 10, chunks: 7, promptTokens: 1, completionTokens: 1, cachedTokens: null },
    });
    expect(f.calls).toEqual([CHAT_CALL]);
    expect(f.reserved).toEqual([CHAT_RESERVED]);
    expect(f.settled).toEqual([{ reservation: 0, usd: ONE_AND_ONE_USD }]);
  });

  it('reserves the worst case before the call and settles it to the vendor usage × the price', async () => {
    const f = fakes(() =>
      Promise.resolve({
        ok: true,
        result: { text: 'x', toolCalls: [] },
        usage: { inputTokens: 1_000_000, outputTokens: 2_000_000 },
      }),
    );
    const out = await providerChat(f.props, REQUEST, () => undefined);
    expect(f.reserved).toEqual([CHAT_RESERVED]);
    // A million input and two million output tokens at $0.15 per million each: 0.15 + 0.3.
    expect(f.settled).toEqual([{ reservation: 0, usd: 0.45 }]);
    expect(out).toEqual({
      response: { ok: true, text: 'x', toolCalls: [] },
      stats: { ttfcMs: null, chunks: 0, promptTokens: 1_000_000, completionTokens: 2_000_000, cachedTokens: null },
    });
    expect(f.calls).toEqual([CHAT_CALL]);
    expect(f.logger.entries).toEqual([]);
  });

  it("charges the whole reservation when the vendor reports no usage, logged module.failed no_usage, and when the call fails, its failure logged once: the module's own here, with its detail; one the host ended and logged (logged: true) never again", async () => {
    const none = fakes(() => Promise.resolve({ ok: true, result: { text: 'x', toolCalls: [] } }));
    expect(await providerChat(none.props, REQUEST, () => undefined)).toEqual({
      response: { ok: true, text: 'x', toolCalls: [] },
      stats: NO_STATS,
    });
    expect(none.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(none.logger.entries).toEqual([failed('chat', 'no_usage', NO_USAGE)]);
    expect(none.calls).toEqual([CHAT_CALL]);
    expect(none.reserved).toEqual([CHAT_RESERVED]);
    // The module's own answer {ok: false}: nobody else has logged it.
    const refused = fakes(() =>
      Promise.resolve({ ok: false, reason: 'upstream_error', detail: 'the vendor answered 500' }),
    );
    expect(await providerChat(refused.props, REQUEST, () => undefined)).toEqual({
      response: { ok: false, reason: 'upstream_error', detail: 'the vendor answered 500' },
      stats: NO_STATS,
    });
    expect(refused.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(refused.logger.entries).toEqual([failed('chat', 'upstream_error', 'the vendor answered 500')]);
    expect(refused.calls).toEqual([CHAT_CALL]);
    expect(refused.reserved).toEqual([CHAT_RESERVED]);
    // The host's own bound ended it, and the host logged module.failed: a second line would be two for one event.
    const timedOut = fakes(() =>
      Promise.resolve({ ok: false, reason: 'timeout', detail: 'no chunk within 22000 ms', logged: true }),
    );
    expect(await providerChat(timedOut.props, REQUEST, () => undefined)).toEqual({
      response: { ok: false, reason: 'timeout', detail: 'no chunk within 22000 ms' },
      stats: NO_STATS,
    });
    expect(timedOut.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(timedOut.logger.entries).toEqual([]);
    expect(timedOut.calls).toEqual([CHAT_CALL]);
    expect(timedOut.reserved).toEqual([CHAT_RESERVED]);
  });

  it("logs a module's own failure once for a provider not metered too, with nothing to charge", async () => {
    const ref: ProviderModelRef = {
      ...REF,
      installed: { ...INSTALLED, manifest: { ...INSTALLED.manifest, cost: { model: 'local' } } },
    };
    const refused = fakes(
      () => Promise.resolve({ ok: false, reason: 'upstream_error', detail: 'the vendor answered 500' }),
      'ok',
      ref,
    );
    expect(await providerChat(refused.props, REQUEST, () => undefined)).toEqual({
      response: { ok: false, reason: 'upstream_error', detail: 'the vendor answered 500' },
      stats: NO_STATS,
    });
    expect(refused.logger.entries).toEqual([failed('chat', 'upstream_error', 'the vendor answered 500')]);
    expect([refused.reserved, refused.settled]).toEqual([[], []]);
    expect(refused.calls).toEqual([CHAT_CALL]);
  });

  it('charges the whole reservation, logged module.failed bad_usage, for a usage that is not two token counts each a safe integer of at least 0, and counts none of its tokens (the cleanup review R1-DESIGN-013)', async () => {
    for (const usage of [
      // What the host's JSON.parse makes of a module's `"inputTokens": 1e400`: Infinity.
      JSON.parse('{"inputTokens": 1e400, "outputTokens": 1}') as unknown,
      { inputTokens: 1, outputTokens: -Infinity },
      { inputTokens: Number.NaN, outputTokens: 1 },
      { inputTokens: 2 ** 53, outputTokens: 1 },
      { inputTokens: 1.5, outputTokens: 1 },
      { inputTokens: -1_000_000, outputTokens: 1 },
      { inputTokens: '1', outputTokens: 1 },
      { inputTokens: 1 },
      null,
      5,
    ]) {
      const f = fakes(() => Promise.resolve({ ok: true, result: { text: 'x', toolCalls: [] }, usage }));
      expect(await providerChat(f.props, REQUEST, () => undefined)).toEqual({
        response: { ok: true, text: 'x', toolCalls: [] },
        stats: NO_STATS,
      });
      expect(f.settled).toEqual([{ reservation: 0, usd: 'full' }]);
      expect(f.logger.entries).toEqual([failed('chat', 'bad_usage', `${BAD_USAGE}: charged its whole reservation`)]);
      expect(f.calls).toEqual([CHAT_CALL]);
      expect(f.reserved).toEqual([CHAT_RESERVED]);
    }
  });

  it('logs bad_usage for a module not metered too, counting none of its tokens, with nothing to charge', async () => {
    const ref: ProviderModelRef = {
      ...REF,
      installed: { ...INSTALLED, manifest: { ...INSTALLED.manifest, cost: { model: 'local' } } },
    };
    const f = fakes(
      () =>
        Promise.resolve({
          ok: true,
          result: { text: 'x', toolCalls: [] },
          usage: JSON.parse('{"inputTokens": 1e400, "outputTokens": 1}') as unknown,
        }),
      'ok',
      ref,
    );
    expect(await providerChat(f.props, REQUEST, () => undefined)).toEqual({
      response: { ok: true, text: 'x', toolCalls: [] },
      stats: NO_STATS,
    });
    expect(f.logger.entries).toEqual([failed('chat', 'bad_usage', BAD_USAGE)]);
    expect(f.reserved).toEqual([]);
    expect(f.settled).toEqual([]);
    expect(f.calls).toEqual([CHAT_CALL]);
  });

  it('settles a usage costing 9007199 USD, within the most the meter holds (9007199.25474099 USD), and charges one costing a dollar more, past it, its whole reservation, logged bad_usage (the cleanup review R1-DESIGN-013)', async () => {
    // At $1,000,000 per million tokens each token costs exactly $1.
    const ref: ProviderModelRef = {
      ...REF,
      model: { ...MODEL, prices: { ...MODEL.prices, inputUsdPerMTok: 1_000_000, outputUsdPerMTok: 1_000_000 } },
    };
    const answer = (inputTokens: number) => (): Promise<CallOutcome> =>
      Promise.resolve({ ok: true, result: { text: 'x', toolCalls: [] }, usage: { inputTokens, outputTokens: 0 } });
    const at = fakes(answer(9_007_199), 'ok', ref);
    expect(await providerChat(at.props, REQUEST, () => undefined)).toEqual({
      response: { ok: true, text: 'x', toolCalls: [] },
      stats: { ...NO_STATS, promptTokens: 9_007_199, completionTokens: 0 },
    });
    expect(at.settled).toEqual([{ reservation: 0, usd: 9_007_199 }]);
    expect(at.logger.entries).toEqual([]);
    // 32 bytes and 100 tokens at $1 each.
    expect(at.reserved).toEqual([{ ...CHAT_RESERVED, usd: 132 }]);
    const past = fakes(answer(9_007_200), 'ok', ref);
    expect(await providerChat(past.props, REQUEST, () => undefined)).toEqual({
      response: { ok: true, text: 'x', toolCalls: [] },
      stats: { ...NO_STATS, promptTokens: 9_007_200, completionTokens: 0 },
    });
    expect(past.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(past.logger.entries).toEqual([
      failed(
        'chat',
        'bad_usage',
        "the call's usage of 9007200 input and 0 output tokens costs 9007200 USD, more than the meter holds (9007199.25474099 USD): charged its whole reservation",
      ),
    ]);
    expect(past.reserved).toEqual([{ ...CHAT_RESERVED, usd: 132 }]);
    expect([...at.calls, ...past.calls]).toEqual([CHAT_CALL, CHAT_CALL]);
  });

  it("answers the host's module_unavailable for a container that exited mid-call as the model contract's unavailable, keeping the detail", async () => {
    // The host ends every call in flight as module_unavailable when its container dies (R34); a ChatResponse may
    // not carry that reason (the s2 review R1-DESIGN-087) — the agent sees `unavailable`, the detail unchanged.
    const exited = fakes(() =>
      Promise.resolve({ ok: false, reason: 'module_unavailable', detail: 'container died mid-call', logged: true }),
    );
    expect(await providerChat(exited.props, REQUEST, () => undefined)).toEqual({
      response: { ok: false, reason: 'unavailable', detail: 'container died mid-call' },
      stats: NO_STATS,
    });
    expect(exited.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    // The host logged module.failed as it ended the call: nothing more here.
    expect(exited.logger.entries).toEqual([]);
    expect(exited.calls).toEqual([CHAT_CALL]);
    expect(exited.reserved).toEqual([CHAT_RESERVED]);
  });

  it("answers the host's unknown_outcome for a consequential call's lost write as unavailable, keeping the detail", async () => {
    // A consequential call whose container died before its answer is ended unknown_outcome (R12 (c)) — outside
    // MODEL_FAILURE_REASONS, so it too reaches the agent as unavailable, the detail keeping what the host said.
    const lost = fakes(() =>
      Promise.resolve({ ok: false, reason: 'unknown_outcome', detail: 'the daemon stopped', logged: true }),
    );
    expect(await providerChat(lost.props, REQUEST, () => undefined)).toEqual({
      response: { ok: false, reason: 'unavailable', detail: 'the daemon stopped' },
      stats: NO_STATS,
    });
    expect(lost.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(lost.logger.entries).toEqual([]);
    expect(lost.calls).toEqual([CHAT_CALL]);
    expect(lost.reserved).toEqual([CHAT_RESERVED]);
  });

  it('answers budget_exceeded and budget_meter_unavailable as ModelFailureReasons, calling no provider', async () => {
    const over = fakes(() => Promise.resolve({ ok: true, result: {} }), 'budget');
    expect(await providerChat(over.props, REQUEST, () => undefined)).toEqual({
      response: { ok: false, reason: 'budget_exceeded', detail: 'the day cap of 2 USD would be passed (2 USD spent)' },
      stats: NO_STATS,
    });
    const corrupt = fakes(() => Promise.resolve({ ok: true, result: {} }), 'corrupt');
    expect(await providerChat(corrupt.props, REQUEST, () => undefined)).toEqual({
      response: { ok: false, reason: 'budget_meter_unavailable', detail: 'metering.json does not parse' },
      stats: NO_STATS,
    });
    expect([...over.calls, ...corrupt.calls]).toEqual([]);
    expect([...over.reserved, ...corrupt.reserved]).toEqual([CHAT_RESERVED, CHAT_RESERVED]);
    expect([...over.settled, ...corrupt.settled]).toEqual([]);
    // The meter logs its own refusal: a second line here would be two lines for one event (R35).
    expect([...over.logger.entries, ...corrupt.logger.entries]).toEqual([]);
  });

  it('answers a metered module the meter does not hold enabled unavailable, calling no provider and charging nothing (R18b: it stays disabled until the user opts in)', async () => {
    const disabled = fakes(() => Promise.resolve({ ok: true, result: { text: 'x', toolCalls: [] } }), 'disabled');
    expect(await providerChat(disabled.props, REQUEST, () => undefined)).toEqual({
      response: { ok: false, reason: 'unavailable', detail: 'module fixture_provider is not enabled' },
      stats: NO_STATS,
    });
    expect(disabled.calls).toEqual([]);
    expect(disabled.reserved).toEqual([CHAT_RESERVED]);
    expect(disabled.settled).toEqual([]);
    expect(disabled.logger.entries).toEqual([]);
    const embed = fakes(() => Promise.resolve({ ok: true, result: { vectors: [[1, 2, 3]] } }), 'disabled', EMBED_REF);
    expect(await providerEmbed(embed.props, { texts: ['a'], purpose: 'query' })).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: 'module fixture_provider is not enabled',
    });
    expect(embed.calls).toEqual([]);
    expect(embed.reserved).toEqual([EMBED_RESERVED]);
    expect(embed.settled).toEqual([]);
    expect(embed.logger.entries).toEqual([]);
  });

  it('logs a delta that is not a model-streaming piece and passes it on no further; answers bad_response for a result without {text, toolCalls}', async () => {
    const f = fakes((r) => {
      present(r.onDelta, 'r.onDelta')({ part: 'image', data: 'x' });
      return Promise.resolve({ ok: true, result: { text: 'x' }, usage: { inputTokens: 1, outputTokens: 1 } });
    });
    const deltas: unknown[] = [];
    const out = await providerChat(f.props, REQUEST, (d) => deltas.push(d));
    expect(deltas).toEqual([]);
    expect(f.logger.entries).toEqual([failed('chat', 'bad_delta', BAD_DELTA)]);
    expect(out).toEqual({
      response: { ok: false, reason: 'bad_response', detail: 'the provider answered with no {text, toolCalls}' },
      stats: { ttfcMs: 10, chunks: 1, promptTokens: 1, completionTokens: 1, cachedTokens: null },
    });
    expect(f.calls).toEqual([CHAT_CALL]);
    expect(f.reserved).toEqual([CHAT_RESERVED]);
    expect(f.settled).toEqual([{ reservation: 0, usd: ONE_AND_ONE_USD }]);
  });

  it("passes a provider's tool calls through when each has an id, a name and an object of arguments", async () => {
    const call = { id: 'c1', name: 'search', arguments: { q: 'x' } };
    const answered = (result: unknown) => (): Promise<CallOutcome> =>
      Promise.resolve({ ok: true, result, usage: { inputTokens: 1, outputTokens: 1 } });
    const f = fakes(answered({ text: '', toolCalls: [call] }));
    expect(await providerChat(f.props, REQUEST, () => undefined)).toEqual({
      response: { ok: true, text: '', toolCalls: [call] },
      stats: { ttfcMs: null, chunks: 0, promptTokens: 1, completionTokens: 1, cachedTokens: null },
    });
    expect(f.calls).toEqual([CHAT_CALL]);
    expect(f.reserved).toEqual([CHAT_RESERVED]);
    expect(f.settled).toEqual([{ reservation: 0, usd: ONE_AND_ONE_USD }]);
    expect(f.logger.entries).toEqual([]);
    // Every call is checked, not only the first: a valid one beside any of these is refused the same way.
    for (const bad of [
      { ...call, arguments: '{"q":"x"}' },
      { ...call, arguments: null },
      { ...call, arguments: ['x'] },
      { name: 'search', arguments: { q: 'x' } },
      { ...call, id: 1 },
      { id: 'c1', arguments: { q: 'x' } },
      { ...call, name: null },
      null,
    ]) {
      const refused = fakes(answered({ text: '', toolCalls: [call, bad] }));
      expect(await providerChat(refused.props, REQUEST, () => undefined)).toEqual({
        response: { ok: false, reason: 'bad_response', detail: 'the provider answered with no {text, toolCalls}' },
        stats: { ttfcMs: null, chunks: 0, promptTokens: 1, completionTokens: 1, cachedTokens: null },
      });
      expect(refused.calls).toEqual([CHAT_CALL]);
      expect(refused.reserved).toEqual([CHAT_RESERVED]);
      expect(refused.settled).toEqual([{ reservation: 0, usd: ONE_AND_ONE_USD }]);
      expect(refused.logger.entries).toEqual([]);
    }
    // And one whose result is not even the {text, toolCalls} shape is refused the same way.
    for (const result of [{ answer: 'forty-two' }, { text: 'x', toolCalls: 'none' }, null]) {
      const shapeless = fakes(answered(result));
      expect(await providerChat(shapeless.props, REQUEST, () => undefined)).toEqual({
        response: { ok: false, reason: 'bad_response', detail: 'the provider answered with no {text, toolCalls}' },
        stats: { ttfcMs: null, chunks: 0, promptTokens: 1, completionTokens: 1, cachedTokens: null },
      });
      expect(shapeless.calls).toEqual([CHAT_CALL]);
      expect(shapeless.reserved).toEqual([CHAT_RESERVED]);
      expect(shapeless.settled).toEqual([{ reservation: 0, usd: ONE_AND_ONE_USD }]);
      expect(shapeless.logger.entries).toEqual([]);
    }
  });
});

describe('providerEmbed (R19)', () => {
  /** The host call an embed of `texts` makes, exactly: the agent named, for the host's lines (R2-DESIGN-007). */
  const embedCall = (texts: readonly string[], purpose: 'query' | 'document') => ({
    agent: 'greet-1',
    module: 'fixture_provider',
    channel: 'main',
    tool: 'embed',
    arguments: { model: 'vendor.embed-v1', texts, purpose },
    abandon: 'props.abandon',
    // An embed streams nothing (R34): given no onDelta, a delta on it fails the module at the host.
    onDelta: 'none',
  });

  it('refuses an embedding whose provider call failed, with the failure carried through and logged once; reserves and settles its metered cost', async () => {
    const refused = fakes(
      () => Promise.resolve({ ok: false, reason: 'upstream_error', detail: 'the vendor answered 500' }),
      'ok',
      EMBED_REF,
    );
    expect(await providerEmbed(refused.props, { texts: ['a'], purpose: 'query' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: 'the vendor answered 500',
    });
    expect(refused.reserved).toEqual([EMBED_RESERVED]);
    expect(refused.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(refused.logger.entries).toEqual([failed('embed', 'upstream_error', 'the vendor answered 500')]);
    expect(refused.calls).toEqual([embedCall(['a'], 'query')]);
    const timedOut = fakes(
      () => Promise.resolve({ ok: false, reason: 'timeout', detail: 'no chunk within 22000 ms', logged: true }),
      'ok',
      EMBED_REF,
    );
    expect(await providerEmbed(timedOut.props, { texts: ['a'], purpose: 'query' })).toEqual({
      ok: false,
      reason: 'timeout',
      detail: 'no chunk within 22000 ms',
    });
    expect(timedOut.reserved).toEqual([EMBED_RESERVED]);
    expect(timedOut.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(timedOut.logger.entries).toEqual([]);
    expect(timedOut.calls).toEqual([embedCall(['a'], 'query')]);
    const exited = fakes(
      () =>
        Promise.resolve({ ok: false, reason: 'module_unavailable', detail: 'container died mid-call', logged: true }),
      'ok',
      EMBED_REF,
    );
    expect(await providerEmbed(exited.props, { texts: ['a'], purpose: 'query' })).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: 'container died mid-call',
    });
    expect(exited.reserved).toEqual([EMBED_RESERVED]);
    expect(exited.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(exited.logger.entries).toEqual([]);
    expect(exited.calls).toEqual([embedCall(['a'], 'query')]);
    const budget = fakes(() => Promise.resolve({ ok: true, result: {} }), 'budget', EMBED_REF);
    expect(await providerEmbed(budget.props, { texts: ['a'], purpose: 'query' })).toEqual({
      ok: false,
      reason: 'budget_exceeded',
      detail: 'the day cap of 2 USD would be passed (2 USD spent)',
    });
    expect(budget.reserved).toEqual([EMBED_RESERVED]);
    expect(budget.settled).toEqual([]);
    expect(budget.logger.entries).toEqual([]);
    expect(budget.calls).toEqual([]);
  });

  it("charges an embedding's whole reservation, logged module.failed naming tool embed, when it reported no usage or a bad one (the cleanup review R1-DESIGN-014)", async () => {
    const vectors = [[1, 2, 3]];
    const none = fakes(() => Promise.resolve({ ok: true, result: { vectors } }), 'ok', EMBED_REF);
    expect(await providerEmbed(none.props, { texts: ['a'], purpose: 'query' })).toEqual({ ok: true, vectors });
    expect(none.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(none.logger.entries).toEqual([failed('embed', 'no_usage', NO_USAGE)]);
    expect(none.reserved).toEqual([EMBED_RESERVED]);
    expect(none.calls).toEqual([embedCall(['a'], 'query')]);
    const bad = fakes(
      () => Promise.resolve({ ok: true, result: { vectors }, usage: { inputTokens: -1, outputTokens: 0 } }),
      'ok',
      EMBED_REF,
    );
    expect(await providerEmbed(bad.props, { texts: ['a'], purpose: 'query' })).toEqual({ ok: true, vectors });
    expect(bad.settled).toEqual([{ reservation: 0, usd: 'full' }]);
    expect(bad.logger.entries).toEqual([failed('embed', 'bad_usage', `${BAD_USAGE}: charged its whole reservation`)]);
    expect(bad.reserved).toEqual([EMBED_RESERVED]);
    expect(bad.calls).toEqual([embedCall(['a'], 'query')]);
  });

  it('refuses bad_response an embedding result whose vectors are not each an array of exactly the dimensions in numbers, or are not an array at all', async () => {
    for (const vectors of ['no', [1, 2, 3], [[1, 2, 3, 4]], [[1, 2]], [[1, 'x', 3]], [null]]) {
      const f = fakes(
        () => Promise.resolve({ ok: true, result: { vectors }, usage: { inputTokens: 1, outputTokens: 0 } }),
        'ok',
        EMBED_REF,
      );
      expect(await providerEmbed(f.props, { texts: ['a'], purpose: 'query' })).toEqual({
        ok: false,
        reason: 'bad_response',
        detail: 'the provider answered with no 1 vectors of 3 numbers',
      });
      expect(f.reserved).toEqual([EMBED_RESERVED]);
      // One input token at $0.15 per million.
      expect(f.settled).toEqual([{ reservation: 0, usd: 1.5e-7 }]);
      expect(f.logger.entries).toEqual([]);
      expect(f.calls).toEqual([embedCall(['a'], 'query')]);
    }
    const shapeless = fakes(
      () => Promise.resolve({ ok: true, result: null, usage: { inputTokens: 1, outputTokens: 0 } }),
      'ok',
      EMBED_REF,
    );
    expect(await providerEmbed(shapeless.props, { texts: ['a'], purpose: 'query' })).toEqual({
      ok: false,
      reason: 'bad_response',
      detail: 'the provider answered with no 1 vectors of 3 numbers',
    });
    expect(shapeless.calls).toEqual([embedCall(['a'], 'query')]);
    expect(shapeless.reserved).toEqual([EMBED_RESERVED]);
    expect(shapeless.settled).toEqual([{ reservation: 0, usd: 1.5e-7 }]);
    expect(shapeless.logger.entries).toEqual([]);
  });

  it("sends the texts and the purpose, and checks one vector of the model's dimensions per text", async () => {
    const f = fakes(
      () =>
        Promise.resolve({
          ok: true,
          result: {
            vectors: [
              [1, 2, 3],
              [4, 5, 6],
            ],
          },
          usage: { inputTokens: 4, outputTokens: 0 },
        }),
      'ok',
      EMBED_REF,
    );
    const out = await providerEmbed(f.props, { texts: ['a', 'b'], purpose: 'document' });
    expect(f.calls).toEqual([embedCall(['a', 'b'], 'document')]);
    expect(out).toEqual({
      ok: true,
      vectors: [
        [1, 2, 3],
        [4, 5, 6],
      ],
    });
    // '["a","b"]' is 9 bytes: 9 × 0.15 / 1e6; and 4 input tokens settle it to 4 × 0.15 / 1e6.
    expect(f.reserved).toEqual([{ ...EMBED_RESERVED, usd: 1.3499999999999998e-6 }]);
    expect(f.settled).toEqual([{ reservation: 0, usd: 6e-7 }]);
    expect(f.logger.entries).toEqual([]);
    // A vector too few for the texts, and one too many, each of the model's dimensions: each reserved by its texts'
    // bytes ('["a","b"]' 9, '["a"]' 5) and settled to its one input token.
    for (const [texts, vectors, detail, usd] of [
      [['a', 'b'], [[1, 2, 3]], 'the provider answered with no 2 vectors of 3 numbers', 1.3499999999999998e-6],
      [
        ['a'],
        [
          [1, 2, 3],
          [4, 5, 6],
        ],
        'the provider answered with no 1 vectors of 3 numbers',
        7.5e-7,
      ],
    ] as const) {
      const miscounted = fakes(
        () => Promise.resolve({ ok: true, result: { vectors }, usage: { inputTokens: 1, outputTokens: 0 } }),
        'ok',
        EMBED_REF,
      );
      expect(await providerEmbed(miscounted.props, { texts, purpose: 'query' })).toEqual({
        ok: false,
        reason: 'bad_response',
        detail,
      });
      expect(miscounted.calls).toEqual([embedCall(texts, 'query')]);
      expect(miscounted.reserved).toEqual([{ ...EMBED_RESERVED, usd }]);
      expect(miscounted.settled).toEqual([{ reservation: 0, usd: 1.5e-7 }]);
      expect(miscounted.logger.entries).toEqual([]);
    }
  });
});
