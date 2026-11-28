// Step 8's rules (docs/plans/model-builds.md, "Step 8, and what each outcome decides"), pure, for probe.mts and its
// unit test (tests/unit/probe-model-builds-step8.test.ts): 8b's four checks and its verdict for an engine, and 8c's
// decision table from the measured figures. The implementer makes no choice here: each function is one table of the
// plan, as written on 2026-11-27.

/** 8b (i): the server's `/props` reports four slots, each of at least the entry's context. */
export function propsCheck(
  props: unknown,
  contextSize: number,
): { readonly ok: boolean; readonly slots: number | null; readonly slotContext: number | null } {
  const p = props as { total_slots?: unknown; default_generation_settings?: { n_ctx?: unknown } } | null;
  const slots = typeof p?.total_slots === 'number' ? p.total_slots : null;
  const nCtx = p?.default_generation_settings?.n_ctx;
  const slotContext = typeof nCtx === 'number' ? nCtx : null;
  return { ok: slots === 4 && slotContext !== null && slotContext >= contextSize, slots, slotContext };
}

/** The probe tool 8b (ii) renders a call of. */
export const PROBE_TOOL = 'asha_probe';
/** The assistant content of 8b (ii)'s first rendering. */
export const ZZZ = 'ZZZ';

/** The tool result that follows 8b (ii)'s call, holding neither `asha_probe` nor `{`, so it cannot end the start early. */
export const PROBE_RESULT = 'done';

/**
 * The reason 8b cannot measure the entry as asha serves it, or null. asha's gateway takes a model's thinking as off
 * unless the merged chat settings hold `chat_template_kwargs.enable_thinking: true` exactly (model-streaming R9,
 * docs/architecture/models.md "Thinking"), and then prefills `toolCallStart` for a required call. DeepSeek V4.1's
 * chat template (the GGUF's, at dfcee0ec) thinks unless `enable_thinking` is false, and llama-server v1.0.0 passes it
 * its own `enable_thinking`, on for this template (the studio's 8b, 2026-11-27: "Reasoning Effort" in the system
 * turn, every (iii) round's 2,048 tokens spent thinking). So the entry must say false, or its served thinking and the
 * gateway's would differ.
 */
export function thinkingOffReason(chat: Readonly<Record<string, unknown>>): string | null {
  const kwargs = chat['chat_template_kwargs'];
  const value =
    typeof kwargs === 'object' && kwargs !== null ? (kwargs as { enable_thinking?: unknown }).enable_thinking : undefined;
  return value === false
    ? null
    : `the entry's chat.chat_template_kwargs.enable_thinking is ${value === undefined ? 'absent' : JSON.stringify(value)}, not false: the template would think while asha's gateway takes thinking as off`;
}

/**
 * 8b (ii)'s two `/apply-template` bodies. The second's assistant call is followed by the call's result: llama-server
 * v1.0.0 (b1b770d9, tools/server/server-common.cpp, read 2026-11-27) continues a final assistant message as a prefill
 * when --prefill-assistant is on, its default, and refuses one holding tool calls with a 400, "Cannot continue an
 * assistant message that contains tool calls." (the studio's first 8b, 2026-11-27, void). With the result after it,
 * the call is rendered as a whole message, and the text from the user message to the call's name is unchanged.
 * Both carry the entry's `chat_template_kwargs`, so both render in the thinking state asha serves: rendered without
 * them on the studio (2026-11-27), the template thought, and its answered call opened `<｜Assistant｜><think></think>`
 * while llama.cpp continued the first as `<｜Assistant｜></think>ZZZ` (common/parsers/deepseek.cpp at b1b770d9), so
 * the two differed by more than the call.
 */
export function templateRequests(
  user: string,
  chatTemplateKwargs: unknown,
): {
  readonly first: { readonly messages: readonly unknown[]; readonly tools: readonly unknown[]; readonly chat_template_kwargs: unknown };
  readonly second: { readonly messages: readonly unknown[]; readonly tools: readonly unknown[]; readonly chat_template_kwargs: unknown };
} {
  const tools = [
    {
      type: 'function',
      function: { name: PROBE_TOOL, description: 'A probe of the chat template.', parameters: { type: 'object', properties: {} } },
    },
  ];
  return {
    first: { messages: [{ role: 'user', content: user }, { role: 'assistant', content: ZZZ }], tools, chat_template_kwargs: chatTemplateKwargs },
    second: {
      messages: [
        { role: 'user', content: user },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_0', type: 'function', function: { name: PROBE_TOOL, arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_0', content: PROBE_RESULT },
      ],
      tools,
      chat_template_kwargs: chatTemplateKwargs,
    },
  };
}

/**
 * 8b (ii): `toolCallStart` is the text that follows, in the second rendering, the assistant opener the first rendering
 * shows before ZZZ, up to the first of `asha_probe` and `{`. The opener is the text between the end of the user
 * message, which both renderings share, and ZZZ. Empty, with the reason, when the renderings do not have that shape.
 */
export function toolCallStartOf(
  first: string,
  second: string,
  user: string,
): { readonly text: string; readonly opener: string | null; readonly reason: string | null } {
  const u1 = first.lastIndexOf(user);
  const z = first.indexOf(ZZZ, u1 < 0 ? 0 : u1 + user.length);
  if (u1 < 0 || z < 0) return { text: '', opener: null, reason: 'the first rendering does not hold the user message then ZZZ' };
  const opener = first.slice(u1 + user.length, z);
  const u2 = second.lastIndexOf(user);
  if (u2 < 0) return { text: '', opener, reason: 'the second rendering does not hold the user message' };
  const after = second.slice(u2 + user.length);
  if (!after.startsWith(opener))
    return { text: '', opener, reason: 'the second rendering does not continue the user message with the opener' };
  const rest = after.slice(opener.length);
  const ends = [rest.indexOf(PROBE_TOOL), rest.indexOf('{')].filter((i) => i >= 0);
  if (ends.length === 0) return { text: '', opener, reason: `the second rendering names neither ${PROBE_TOOL} nor {` };
  const text = rest.slice(0, Math.min(...ends));
  return { text, opener, reason: text.length === 0 ? 'nothing between the opener and the call' : null };
}

/** 8b's four counts for one engine. */
export interface ServingCounts {
  readonly loads: boolean;
  readonly toolCallStart: string;
  /** (iii): rounds answered with text, and of them how many are byte-identical to the first. */
  readonly chatAnswered: number;
  readonly chatIdentical: number;
  /** (iv): rounds returned as a structured call of the tool. */
  readonly toolCalls: number;
}

export const ROUNDS = 20;

/** 8b's table: the engine passes only when (i) holds, (ii) is non-empty, (iii) is 20 of 20 identical, (iv) 20 of 20. */
export function servingPasses(c: ServingCounts): boolean {
  return (
    c.loads &&
    c.toolCallStart.length > 0 &&
    c.chatAnswered === ROUNDS &&
    c.chatIdentical === ROUNDS &&
    c.toolCalls === ROUNDS
  );
}

/**
 * What 8c measured: each start's milliseconds, the peak (R14 as amended 2026-11-27: what the machine lost, in KiB,
 * {@link lossPeakKiB}), and every first chunk and gap.
 */
export interface PeakMeasurements {
  readonly startsMs: readonly number[];
  readonly peakKiB: number;
  readonly firstChunksMs: readonly number[];
  readonly gapsMs: readonly number[];
}

/** 8c's values for the entry, and each reason no entry is committed. */
export interface EntryFigures {
  readonly residentPeakGiB: number;
  readonly readyTimeoutMs?: number;
  readonly firstChunkBoundMs?: number;
  readonly idleBoundMs?: number;
  readonly noEntry: readonly string[];
}

const READY_DEFAULT_MS = 120_000;
const READY_MAX_MS = 1_800_000;
const FIRST_CHUNK_DEFAULT_MS = 102_000;
const IDLE_DEFAULT_MS = 33_000;
const BOUND_MAX_MS = 2_220_000;

const roundUp = (value: number, unit: number): number => Math.ceil(value / unit) * unit;

/** 8c's first-chunk and gap rule: none at or under the default; else three times, up to 1,000 ms, at most the cap. */
function silenceBound(
  slowest: number,
  defaultMs: number,
  name: string,
): { readonly value?: number; readonly noEntry?: string } {
  if (slowest > BOUND_MAX_MS)
    return { noEntry: `the slowest ${name} itself, ${String(slowest)} ms, is over ${String(BOUND_MAX_MS)} ms` };
  if (3 * slowest <= defaultMs) return {};
  return { value: Math.min(roundUp(3 * slowest, 1_000), BOUND_MAX_MS) };
}

/**
 * 8c's start rule: no `readyTimeoutMs` when three times the slowest start is at most 120 s; else that figure rounded up
 * to a whole 10,000 ms, and no entry when it is over 1,800,000.
 */
export function readyTimeoutOf(startsMs: readonly number[]): { readonly value?: number; readonly noEntry?: string } {
  if (startsMs.length === 0) throw new Error('readyTimeoutMs needs at least one start');
  const slowest = Math.max(...startsMs);
  if (3 * slowest <= READY_DEFAULT_MS) return {};
  const value = roundUp(3 * slowest, 10_000);
  return value > READY_MAX_MS
    ? { value, noEntry: `three times the slowest start rounds to ${String(value)} ms, over ${String(READY_MAX_MS)}` }
    : { value };
}

/** 8c's decision table. Every list must be non-empty: a measurement that did not happen is no figure. */
export function entryFigures(m: PeakMeasurements): EntryFigures {
  if (m.startsMs.length === 0 || m.firstChunksMs.length === 0 || m.gapsMs.length === 0 || m.peakKiB <= 0)
    throw new Error('8c needs at least one start, one first chunk, one gap and a peak');
  const noEntry: string[] = [];
  const residentPeakGiB = Math.ceil((m.peakKiB / 1_048_576) * 10) / 10;
  const ready = readyTimeoutOf(m.startsMs);
  const readyTimeoutMs = ready.value;
  if (ready.noEntry !== undefined) noEntry.push(ready.noEntry);
  const first = silenceBound(Math.max(...m.firstChunksMs), FIRST_CHUNK_DEFAULT_MS, 'first chunk');
  const idle = silenceBound(Math.max(...m.gapsMs), IDLE_DEFAULT_MS, 'gap between chunks');
  for (const b of [first, idle]) if (b.noEntry !== undefined) noEntry.push(b.noEntry);
  return {
    residentPeakGiB,
    ...(readyTimeoutMs === undefined ? {} : { readyTimeoutMs }),
    ...(first.value === undefined ? {} : { firstChunkBoundMs: first.value }),
    ...(idle.value === undefined ? {} : { idleBoundMs: idle.value }),
    noEntry,
  };
}

const GIB_KIB = 1_048_576;
const gib = (kib: number): string => (kib / GIB_KIB).toFixed(1);

/** A vm_stat count line's pages: "Pages free:   1536143." gives 1536143. */
function pagesOf(text: string, name: string): number {
  const m = new RegExp(`^${name}:\\s+(\\d+)\\.$`, 'm').exec(text);
  if (m === null) throw new Error(`vm_stat printed no "${name}" line`);
  return Number(m[1]);
}

/**
 * The machine's available memory in KiB, free plus inactive pages times the page size, from `/usr/bin/vm_stat`'s
 * output (the lead's call of 2026-11-27, the plan's Answered 22 and 23).
 */
export function availableKiBOf(vmStat: string): number {
  const size = /page size of (\d+) bytes/.exec(vmStat);
  if (size === null) throw new Error('vm_stat printed no page size');
  return ((pagesOf(vmStat, 'Pages free') + pagesOf(vmStat, 'Pages inactive')) * Number(size[1])) / 1024;
}

/** The bound on the wait for asha's own stopped server's memory (Answered 22), its interval and its tolerance. */
export const RELEASE_BOUND_MS = 300_000;
export const RELEASE_INTERVAL_MS = 5_000;
export const RELEASE_TOLERANCE_KIB = 10 * GIB_KIB;

/**
 * After asha's own server is unloaded, wait until the available memory is back within 10 GiB of `beforeKiB`, the
 * reading taken before that server started: the stop's completion, not a wait for room (Answered 22). Reads at
 * once, then every 5 s; refuses `insufficient resources`, as R20 refuses, when 300 s pass first.
 */
export async function waitForOwnRelease(o: {
  readonly beforeKiB: number;
  readonly read: () => number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}): Promise<{ readonly waitedMs: number; readonly readings: number; readonly availableKiB: number }> {
  const t0 = o.now();
  const needKiB = o.beforeKiB - RELEASE_TOLERANCE_KIB;
  for (let readings = 1; ; readings += 1) {
    const availableKiB = o.read();
    const waitedMs = o.now() - t0;
    if (availableKiB >= needKiB) return { waitedMs, readings, availableKiB };
    if (waitedMs >= RELEASE_BOUND_MS)
      throw new Error(
        `insufficient resources: the memory of asha's own stopped server did not return within ${String(RELEASE_BOUND_MS)} ms: ${gib(availableKiB)} GiB available, ${gib(o.beforeKiB)} GiB before it started, ${gib(needKiB)} GiB needed`,
      );
    await o.sleep(RELEASE_INTERVAL_MS);
  }
}

/**
 * R14's peak (amended 2026-11-27, Answered 23): the available memory before the start less the lowest reading during
 * the run, in KiB. A mapped model's weights are file-backed pages that `ps -o rss=` does not count.
 */
export function lossPeakKiB(beforeKiB: number, duringKiB: readonly number[]): number {
  if (duringKiB.length === 0) throw new Error("R14's peak needs at least one reading during the run");
  return beforeKiB - Math.min(...duringKiB);
}

/**
 * The machine's wired memory in KiB, `vm_stat`'s wired-down pages times the page size (R14 as amended 2026-11-28,
 * the plan's Answered 25).
 */
export function wiredKiBOf(vmStat: string): number {
  const size = /page size of (\d+) bytes/.exec(vmStat);
  if (size === null) throw new Error('vm_stat printed no page size');
  return (pagesOf(vmStat, 'Pages wired down') * Number(size[1])) / 1024;
}

/**
 * R14's peak (amended 2026-11-28, Answered 25): the largest wired reading during the run less the reading before the
 * start, in KiB, never below zero. llama.cpp's Metal backend wires the mapped weights, the KV cache and the compute
 * buffers it uses, so this is what the server holds, whatever the machine had free when it started; what the machine
 * loses (lossPeakKiB, Answered 23) moved with the free memory before the start (289.6, 266.7, 262.8, 211.4 and 96.3 GiB
 * by loss against 294.5 GiB wired, every time).
 */
export function wiredPeakKiB(beforeKiB: number, duringKiB: readonly number[]): number {
  if (duringKiB.length === 0) throw new Error("R14's peak needs at least one reading during the run");
  return Math.max(0, Math.max(...duringKiB) - beforeKiB);
}
