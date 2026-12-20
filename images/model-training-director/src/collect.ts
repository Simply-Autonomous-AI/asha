// The director's collection of a served reading (docs/plans/archive/model-training-team.md R34, R37; A37's collector half):
// the frozen set's copy in the space `measure` checked against the frozen set's sha256, each item sent through the
// gateway to the run model as the item gives it, one call at a time and in the set's order, in chunks that each fit a
// unit of R25, and one transcripts line for each item. The director's file reads and writes, its ledger and its turns
// are the caller's; this holds the rules, with the gateway (the SDK's ModelClient) and the clock passed in.

import { createHash } from 'node:crypto';

import type { ModelClient } from '../../../src/agent-sdk/index.js';
import type { ChatMessage, ChatRequest, ChatResponse } from '../../../src/shared/protocol.js';
import { blockFailedLine } from './ledger.js';

/** The token cap of every `served` kind, the Pico V3 gate's ([the measures](#notes-measures)). */
export const SERVED_TOKEN_CAP = 4_096;
/** The largest job bound (R3b), which a chunk with every call sent twice stays inside (R34). */
const LARGEST_JOB_BOUND_MS = 259_200_000;
/** A call that fails is sent once more (R34), so a chunk is sized for every call sent this many times. */
const SENDS = 2;
const MS_PER_SECOND = 1_000;

/** A tool of an item, as the frozen set writes it ([a written item](#notes-item)). */
interface ItemTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

/**
 * What of a frozen item a collection sends: its id, its system prompt (none for a function-calling item), its tools and
 * its messages in the gateway's shapes; the rest is `score`'s.
 */
export interface FrozenItem {
  readonly id: string;
  readonly system: string | null;
  readonly tools: readonly ItemTool[];
  readonly messages: readonly ChatMessage[];
}

/** The kinds a collection sends through a run model (the measures' `served` kinds; sets.ts `RUNTIME`). */
export type ServedKind = 'behaviour' | 'function-calling' | 'tool-gate';
const SERVED_KINDS: readonly string[] = ['behaviour', 'function-calling', 'tool-gate'];

/** The kind of a frozen set the director collects, or a throw naming it: `measure` reads every other. */
export function servedKind(kind: string): ServedKind {
  if (!SERVED_KINDS.includes(kind)) throw new Error(`servedKind: a ${kind} set is not collected through a run model`);
  return kind as ServedKind;
}

/** One chunk of a collection: its number of `of`, and the set positions `from` to `to`, counted from 1. */
export interface Chunk {
  readonly chunk: number;
  readonly of: number;
  readonly from: number;
  readonly to: number;
}

/** The measurement a run model's answer carries (R37). */
interface Measurement {
  readonly finishReason: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly server: number;
}

/** One line of a transcripts file (the build notes' "one line of a transcripts file"). */
export interface TranscriptLine {
  readonly item: string;
  readonly requestSha256: string;
  readonly answer: { readonly text: string; readonly toolCalls: readonly [] };
  readonly measurement: Measurement;
  readonly ms: number;
  readonly attempt: 1 | 2;
}

/** The most items of one chunk at `chatTimeoutMs`: `floor(259,200,000 ÷ (2 × chatTimeoutMs))` (R34). */
export function chunkItems(chatTimeoutMs: number): number {
  const items = Math.floor(LARGEST_JOB_BOUND_MS / (SENDS * chatTimeoutMs));
  if (items < 1) throw new Error(`chunkItems: chatTimeoutMs ${String(chatTimeoutMs)} leaves no item in a chunk`);
  return items;
}

/** The chunks of a set of `count` items at `chatTimeoutMs`, in order. */
export function chunksOf(count: number, chatTimeoutMs: number): readonly Chunk[] {
  if (!Number.isInteger(count) || count < 1) throw new Error(`chunksOf: a served set of ${String(count)} items`);
  const size = chunkItems(chatTimeoutMs);
  const of = Math.ceil(count / size);
  return Array.from({ length: of }, (_, i) => ({
    chunk: i + 1,
    of,
    from: i * size + 1,
    to: Math.min(count, (i + 1) * size),
  }));
}

/** R34: the space `measure`'s copy is the frozen set the daemon sealed, or the run ends. */
export function checkSetFile(
  bytes: Uint8Array,
  frozenSha256: string,
): { readonly ok: true } | { readonly ok: false; readonly result: string; readonly detail: string } {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 === frozenSha256) return { ok: true };
  return {
    ok: false,
    result: 'stopped: held-out set changed',
    detail: `the space measure's copy of the set is not ${frozenSha256}: it is ${sha256}`,
  };
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whether `v` is a string, or absent. */
const optionalText = (v: unknown): boolean => v === undefined || typeof v === 'string';

/**
 * A tool-gate item's request (the Pico V3 tools' canonical `ModelRequest`: `systemPrompt`, `messages` of content blocks
 * `text`, `toolUse` and `toolResult`, `tools` of `{name, description, inputSchema}`) in the gateway's shapes (Answered
 * 89): the system prompt, when not empty, the first message; a user message's `toolResult` blocks each a `tool` message
 * in their order, then its `text` blocks, when it has any, one user message, joined by a line break; an assistant
 * message's `text` blocks joined by a line break and its `toolUse` blocks its tool calls; a tool's `inputSchema` its
 * parameters, an absent description empty. `blocks/requests.py` builds the same request. A shape it cannot carry is
 * a throw.
 */
function toolGateItem(id: string, request: unknown): FrozenItem {
  if (!isObject(request) || !Array.isArray(request['messages']) || !optionalText(request['systemPrompt']))
    throw new Error('its request is no systemPrompt and messages');
  const prompt = request['systemPrompt'];
  const messages: ChatMessage[] = [];
  for (const message of request['messages'] as unknown[]) {
    if (!isObject(message) || !Array.isArray(message['content']))
      throw new Error('a message of its request is no role and content blocks');
    messages.push(...messagesOf(message['role'], message['content'] as unknown[]));
  }
  const tools = request['tools'];
  if (tools !== undefined && tools !== null && !Array.isArray(tools))
    throw new Error('its request’s tools are no list');
  return {
    id,
    system: typeof prompt === 'string' && prompt !== '' ? prompt : null,
    tools: ((tools ?? []) as unknown[]).map(toolOf),
    messages,
  };
}

function toolOf(tool: unknown): ItemTool {
  if (
    !isObject(tool) ||
    typeof tool['name'] !== 'string' ||
    !optionalText(tool['description']) ||
    !(tool['inputSchema'] === undefined || isObject(tool['inputSchema']))
  )
    throw new Error('a tool of its request is no name, description and inputSchema');
  return {
    name: tool['name'],
    description: (tool['description'] as string | undefined) ?? '',
    parameters: tool['inputSchema'] ?? {},
  };
}

type Call = { readonly id: string; readonly name: string; readonly arguments: Readonly<Record<string, unknown>> };
type Block = { readonly text: string } | { readonly result: ChatMessage } | { readonly call: Call };

/** One content block of a canonical message of `role`, or a throw naming what it is not. */
function blockOf(role: unknown, block: unknown): Block {
  if (!isObject(block)) throw new Error('a content block of its request is no object');
  const { type, toolUseId } = block;
  if (type === 'text' && typeof block['text'] === 'string') return { text: block['text'] };
  if (role === 'user' && type === 'toolResult' && typeof toolUseId === 'string' && typeof block['content'] === 'string')
    return { result: { role: 'tool', toolCallId: toolUseId, content: block['content'] } };
  if (
    role === 'assistant' &&
    type === 'toolUse' &&
    typeof toolUseId === 'string' &&
    typeof block['name'] === 'string' &&
    isObject(block['input'])
  )
    return { call: { id: toolUseId, name: block['name'], arguments: block['input'] } };
  throw new Error(`a content block of its request is not one a ${String(role)} message carries`);
}

/** One canonical message's gateway messages. */
function messagesOf(role: unknown, blocks: readonly unknown[]): ChatMessage[] {
  const read = blocks.map((block) => blockOf(role, block));
  const texts = read.flatMap((b) => ('text' in b ? [b.text] : []));
  const results = read.flatMap((b) => ('result' in b ? [b.result] : []));
  const calls = read.flatMap((b) => ('call' in b ? [b.call] : []));
  if (role === 'assistant')
    return [{ role: 'assistant', content: texts.join('\n'), ...(calls.length === 0 ? {} : { toolCalls: calls }) }];
  if (role !== 'user') throw new Error('a message of its request is neither user nor assistant');
  if (read.length === 0) throw new Error('a user message of its request holds no block');
  return [...results, ...(texts.length === 0 ? [] : [{ role: 'user' as const, content: texts.join('\n') }])];
}

/** A written or function-calling item's own fields, `system` absent for a function-calling one. */
function writtenItem(value: Readonly<Record<string, unknown>>, kind: ServedKind): FrozenItem {
  const system = value['system'];
  if (
    typeof value['id'] !== 'string' ||
    (kind === 'behaviour' ? typeof system !== 'string' : system !== undefined) ||
    !Array.isArray(value['tools']) ||
    !Array.isArray(value['messages'])
  )
    throw new Error(`it is not a ${kind} item`);
  return {
    id: value['id'],
    system: typeof system === 'string' ? system : null,
    tools: value['tools'] as readonly ItemTool[],
    messages: value['messages'] as readonly ChatMessage[],
  };
}

/**
 * The items of a frozen set of `kind`, one JSON line each, in the gateway's shapes; `validate-evals` checked them whole
 * when it froze the set (R31). A written item is its system prompt, tools and messages; a function-calling one the same
 * with no system prompt; a tool-gate one its request made the gateway's (`toolGateItem`).
 */
export function parseFrozenSet(text: string, kind: ServedKind): readonly FrozenItem[] {
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line, i) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new Error(`parseFrozenSet: line ${String(i + 1)} of the frozen set is not JSON`);
      }
      try {
        if (!isObject(value)) throw new Error('it is no object');
        if (kind !== 'tool-gate') return writtenItem(value, kind);
        if (typeof value['id'] !== 'string') throw new Error('it has no id');
        return toolGateItem(value['id'], value['request']);
      } catch (error) {
        throw new Error(
          `parseFrozenSet: line ${String(i + 1)} of the frozen set is not an item: ${(error as Error).message}`,
          {
            cause: error,
          },
        );
      }
    });
}

/**
 * The measurement call for one item (R34, R37): the item's system prompt, when it has one, as the first message, its messages, its
 * tools in the gateway's tool shape (absent when it offers none, since the gateway takes 1 or more), `maxTokens` the
 * kind's cap, and the run model's name; no other field.
 */
export function requestOf(item: FrozenItem, model: string): ChatRequest {
  return {
    model,
    maxTokens: SERVED_TOKEN_CAP,
    messages: [...(item.system === null ? [] : [{ role: 'system' as const, content: item.system }]), ...item.messages],
    ...(item.tools.length === 0
      ? {}
      : { tools: item.tools.map((tool) => ({ type: 'function' as const, function: tool })) }),
  };
}

/** Code-point order, as Python's `sort_keys` sorts `str` keys (never UTF-16 code units, never a locale's). */
function byCodePoint(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length) {
    const x = a.codePointAt(i) ?? 0;
    const y = b.codePointAt(i) ?? 0;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/** The smallest magnitude Python's `repr` writes in fixed notation; below it, `5e-05` (its exponent two digits). */
const FIXED_FROM = 1e-4;
/** The largest integral magnitude ECMAScript writes without an exponent. */
const PLAIN_BELOW = 1e21;

/** A number as Python's `json.dumps` writes it, an integral value as an `int` (the request digest's form). */
function numberText(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`requestSha256: ${String(n)} is not a JSON number`);
  if (Number.isInteger(n)) return Math.abs(n) < PLAIN_BELOW ? String(n) : BigInt(n).toString();
  if (Math.abs(n) >= FIXED_FROM) return String(n);
  const [mantissa = '', exponent = ''] = n.toExponential().split('e');
  return `${mantissa}e-${exponent.replace('-', '').padStart(2, '0')}`;
}

/** A string as Python's `json.dumps(ensure_ascii=False)` writes it, which is JSON.stringify's for well-formed text. */
function stringText(s: string): string {
  if (!s.isWellFormed()) throw new Error('requestSha256: a string holds a lone surrogate, which UTF-8 cannot hold');
  return JSON.stringify(s);
}

/**
 * The request digest's JSON (the build notes' transcripts line; the lead's call of 2026-11-26): Python's
 * `json.dumps(obj, sort_keys=True, separators=(',', ':'), ensure_ascii=False)`, encoded UTF-8 — keys sorted by code
 * point at every depth, no white space, text raw but for JSON's escapes, a non-integral number as Python's `repr`
 * writes it and an integral one as an `int` — so that `score` builds the same bytes from the frozen item.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort(byCodePoint)
      .map((key) => `${stringText(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  if (typeof value === 'number') return numberText(value);
  if (typeof value === 'string') return stringText(value);
  if (typeof value === 'boolean' || value === null) return JSON.stringify(value);
  throw new Error(`requestSha256: a ${typeof value} is not a JSON value`);
}

/** A request's digest: its `maxTokens`, `messages` and `tools` in the digest's JSON, never its `model` (the build notes). */
export function requestSha256(request: ChatRequest): string {
  const { maxTokens, messages, tools } = request;
  return createHash('sha256')
    .update(canonical({ maxTokens, messages, ...(tools === undefined ? {} : { tools }) }), 'utf8')
    .digest('hex');
}

export interface CollectProps {
  /** The SDK's model client: each call bounded by the director's `chatTimeoutMs`, and nothing shorter (R34). */
  readonly gateway: ModelClient;
  /** The time in ms. */
  readonly clock: () => number;
  /** The set and its version, `select.0`. */
  readonly set: string;
  readonly items: readonly FrozenItem[];
  /** The chunk's first and last positions, counted from 1. */
  readonly from: number;
  readonly to: number;
  /** The run model's name, `job <id>/<path>` (R33). */
  readonly model: string;
  /** The server the reading's `served` event recorded (R33, R34). */
  readonly server: number;
}

export type ChunkOutcome =
  | { readonly ok: true; readonly lines: readonly TranscriptLine[]; readonly retried: number; readonly seconds: number }
  /** An answer from another server: the reading is void and starts again from its first chunk after a serve (R34). */
  | { readonly ok: false; readonly void: true; readonly detail: string }
  | { readonly ok: false; readonly void: false; readonly result: string; readonly detail: string };

/** One item's call, sent once and once more when it fails (R34); a refusal for memory is never sent again (R6). */
async function send(
  gateway: ModelClient,
  clock: () => number,
  request: ChatRequest,
): Promise<{
  readonly answer: ChatResponse;
  readonly first?: ChatResponse & { readonly ok: false };
  readonly ms: number;
}> {
  const sent = clock();
  const answer = await gateway.chat(request);
  if (answer.ok || answer.reason === 'insufficient_resources') return { answer, ms: clock() - sent };
  const again = clock();
  return { answer: await gateway.chat(request), first: answer, ms: clock() - again };
}

/** What a chunk ends with when an item's call failed (R34, R6). */
function failedOutcome(
  set: string,
  position: number,
  id: string,
  answer: ChatResponse & { readonly ok: false },
  first: (ChatResponse & { readonly ok: false }) | undefined,
): ChunkOutcome {
  if (answer.reason === 'insufficient_resources')
    return { ok: false, void: false, result: 'stopped: insufficient resources', detail: answer.detail };
  const firstWhy =
    first === undefined || first.reason === answer.reason ? '' : ` (first ${first.reason}: ${first.detail})`;
  return {
    ok: false,
    void: false,
    result: blockFailedLine('collect', `${set} item ${String(position)}: ${answer.reason}`),
    detail: `item ${String(position)} (${id}) failed twice: ${answer.reason}: ${answer.detail}${firstWhy}`,
  };
}

/**
 * One chunk of a collection (R34): each item from `from` to `to` sent once, and once more when its call fails; a
 * second failure ends the run `stopped: block collect failed (<set> item <position>: <reason>)`, and a refusal for
 * memory `stopped: insufficient resources` at once, never sent again (R6). An answer that does not parse and one at the
 * cap are answers, written and never sent again (R37). The items are sent one at a time, in order: hence the loop.
 */
export async function collectChunk(props: CollectProps): Promise<ChunkOutcome> {
  const { gateway, clock, set, items, from, to, model, server } = props;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > items.length)
    throw new Error(`collectChunk: positions ${String(from)} to ${String(to)} of ${String(items.length)} items`);
  const began = clock();
  const lines: TranscriptLine[] = [];
  let retried = 0;
  for (let position = from; position <= to; position += 1) {
    const item = items[position - 1] as FrozenItem;
    const request = requestOf(item, model);
    const { answer, first, ms } = await send(gateway, clock, request);
    if (first !== undefined) retried += 1;
    if (!answer.ok) return failedOutcome(set, position, item.id, answer, first);
    const { measurement } = answer;
    if (measurement === undefined)
      throw new Error(
        `collectChunk: the answer for item ${String(position)} carries no measurement: ${model} is not a run model`,
      );
    if (measurement.server !== server)
      return {
        ok: false,
        void: true,
        detail: `item ${String(position)} was answered by server ${String(measurement.server)}, not the reading server ${String(server)}`,
      };
    lines.push({
      item: item.id,
      requestSha256: requestSha256(request),
      answer: { text: answer.text, toolCalls: [] },
      measurement,
      ms,
      attempt: first === undefined ? 1 : 2,
    });
  }
  return { ok: true, lines, retried, seconds: (clock() - began) / MS_PER_SECOND };
}

/** The transcripts file's text for `lines`, one JSON line each. */
export function transcriptsText(lines: readonly TranscriptLine[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join('');
}

/** A chunk's `collected` event, in the ledger's form. */
export function collectedEvent(props: {
  readonly at: string;
  readonly iteration: number;
  readonly set: string;
  readonly chunk: Chunk;
  readonly retried: number;
  readonly seconds: number;
}): Readonly<Record<string, unknown>> {
  const { at, iteration, set, chunk, retried, seconds } = props;
  return { at, iteration, event: 'collected', set, ...chunk, retried, seconds };
}

/**
 * Where a resumed reading re-enters (R4, R34): after R33's POST, at the first position no `collected` event covers
 * with the lines after it removed, when the POST answers the server the `served` event recorded; at item 1 with an
 * empty file when it answers another, or when nothing was collected.
 */
export function reentry(props: {
  readonly served: number;
  readonly posted: number;
  /** The last `collected` event's `to` for this reading, 0 when it has none. */
  readonly collectedTo: number;
  readonly transcripts: string;
}): { readonly from: number; readonly transcripts: string } {
  const { served, posted, collectedTo, transcripts } = props;
  if (served !== posted || collectedTo === 0) return { from: 1, transcripts: '' };
  const lines = transcripts.split('\n').filter((line) => line !== '');
  if (lines.length < collectedTo)
    throw new Error(
      `reentry: the transcripts hold ${String(lines.length)} lines, fewer than the ${String(collectedTo)} collected`,
    );
  return {
    from: collectedTo + 1,
    transcripts: lines
      .slice(0, collectedTo)
      .map((line) => `${line}\n`)
      .join(''),
  };
}
