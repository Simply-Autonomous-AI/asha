// Cloud Connect 6's frame kinds (the web plan cloud-connect-inference.md, "What an inference session carries"; R36,
// R37, R46): the five kinds an inference session carries beside the base kinds, their registry entries, and their
// fields, read of their exact form from the connector and checked before they are sealed from the host.
//
// A session is an inference session when the mint signed `spur: "inference"` into its `ring` (R34); it then carries
// only INFERENCE_SESSION_KINDS, and a console session none of the five (R36). The registry's 12-frames-a-second bound is
// held by each set on its own (relay-frames.ts's `registryProblems`).
//
// From the connector: `inf_req` `{k, id, op, parts, data}`, `inf_part` `{k, id, n, data}`, `inf_cancel` `{k, id}`. From
// the host: `inf_state` `{k, on, models, max}` and `inf_out` `{k, items}`, whose items carry every request in flight
// at once, so the session's rate holds whatever their number (plan review finding 6). An item is `{id, n}` and any of
// `head` (`{status, stream, retryAfter?, noRetry?}`), `text` and `end` (`{usage?}`); one with neither `text` nor `end`
// is a keep-alive. `data` is base64 of at most PIECE_BYTES of the request body.

import { byCodeUnit } from '../../shared/order.js';
import type { FrameKind } from './relay-frames.js';

/** The most bytes of a request body one `inf_req` or `inf_part` carries (R45). */
const PIECE_BYTES = 98_304;
/** The most pieces a body has: 11 of PIECE_BYTES hold the 1,048,576-byte limit (R45). */
const MAX_PIECES = 11;
/** The most bytes of an `inf_out`'s UTF-8 JSON (R46): measured in bytes, so escaped or multi-byte text cannot pass. */
const OUT_BYTES = 16_384;
/** The most items one `inf_out` carries. */
const MAX_ITEMS = 16;
/** The most requests a host runs at once for remote callers, at most (R38). */
const MAX_IN_FLIGHT = 4;
/** The most models `inf_state` names. */
const MAX_MODELS = 32;
const MIN_STATUS = 100;
const MAX_STATUS = 599;

const PIECE_FRAME_BYTES = 135_168;
const OWNER_ONLY = ['owner'] as const;

/** The five kinds (R37), in the plan's order: the connector's three, then the host's two. */
export const INFERENCE_KINDS: readonly FrameKind[] = [
  {
    kind: 'inf_req',
    direction: 'tab>host',
    burst: 2,
    everySeconds: 1,
    maxBytes: PIECE_FRAME_BYTES,
    whenFull: 'close',
    roles: OWNER_ONLY,
  },
  {
    kind: 'inf_part',
    direction: 'tab>host',
    burst: 10,
    everySeconds: 0.125,
    maxBytes: PIECE_FRAME_BYTES,
    whenFull: 'close',
    roles: OWNER_ONLY,
  },
  {
    kind: 'inf_cancel',
    direction: 'tab>host',
    burst: 2,
    everySeconds: 1,
    maxBytes: 256,
    whenFull: 'drop-oldest',
    roles: OWNER_ONLY,
  },
  {
    kind: 'inf_state',
    direction: 'host>tab',
    burst: 2,
    everySeconds: 60,
    maxBytes: 4_096,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'inf_out',
    direction: 'host>tab',
    burst: 4,
    everySeconds: 0.25,
    maxBytes: OUT_BYTES,
    whenFull: 'close',
    roles: null,
  },
];

export const INFERENCE_KIND_NAMES: ReadonlySet<string> = new Set(INFERENCE_KINDS.map((each) => each.kind));

/** A frame from the connector, read and checked. */
export type InferenceTabFrame =
  | {
      readonly kind: 'inf_req';
      readonly id: string;
      readonly op: 'chat' | 'models';
      readonly parts: number;
      readonly data: string;
    }
  | { readonly kind: 'inf_part'; readonly id: string; readonly n: number; readonly data: string }
  | { readonly kind: 'inf_cancel'; readonly id: string };

/** What a request's end reports, for the connector's log line (R41, R50). */
interface InferenceUsage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly duration_ms: number;
}

/** A request's head: its HTTP status, whether its body is an event stream, and the retry hints a refusal carries. */
interface InferenceHead {
  readonly status: number;
  readonly stream: boolean;
  /** `Retry-After`, in whole seconds. */
  readonly retryAfter?: number;
  /** `x-should-retry: false`. */
  readonly noRetry?: true;
}

/** One request's next piece in an `inf_out`: `n` counts its items from 0 (R46). */
export interface InferenceItem {
  readonly id: string;
  readonly n: number;
  readonly head?: InferenceHead;
  readonly text?: string;
  readonly end?: { readonly usage?: InferenceUsage };
}

/** A frame the host sends in an inference session. */
export type InferenceHostFrame =
  | { readonly kind: 'inf_state'; readonly on: boolean; readonly models: readonly string[]; readonly max: number }
  | { readonly kind: 'inf_out'; readonly items: readonly InferenceItem[] };

type Fields = Readonly<Record<string, unknown>>;

/**
 * A request id: 16 lower-case hex characters. Matches `"0123456789abcdef"`; rejects 15 characters and `"ABCDEF…"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B16%7D%24&testString=0123456789abcdef
 */
const REQUEST_ID = /^[0-9a-f]{16}$/;
/**
 * Base64 as `Buffer.toString('base64')` writes it, padded: `"e30="` matches, `"QQ"` (unpadded) and `"not base64!"` do
 * not. The empty string matches (a `models` request has no body).
 * https://regex101.com/?regex=%5E(%3F%3A%5BA-Za-z0-9%2B%2F%5D%7B4%7D)*(%3F%3A%5BA-Za-z0-9%2B%2F%5D%7B2%7D%3D%3D%7C%5BA-Za-z0-9%2B%2F%5D%7B3%7D%3D)%3F%24&testString=e30%3D
 */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

function whole(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high;
}

/** A request's id: 16 lower-case hexadecimal characters. */
function isId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID.test(value);
}

/** Base64 of at most PIECE_BYTES. */
function isPiece(value: unknown): value is string {
  return typeof value === 'string' && BASE64.test(value) && Buffer.from(value, 'base64').length <= PIECE_BYTES;
}

/** A connector's frame of a registered inference kind, of its exact form, or undefined: dropped and counted (R37). */
export function readInferenceFrame(kind: string, value: Fields): InferenceTabFrame | undefined {
  const { id, op, parts, data, n } = value;
  if (!isId(id)) return undefined;
  if (kind === 'inf_cancel') return keysAre(value, ['k', 'id']) ? { kind, id } : undefined;
  if (kind === 'inf_part')
    return keysAre(value, ['k', 'id', 'n', 'data']) && whole(n, 1, MAX_PIECES - 1) && isPiece(data)
      ? { kind, id, n, data }
      : undefined;
  if (kind !== 'inf_req') return undefined;
  return keysAre(value, ['k', 'id', 'op', 'parts', 'data']) &&
    (op === 'chat' || op === 'models') &&
    whole(parts, 1, MAX_PIECES) &&
    isPiece(data)
    ? { kind, id, op, parts, data }
    : undefined;
}

function usageOk(usage: InferenceUsage): boolean {
  return [usage.prompt_tokens, usage.completion_tokens, usage.duration_ms].every((each) =>
    whole(each, 0, Number.MAX_SAFE_INTEGER),
  );
}

function headOk(head: InferenceHead): boolean {
  return (
    whole(head.status, MIN_STATUS, MAX_STATUS) &&
    (head.retryAfter === undefined || whole(head.retryAfter, 0, Number.MAX_SAFE_INTEGER)) &&
    (head.noRetry === undefined || head.noRetry)
  );
}

function itemOk(item: InferenceItem): boolean {
  return (
    isId(item.id) &&
    whole(item.n, 0, Number.MAX_SAFE_INTEGER) &&
    (item.head === undefined || headOk(item.head)) &&
    (item.end?.usage === undefined || usageOk(item.end.usage))
  );
}

function hostFrameOk(frame: InferenceHostFrame): boolean {
  if (frame.kind === 'inf_state')
    return (
      whole(frame.max, 0, MAX_IN_FLIGHT) &&
      frame.models.length <= MAX_MODELS &&
      frame.models.every((each) => typeof each === 'string' && each !== '')
    );
  return frame.items.length >= 1 && frame.items.length <= MAX_ITEMS && frame.items.every(itemOk);
}

/** The bytes a host frame's fields take as UTF-8 JSON, the measure `inf_out` is packed against (R46). */
export function inferenceFrameBytes(fields: Fields): number {
  return Buffer.byteLength(JSON.stringify(fields), 'utf8');
}

/** A host frame's fields, `k` first, once checked: a frame not of its form, or over its bytes, is a defect (R37, R46). */
export function writeInferenceFrame(frame: InferenceHostFrame): Fields {
  if (!hostFrameOk(frame)) throw new Error(`an ${frame.kind} frame is not of its form`);
  const { kind, ...rest } = frame;
  const fields = { k: kind, ...rest };
  if (kind === 'inf_out' && inferenceFrameBytes(fields) > OUT_BYTES)
    throw new Error(`an inf_out frame is over ${String(OUT_BYTES)} bytes`);
  return fields;
}

/** A connector's frame's fields, `k` first (the connector's side, R37, R45): its exact form is a defect otherwise. */
export function writeInferenceTabFrame(frame: InferenceTabFrame): Fields {
  const { kind, ...rest } = frame;
  const fields = { k: kind, ...rest };
  if (readInferenceFrame(kind, fields) === undefined) throw new Error(`an ${kind} frame is not of its form`);
  return fields;
}

const HEAD_KEYS = new Set(['status', 'stream', 'retryAfter', 'noRetry']);
const ITEM_KEYS = new Set(['id', 'n', 'head', 'text', 'end']);
const USAGE_KEYS = 'completion_tokens,duration_ms,prompt_tokens';

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Fields, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function headOf(value: unknown): InferenceHead | undefined {
  if (!isFields(value) || !onlyKeys(value, HEAD_KEYS)) return undefined;
  const { status, stream, retryAfter, noRetry } = value;
  if (typeof status !== 'number' || typeof stream !== 'boolean') return undefined;
  if (retryAfter !== undefined && typeof retryAfter !== 'number') return undefined;
  if (noRetry !== undefined && noRetry !== true) return undefined;
  return {
    status,
    stream,
    ...(retryAfter === undefined ? {} : { retryAfter }),
    ...(noRetry === undefined ? {} : { noRetry }),
  };
}

function endOf(value: unknown): InferenceItem['end'] | undefined {
  if (!isFields(value)) return undefined;
  if (keysAre(value, [])) return {};
  const usage = value['usage'];
  if (!keysAre(value, ['usage']) || !isFields(usage) || Object.keys(usage).sort(byCodeUnit).join(',') !== USAGE_KEYS)
    return undefined;
  return { usage: usage as unknown as InferenceUsage };
}

function itemOf(value: unknown): InferenceItem | undefined {
  if (!isFields(value) || !onlyKeys(value, ITEM_KEYS)) return undefined;
  const { id, n, head, text, end } = value;
  if (typeof id !== 'string' || typeof n !== 'number') return undefined;
  if (text !== undefined && typeof text !== 'string') return undefined;
  const readHead = head === undefined ? undefined : headOf(head);
  const readEnd = end === undefined ? undefined : endOf(end);
  if ((head !== undefined && readHead === undefined) || (end !== undefined && readEnd === undefined)) return undefined;
  return {
    id,
    n,
    ...(readHead === undefined ? {} : { head: readHead }),
    ...(text === undefined ? {} : { text }),
    ...(readEnd === undefined ? {} : { end: readEnd }),
  };
}

/** A host frame of an inference kind, of its exact form, as the connector reads it; else undefined (R37, R46). */
export function readInferenceHostFrame(kind: string, value: Fields): InferenceHostFrame | undefined {
  let frame: InferenceHostFrame | undefined;
  if (kind === 'inf_state' && keysAre(value, ['k', 'on', 'models', 'max'])) {
    const { on, models, max } = value;
    if (typeof on === 'boolean' && Array.isArray(models) && typeof max === 'number')
      frame = { kind, on, models: models as readonly string[], max };
  } else if (kind === 'inf_out' && keysAre(value, ['k', 'items']) && Array.isArray(value['items'])) {
    const items = (value['items'] as readonly unknown[]).map(itemOf);
    if (items.every((each) => each !== undefined)) frame = { kind, items };
  }
  return frame !== undefined && hostFrameOk(frame) ? frame : undefined;
}
