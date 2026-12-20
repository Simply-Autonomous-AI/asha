// The opt-in live check's logic (docs/plans/archive/extension-modules.md R18a, R19, R20; A18, A20): src/daemon/modules/live.ts
// against a fake module host that records every call — nothing here reaches a vendor.

import { describe, expect, it } from 'vitest';

import {
  LIVE_CHANNEL,
  LIVE_TOOL,
  liveCheck,
  livePassed,
  type CallOutcome,
  type InstalledModule,
} from '../../src/daemon/modules/index.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { cloudToolManifest, pluginManifest, providerManifest, PROVIDER_MODEL } from '../helpers/modules.js';

const installed = (raw: Record<string, unknown>): InstalledModule => ({
  manifest: parseModuleManifest(raw, 'module.json', String(raw['id'])),
  dir: '/m',
});

type Host = Parameters<typeof liveCheck>[0]['host'];

/** A call's `abandon` as recorded: 'never aborted' when it is a signal not aborted, else the value itself. */
const signalOf = (abandon: AbortSignal): unknown =>
  abandon instanceof AbortSignal && !abandon.aborted ? 'never aborted' : abandon;

/**
 * A fake module host recording every request whole: its module and channel, the agent its lines name (R35; the cleanup
 * review R2-DESIGN-007), the tool and arguments, a tool call's bound and whether it is consequential, `abandon` as a
 * signal not aborted, and a provider call's `onDelta` 'given' or 'none' (only a chat streams, R34). Each provider call
 * is answered from `answers` by its tool — a list is answered in order, one entry per call — and each tool call too.
 */
function host(answers: Record<string, CallOutcome | readonly CallOutcome[]>) {
  const calls: unknown[] = [];
  const answer = (tool: string): Promise<CallOutcome> => {
    const scripted = present(answers[tool], `answers[${tool}]`);
    if (!Array.isArray(scripted)) return Promise.resolve(scripted as CallOutcome);
    const next = present((scripted as CallOutcome[]).shift(), `the next answer to ${tool}`);
    return Promise.resolve(next);
  };
  const recorded: Host = {
    acquire: (module, channel) => {
      calls.push({ op: 'acquire', module, channel });
      return Promise.resolve();
    },
    release: (module, channel) => {
      calls.push({ op: 'release', module, channel });
      return Promise.resolve();
    },
    provider: (r) => {
      calls.push({
        op: 'provider',
        agent: r.agent,
        module: r.module,
        channel: r.channel,
        tool: r.tool,
        arguments: r.arguments,
        onDelta: r.onDelta === undefined ? 'none' : 'given',
        abandon: signalOf(r.abandon),
      });
      return answer(r.tool);
    },
    call: (r) => {
      calls.push({
        op: 'call',
        agent: r.agent,
        module: r.module,
        channel: r.channel,
        tool: r.tool,
        arguments: r.arguments,
        timeoutMs: r.timeoutMs,
        consequential: r.consequential,
        ...(r.idempotencyKey === undefined ? {} : { idempotencyKey: r.idempotencyKey }),
        abandon: signalOf(r.abandon),
      });
      return answer(r.tool);
    },
  };
  return { calls, host: recorded };
}

const ACQUIRE = { op: 'acquire', module: 'fixture_provider', channel: LIVE_CHANNEL };
const RELEASE = { op: 'release', module: 'fixture_provider', channel: LIVE_CHANNEL };

/** The lifecycle read of `model`, before any chat with it (R20): not streamed. */
const lifecycleCall = (model: string) => ({
  op: 'provider',
  agent: 'live-check',
  module: 'fixture_provider',
  channel: LIVE_CHANNEL,
  tool: 'lifecycle',
  arguments: { model },
  onDelta: 'none',
  abandon: 'never aborted',
});

/** The one chat with `model` the check sends (R19): a required call of LIVE_TOOL, streamed, the model's settings. */
const chatCall = (model: string, settings: Record<string, unknown> = { temperature: 0 }) => ({
  op: 'provider',
  agent: 'live-check',
  module: 'fixture_provider',
  channel: LIVE_CHANNEL,
  tool: 'chat',
  arguments: {
    model,
    messages: [{ role: 'user', content: 'Say hello to the user with the reply tool.' }],
    maxTokens: 64,
    tools: [LIVE_TOOL],
    requireToolCall: true,
    settings,
  },
  onDelta: 'given',
  abandon: 'never aborted',
});

const ACTIVE: CallOutcome = { ok: true, result: { status: 'ACTIVE' } };
const HONOURED: CallOutcome = {
  ok: true,
  result: { text: '', toolCalls: [{ id: 'c', name: 'reply', arguments: { text: 'Hello' } }] },
  usage: { inputTokens: 12, outputTokens: 3 },
};

describe('the live check (R18a, R19, R20)', () => {
  it('refuses a metered module whose manifest lacks cost.approved before any call: the host is never touched', async () => {
    const h = host({});
    const unapproved = cloudToolManifest({
      cost: {
        model: 'metered',
        perCall: { unit: 'credit', units: 1, unitUsd: 0.008, url: 'https://x.example/p', read: '2026-09-27' },
      },
    });
    const record = await liveCheck({
      installed: installed(unapproved),
      host: h.host,
      tool: { name: 'search', arguments: {} },
    });
    expect(record).toEqual({
      ok: false,
      module: 'fixture_search',
      refused:
        "module fixture_search's manifest has no cost.approved: the owner's approval of its cost is recorded there before any live call (R18a)",
      networkCalls: 0,
    });
    expect(h.calls).toEqual([]);
  });

  it('refuses a model whose lifecycle is LEGACY before any chat call, and releases', async () => {
    const h = host({ lifecycle: { ok: true, result: { status: 'LEGACY' } } });
    const record = await liveCheck({ installed: installed(providerManifest()), host: h.host });
    expect(h.calls).toEqual([ACQUIRE, lifecycleCall('vendor.small-model-v1'), RELEASE]);
    expect(record).toEqual({
      ok: true,
      module: 'fixture_provider',
      steps: [
        { step: 'lifecycle vendor.small-model-v1', outcome: { ok: true, result: { status: 'LEGACY' } } },
        {
          step: 'refused vendor.small-model-v1',
          outcome: {
            ok: false,
            reason: 'unavailable',
            detail: 'its lifecycle status is LEGACY, not ACTIVE: no chat call is made (R20)',
          },
        },
      ],
    });
    // Recorded, and not a pass: the live run is red (B-28).
    expect(livePassed(record)).toBe(false);
  });

  it('on ACTIVE, sends one chat requiring a tool call and records whether the vendor honoured it and reported usage', async () => {
    const h = host({ lifecycle: ACTIVE, chat: HONOURED });
    const record = await liveCheck({ installed: installed(providerManifest()), host: h.host });
    expect(h.calls).toEqual([
      ACQUIRE,
      lifecycleCall('vendor.small-model-v1'),
      chatCall('vendor.small-model-v1'),
      RELEASE,
    ]);
    expect(record).toEqual({
      ok: true,
      module: 'fixture_provider',
      steps: [
        { step: 'lifecycle vendor.small-model-v1', outcome: ACTIVE },
        { step: 'chat vendor.small-model-v1', outcome: HONOURED, toolChoiceHonoured: true, usageReported: true },
      ],
    });
    expect(livePassed(record)).toBe(true);
  });

  it('is not a pass when the vendor ignored the forced tool call, or reported no usage, or a call failed (B-28)', async () => {
    for (const [chat, toolChoiceHonoured, usageReported] of [
      // The forced tool call ignored: text, no tool call.
      [
        { ok: true, result: { text: 'Hello', toolCalls: [] }, usage: { inputTokens: 12, outputTokens: 3 } },
        false,
        true,
      ],
      // The tool call made, no usage reported.
      [
        { ok: true, result: { text: '', toolCalls: [{ id: 'c', name: 'reply', arguments: { text: 'Hello' } }] } },
        true,
        false,
      ],
      // A usage that is not two numbers.
      [{ ...HONOURED, usage: { inputTokens: 12 } }, true, false],
      // The call failed: neither.
      [{ ok: false, reason: 'module_unavailable', detail: 'vendor 503' }, false, false],
    ] as const satisfies readonly (readonly [CallOutcome, boolean, boolean])[]) {
      const h = host({ lifecycle: ACTIVE, chat });
      const record = await liveCheck({ installed: installed(providerManifest()), host: h.host });
      expect(h.calls, chat.ok ? JSON.stringify(chat.result) : chat.detail).toEqual([
        ACQUIRE,
        lifecycleCall('vendor.small-model-v1'),
        chatCall('vendor.small-model-v1'),
        RELEASE,
      ]);
      expect(record).toEqual({
        ok: true,
        module: 'fixture_provider',
        steps: [
          { step: 'lifecycle vendor.small-model-v1', outcome: ACTIVE },
          { step: 'chat vendor.small-model-v1', outcome: chat, toolChoiceHonoured, usageReported },
        ],
      });
      expect(livePassed(record)).toBe(false);
    }
  });

  it('refuses a command plugin (D52) and a ToolModule with no tool named, before any call', async () => {
    const h = host({});
    expect(await liveCheck({ installed: installed(pluginManifest()), host: h.host })).toEqual({
      ok: false,
      module: 'fixture_cli',
      refused: 'module fixture_cli is a command plugin: the live check runs ToolModules and ModelProviders (debt D52)',
      networkCalls: 0,
    });
    expect(
      await liveCheck({ installed: installed(cloudToolManifest({ cost: { model: 'free' } })), host: h.host }),
    ).toEqual({
      ok: false,
      module: 'fixture_search',
      refused: 'module fixture_search is a ToolModule: name the tool and its arguments (tool=<name> args=<json>)',
      networkCalls: 0,
    });
    expect(h.calls).toEqual([]);
  });

  it('refuses a ToolModule tool its manifest does not declare, calling nothing, and releases its container', async () => {
    const h = host({});
    const record = await liveCheck({
      installed: installed(cloudToolManifest({ cost: { model: 'free' } })),
      host: h.host,
      tool: { name: 'lookup', arguments: { word: 'asha' } },
    });
    expect(record).toEqual({
      ok: false,
      module: 'fixture_search',
      refused: 'module fixture_search declares no tool lookup',
      networkCalls: 0,
    });
    expect(h.calls).toEqual([
      { op: 'acquire', module: 'fixture_search', channel: LIVE_CHANNEL },
      { op: 'release', module: 'fixture_search', channel: LIVE_CHANNEL },
    ]);
    expect(livePassed(record)).toBe(false);
  });

  it('refuses a model whose lifecycle read failed before any chat call, recording the failure, and releases (R20)', async () => {
    const failed: CallOutcome = { ok: false, reason: 'upstream_error', detail: 'GetFoundationModel answered 503' };
    const h = host({ lifecycle: failed });
    const record = await liveCheck({ installed: installed(providerManifest()), host: h.host });
    expect(h.calls).toEqual([ACQUIRE, lifecycleCall('vendor.small-model-v1'), RELEASE]);
    expect(record).toEqual({
      ok: true,
      module: 'fixture_provider',
      steps: [
        { step: 'lifecycle vendor.small-model-v1', outcome: failed },
        {
          step: 'refused vendor.small-model-v1',
          outcome: {
            ok: false,
            reason: 'unavailable',
            detail: 'its lifecycle status is undefined, not ACTIVE: no chat call is made (R20)',
          },
        },
      ],
    });
    expect(livePassed(record)).toBe(false);
  });

  it('checks each chat model in turn, its lifecycle then its chat, and no embedding model; the first refused ends the check (R19, R20)', async () => {
    const large = { ...PROVIDER_MODEL, name: 'large', id: 'vendor.large-model-v1', chat: { temperature: 0.5 } };
    const embed = {
      ...PROVIDER_MODEL,
      name: 'embed',
      kind: 'embedding',
      id: 'vendor.embed-v1',
      dimensions: 3,
      chat: undefined,
    };
    const manifest = installed(providerManifest({ models: [PROVIDER_MODEL, embed, large] }));
    // Both ACTIVE: each read, then chatted with, in the manifest's order; the embedding model touched by neither.
    const both = host({ lifecycle: [ACTIVE, ACTIVE], chat: [HONOURED, HONOURED] });
    const passed = await liveCheck({ installed: manifest, host: both.host });
    expect(both.calls).toEqual([
      ACQUIRE,
      lifecycleCall('vendor.small-model-v1'),
      chatCall('vendor.small-model-v1'),
      lifecycleCall('vendor.large-model-v1'),
      chatCall('vendor.large-model-v1', { temperature: 0.5 }),
      RELEASE,
    ]);
    expect(passed).toEqual({
      ok: true,
      module: 'fixture_provider',
      steps: [
        { step: 'lifecycle vendor.small-model-v1', outcome: ACTIVE },
        { step: 'chat vendor.small-model-v1', outcome: HONOURED, toolChoiceHonoured: true, usageReported: true },
        { step: 'lifecycle vendor.large-model-v1', outcome: ACTIVE },
        { step: 'chat vendor.large-model-v1', outcome: HONOURED, toolChoiceHonoured: true, usageReported: true },
      ],
    });
    expect(livePassed(passed)).toBe(true);
    // The first LEGACY: refused before its chat, and the second never read.
    const legacy: CallOutcome = { ok: true, result: { status: 'LEGACY' } };
    const first = host({ lifecycle: [legacy] });
    const refused = await liveCheck({ installed: manifest, host: first.host });
    expect(first.calls).toEqual([ACQUIRE, lifecycleCall('vendor.small-model-v1'), RELEASE]);
    expect(refused).toEqual({
      ok: true,
      module: 'fixture_provider',
      steps: [
        { step: 'lifecycle vendor.small-model-v1', outcome: legacy },
        {
          step: 'refused vendor.small-model-v1',
          outcome: {
            ok: false,
            reason: 'unavailable',
            detail: 'its lifecycle status is LEGACY, not ACTIVE: no chat call is made (R20)',
          },
        },
      ],
    });
    expect(livePassed(refused)).toBe(false);
  });

  it("calls a ToolModule's named tool once with the arguments given", async () => {
    const h = host({ search: { ok: true, result: { results: [] }, usage: { units: 1 } } });
    const record = await liveCheck({
      installed: installed(cloudToolManifest({ cost: { model: 'free' } })),
      host: h.host,
      tool: { name: 'search', arguments: { word: 'asha' } },
    });
    // Never consequential (an opt-in check makes no consequential call), bounded by the tool's declared timeoutMs.
    expect(h.calls).toEqual([
      { op: 'acquire', module: 'fixture_search', channel: LIVE_CHANNEL },
      {
        op: 'call',
        agent: 'live-check',
        module: 'fixture_search',
        channel: LIVE_CHANNEL,
        tool: 'search',
        arguments: { word: 'asha' },
        timeoutMs: 5_000,
        consequential: false,
        abandon: 'never aborted',
      },
      { op: 'release', module: 'fixture_search', channel: LIVE_CHANNEL },
    ]);
    expect(record).toEqual({
      ok: true,
      module: 'fixture_search',
      steps: [{ step: 'call search', outcome: { ok: true, result: { results: [] }, usage: { units: 1 } } }],
    });
    expect(livePassed(record)).toBe(true);
  });
});
