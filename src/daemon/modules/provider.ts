// The gateway's provider path (docs/plans/archive/extension-modules.md R18b, R19): a recipe whose model is a ModelProvider's is
// served through the same `/agent/v1/model/chat` and `/embed` contract, by the provider's container, so the agent's code
// does not change. Never llama.cpp's means — no tool-call prefill, no `return_progress`, no prompt-store request — but
// the vendor's own: the request names `requireToolCall`, which the provider sends as its forced tool choice. It streams
// under model-streaming's bounds (55 s to the first chunk, 22 s between chunks) and events, and returns the vendor's
// usage with its end. A metered provider's call is reserved before it is sent and settled after (R18b). The usage is
// a module's answer, checked here: two token counts, each a safe integer of at least 0, costing no more than the meter
// holds — else it counts nowhere, charged in full and logged (the cleanup review R1-DESIGN-013). Only a chat streams
// (R34): an embed is sent with no onDelta, so a delta on it fails the module at the host. Each failure is one
// `module.failed` line naming the agent: the host's when the host ended the call, else this file's.

import type {
  ChatRequest,
  ChatResponse,
  EmbedRequest,
  EmbedResponse,
  ModelFailureReason,
  ToolCall,
} from '../../shared/protocol.js';
import { MODEL_FAILURE_REASONS } from '../../shared/protocol.js';
import type { ChatCompletion, ModelDelta } from '../model-gateway/index.js';
import type { Logger } from '../log.js';
import type { CallOutcome, ModuleHost } from './host.js';
import type { ProviderModelRef } from './launch.js';
import { settleCall, type CallFields, type Meter, type ReportedUsage, type Reservation } from './meter.js';

/**
 * A provider call's failure reason as the agent's model contract states it (extension-modules R19): the host ends a
 * call in flight as `module_unavailable` (its container died) or `unknown_outcome` (a consequential one, R12 (c)),
 * neither of which a ChatResponse/EmbedResponse may carry — the agent sees those only from the module contract. A
 * reason outside MODEL_FAILURE_REASONS is `unavailable` here, the model contract's own "the model server could not be
 * reached"; the detail keeps what the host said.
 */
function asModelFailureReason(reason: string): ModelFailureReason {
  return (MODEL_FAILURE_REASONS as readonly string[]).includes(reason) ? (reason as ModelFailureReason) : 'unavailable';
}

export interface ProviderCallProps {
  readonly host: Pick<ModuleHost, 'provider'>;
  readonly meter: Pick<Meter, 'reserve' | 'settle'>;
  readonly logger: Logger;
  readonly ref: ProviderModelRef;
  /** The calling agent's handle, named in the call's module.failed lines (R35). */
  readonly agent: string;
  readonly channel: string;
  readonly conversation: string;
  /** Aborted when the agent exited, or its request closed before the answer. */
  readonly abandon: AbortSignal;
  readonly now: () => number;
}

/** The tool a provider call is sent as, named in its log lines. */
type ProviderTool = 'chat' | 'embed';

/** What a provider call reported as its usage (R19): the vendor's two token counts, none (a failed call too), or bad. */
type ProviderUsage =
  | { readonly kind: 'tokens'; readonly inputTokens: number; readonly outputTokens: number }
  | { readonly kind: 'none' }
  | { readonly kind: 'bad' };

/** A token count a usage may report: a safe integer of at least 0 (JSON.parse makes `1e400` Infinity). */
function isTokenCount(n: unknown): n is number {
  return Number.isSafeInteger(n) && (n as number) >= 0;
}

/** A call's usage: `bad` when it reported anything but two token counts. */
function usageOf(outcome: CallOutcome): ProviderUsage {
  if (!outcome.ok || outcome.usage === undefined) return { kind: 'none' };
  const u: { readonly inputTokens?: unknown; readonly outputTokens?: unknown } | null = outcome.usage;
  if (!isTokenCount(u?.inputTokens) || !isTokenCount(u.outputTokens)) return { kind: 'bad' };
  return { kind: 'tokens', inputTokens: u.inputTokens, outputTokens: u.outputTokens };
}

/** The fields of a provider call's module.failed line: an agent's call (R35). */
function failedFields(props: ProviderCallProps, tool: ProviderTool): CallFields {
  return { agent: props.agent, channel: props.channel, module: props.ref.module, tool };
}

/** What a call reported, for the meter: its tokens × the model's prices, none, a bad usage, or nothing, as it failed. */
function reported(props: ProviderCallProps, outcome: CallOutcome, usage: ProviderUsage): ReportedUsage {
  if (!outcome.ok) return { kind: 'failed' };
  if (usage.kind === 'none') return usage;
  if (usage.kind === 'bad') return { kind: 'bad', expected: 'two token counts, each a safe integer of at least 0' };
  const { prices } = props.ref.model;
  return {
    kind: 'charge',
    usd: (usage.inputTokens * prices.inputUsdPerMTok + usage.outputTokens * prices.outputUsdPerMTok) / 1_000_000,
    what: `${String(usage.inputTokens)} input and ${String(usage.outputTokens)} output tokens`,
  };
}

/**
 * Settles a call (R18b), its failure logged once (R35): the module's own `{ok: false}` here, with its detail; one the
 * host ended — its bound, its container's exit, an abandoned call — the host has logged (`logged`), so not again.
 */
async function settle(
  props: ProviderCallProps,
  tool: ProviderTool,
  reservation: Reservation | undefined,
  outcome: CallOutcome,
  usage: ProviderUsage,
): Promise<void> {
  const fields = failedFields(props, tool);
  if (!outcome.ok && outcome.logged !== true)
    props.logger.error('module.failed', {
      agent: fields.agent,
      channel: fields.channel,
      module: fields.module,
      tool,
      reason: outcome.reason,
      error: new Error(outcome.detail.slice(0, 500)),
    });
  await settleCall(props, reservation, fields, reported(props, outcome, usage));
}

/** The call's worst case in USD (R18b): its messages' and tools' UTF-8 bytes as input tokens, and maxTokens as output. */
function providerReservation(
  ref: ProviderModelRef,
  request: { readonly messages: unknown; readonly tools?: unknown; readonly maxTokens: number },
): number {
  const bytes =
    Buffer.byteLength(JSON.stringify(request.messages), 'utf8') +
    (request.tools === undefined ? 0 : Buffer.byteLength(JSON.stringify(request.tools), 'utf8'));
  return (bytes * ref.model.prices.inputUsdPerMTok + request.maxTokens * ref.model.prices.outputUsdPerMTok) / 1_000_000;
}

async function reserve(
  props: ProviderCallProps,
  usd: number,
): Promise<
  | { readonly ok: true; readonly reservation: Reservation | undefined }
  | { readonly ok: false; readonly reason: ModelFailureReason; readonly detail: string }
> {
  if (props.ref.installed.manifest.cost.model !== 'metered') return { ok: true, reservation: undefined };
  const reserved = await props.meter.reserve(props.ref.module, props.conversation, usd);
  if (reserved.ok) return { ok: true, reservation: reserved.reservation };
  if (reserved.reason === 'budget_exceeded')
    return {
      ok: false,
      reason: 'budget_exceeded',
      detail: `the ${reserved.cap} cap of ${String(reserved.limit)} USD would be passed (${String(reserved.spent)} USD spent)`,
    };
  if (reserved.reason === 'budget_meter_unavailable')
    return { ok: false, reason: 'budget_meter_unavailable', detail: 'metering.json does not parse' };
  return { ok: false, reason: 'unavailable', detail: `module ${props.ref.module} is not enabled` };
}

/** A delta from the provider, checked to be one of model-streaming's pieces; undefined when it is not. */
function asDelta(raw: unknown): ModelDelta | undefined {
  const d = raw as { part?: unknown; text?: unknown; index?: unknown; name?: unknown } | null;
  if (d === null || typeof d !== 'object' || typeof d.text !== 'string') return undefined;
  if (d.part === 'thinking' || d.part === 'text') return { part: d.part, text: d.text };
  if (d.part === 'tool_args' && typeof d.index === 'number' && typeof d.name === 'string')
    return { part: 'tool_args', index: d.index, name: d.name, text: d.text };
  return undefined;
}

/** A chat through a provider (R19): the gateway's ChatCompletion, its stats from the provider's chunks and usage. */
export async function providerChat(
  props: ProviderCallProps,
  request: ChatRequest,
  onDelta: (delta: ModelDelta) => void,
): Promise<ChatCompletion> {
  const started = props.now();
  let first: number | null = null;
  let chunks = 0;
  const reserved = await reserve(props, providerReservation(props.ref, request));
  const noStats = { ttfcMs: null, chunks: 0, promptTokens: null, completionTokens: null, cachedTokens: null };
  if (!reserved.ok)
    return { response: { ok: false, reason: reserved.reason, detail: reserved.detail }, stats: noStats };
  const outcome = await props.host.provider({
    agent: props.agent,
    module: props.ref.module,
    channel: props.channel,
    tool: 'chat',
    arguments: {
      model: props.ref.model.id,
      messages: request.messages,
      maxTokens: request.maxTokens,
      ...(request.tools === undefined ? {} : { tools: request.tools }),
      ...(request.requireToolCall === undefined ? {} : { requireToolCall: request.requireToolCall }),
      settings: props.ref.settings,
    },
    onDelta: (raw) => {
      chunks += 1;
      first ??= props.now() - started;
      const delta = asDelta(raw);
      if (delta === undefined) {
        props.logger.error('module.failed', {
          agent: props.agent,
          channel: props.channel,
          module: props.ref.module,
          tool: 'chat',
          reason: 'bad_delta',
          error: new Error('the provider streamed a delta that is not thinking, text or tool_args'),
        });
        return;
      }
      onDelta(delta);
    },
    abandon: props.abandon,
  });
  const usage = usageOf(outcome);
  await settle(props, 'chat', reserved.reservation, outcome, usage);
  const tokens = usage.kind === 'tokens' ? usage : undefined;
  const stats = {
    ttfcMs: first,
    chunks,
    promptTokens: tokens?.inputTokens ?? null,
    completionTokens: tokens?.outputTokens ?? null,
    cachedTokens: null,
  };
  if (!outcome.ok)
    return {
      response: { ok: false, reason: asModelFailureReason(outcome.reason), detail: outcome.detail },
      stats,
    };
  const result = outcome.result as { text?: unknown; toolCalls?: unknown } | null;
  const calls = result?.toolCalls;
  if (
    result === null ||
    typeof result !== 'object' ||
    typeof result.text !== 'string' ||
    !Array.isArray(calls) ||
    !calls.every(isToolCall)
  ) {
    return {
      response: { ok: false, reason: 'bad_response', detail: 'the provider answered with no {text, toolCalls}' },
      stats,
    };
  }
  const response: ChatResponse = { ok: true, text: result.text, toolCalls: calls as ToolCall[] };
  if (request.requireToolCall === true && response.toolCalls.length === 0)
    return {
      response: {
        ok: false,
        reason: 'truncated',
        detail: 'a tool call was required and the provider answered with none',
      },
      stats,
    };
  return { response, stats };
}

function isToolCall(c: unknown): boolean {
  const call = c as { id?: unknown; name?: unknown; arguments?: unknown } | null;
  return (
    call !== null &&
    typeof call === 'object' &&
    typeof call.id === 'string' &&
    typeof call.name === 'string' &&
    typeof call.arguments === 'object' &&
    call.arguments !== null &&
    !Array.isArray(call.arguments)
  );
}

/** An embedding call through a provider (R19). */
export async function providerEmbed(props: ProviderCallProps, request: EmbedRequest): Promise<EmbedResponse> {
  const reserved = await reserve(props, providerReservation(props.ref, { messages: request.texts, maxTokens: 0 }));
  if (!reserved.ok) return { ok: false, reason: reserved.reason, detail: reserved.detail };
  const outcome = await props.host.provider({
    agent: props.agent,
    module: props.ref.module,
    channel: props.channel,
    tool: 'embed',
    arguments: { model: props.ref.model.id, texts: request.texts, purpose: request.purpose },
    abandon: props.abandon,
  });
  await settle(props, 'embed', reserved.reservation, outcome, usageOf(outcome));
  if (!outcome.ok) return { ok: false, reason: asModelFailureReason(outcome.reason), detail: outcome.detail };
  const vectors = (outcome.result as { vectors?: unknown } | null)?.vectors;
  const dimensions = props.ref.model.dimensions;
  if (
    !Array.isArray(vectors) ||
    vectors.length !== request.texts.length ||
    !vectors.every((v) => Array.isArray(v) && v.length === dimensions && v.every((x) => typeof x === 'number'))
  ) {
    return {
      ok: false,
      reason: 'bad_response',
      detail: `the provider answered with no ${String(request.texts.length)} vectors of ${String(dimensions)} numbers`,
    };
  }
  return { ok: true, vectors: vectors as number[][] };
}
