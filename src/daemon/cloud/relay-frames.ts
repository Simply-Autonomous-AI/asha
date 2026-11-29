// The frame kinds a live session carries, the host's side (Cloud Connect 2, the web plan's R20 and R41): one registry,
// the same as the website's `auth-src/console/live/frames.ts`, each kind with its direction, its highest rate per
// session (a burst, then one more every so many seconds), its largest plaintext, its rule when its queue is full and,
// for a kind a tab sends, the session roles that may send it. A later project adds its kinds here.
//
// A frame's plaintext is UTF-8 JSON, an object whose `k` is the kind, with exactly the fields its kind has: `open`
// `{k, token, replaces?}`, `heartbeat` `{k, token}`, `bye` `{k}` from the tab; `caps` `{k, telemetry, memory, unified}`,
// `heartbeat_ack` `{k}` and `telemetry` `{k, cpuLoad, memUsed, memTotal, diskFree, agents, models}` from the host. Every
// kind here is at most 3 KB once padded, one AppSync metered message (R20).
//
// Cloud Connect 3 (the web plan cloud-connect-live-channels.md, Frames; R4, R32, R33) adds six kinds after them:
// `ch_action` and `ch_ack` from the tab, `ch_reply`, `ch_list`, `ch_event` and `ch_delta` from the host, their fields
// read and checked in channel-frames.ts. Project 2's 3 KB binds its own six; each of these states its own size, and
// every kind fits one AppSync event of 240 KB once sealed.

import { byCodeUnit } from '../../shared/order.js';
import { hostBodyOk, readChannelFrame, type ActionFrame, type HostChannelKind } from './channel-frames.js';
import { paddedSize, type SessionRole } from './relay-crypto.js';
import { FILE_INFO_BYTES, readFileRequest, type FileRequest } from './artifacts-frames.js';

type Direction = 'tab>host' | 'host>tab';

export interface FrameKind {
  readonly kind: string;
  readonly direction: Direction;
  /** The burst a session may send at once, then one more each `everySeconds`. */
  readonly burst: number;
  readonly everySeconds: number;
  /** The largest plaintext, in bytes of its UTF-8 JSON. */
  readonly maxBytes: number;
  /** What a sender does when its queue for the kind is full: drop the oldest frame, or close the session. */
  readonly whenFull: 'drop-oldest' | 'close';
  /** The roles that may send it, for a kind the tab sends; null for a kind the host sends. */
  readonly roles: readonly SessionRole[] | null;
}

/** Cloud Connect 3's kinds (its Frames table): the sizes are its, and none is held to project 2's 3 KB. */
const CHANNEL_KINDS: readonly FrameKind[] = [
  {
    kind: 'ch_action',
    direction: 'tab>host',
    burst: 2,
    everySeconds: 0.5,
    maxBytes: 69_632,
    whenFull: 'drop-oldest',
    roles: ['owner'],
  },
  {
    kind: 'ch_ack',
    direction: 'tab>host',
    burst: 1,
    everySeconds: 5,
    maxBytes: 1_024,
    whenFull: 'drop-oldest',
    roles: ['owner'],
  },
  {
    kind: 'ch_reply',
    direction: 'host>tab',
    burst: 2,
    everySeconds: 0.5,
    maxBytes: 1_024,
    whenFull: 'close',
    roles: null,
  },
  {
    kind: 'ch_list',
    direction: 'host>tab',
    burst: 1,
    everySeconds: 2,
    maxBytes: 122_880,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'ch_event',
    direction: 'host>tab',
    burst: 4,
    everySeconds: 0.25,
    maxBytes: 122_880,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'ch_delta',
    direction: 'host>tab',
    burst: 4,
    everySeconds: 0.25,
    maxBytes: 16_384,
    whenFull: 'drop-oldest',
    roles: null,
  },
];
/**
 * Cloud Connect 4's two kinds (the web plan cloud-connect-artifacts.md, "What a session carries"; R29): `file_req` at 1
 * a second and 1 KB, the page waiting past 4; `file_info` at 1 a second and 60 KB, the session closed past 8 waiting.
 * The plan names owner and operator as `file_req`'s senders; the operator's session role is Cloud Connect 5's, so
 * the owner's is the one this registry can name until that project adds it.
 */
const FILE_KINDS: readonly FrameKind[] = [
  {
    kind: 'file_req',
    direction: 'tab>host',
    burst: 1,
    everySeconds: 1,
    maxBytes: 1_024,
    whenFull: 'drop-oldest',
    roles: ['owner'],
  },
  {
    kind: 'file_info',
    direction: 'host>tab',
    burst: 1,
    everySeconds: 1,
    maxBytes: FILE_INFO_BYTES,
    whenFull: 'close',
    roles: null,
  },
];
const CHANNEL_KIND_NAMES: ReadonlySet<string> = new Set([...CHANNEL_KINDS, ...FILE_KINDS].map((each) => each.kind));

const ALL_ROLES: readonly SessionRole[] = ['owner'];
const ONCE_A_SESSION_SECONDS = 60;
const HEARTBEAT_SECONDS = 20;
const SAMPLE_SECONDS = 10;
const TOKEN_FRAME_BYTES = 2_000;
const SMALL_FRAME_BYTES = 64;
const CAPS_BYTES = 256;
const SAMPLE_BYTES = 3_000;
const HEARTBEAT_BURST = 3;
const CAPS_BURST = 2;

/** This project's kinds (R20): the three a tab sends and the three a host sends, as the website registers them. */
export const FRAME_KINDS: readonly FrameKind[] = [
  {
    kind: 'open',
    direction: 'tab>host',
    burst: 1,
    everySeconds: ONCE_A_SESSION_SECONDS,
    maxBytes: TOKEN_FRAME_BYTES,
    whenFull: 'close',
    roles: ALL_ROLES,
  },
  {
    kind: 'heartbeat',
    direction: 'tab>host',
    burst: HEARTBEAT_BURST,
    everySeconds: HEARTBEAT_SECONDS,
    maxBytes: TOKEN_FRAME_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'bye',
    direction: 'tab>host',
    burst: 1,
    everySeconds: ONCE_A_SESSION_SECONDS,
    maxBytes: SMALL_FRAME_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'caps',
    direction: 'host>tab',
    burst: CAPS_BURST,
    everySeconds: ONCE_A_SESSION_SECONDS,
    maxBytes: CAPS_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'heartbeat_ack',
    direction: 'host>tab',
    burst: HEARTBEAT_BURST,
    everySeconds: HEARTBEAT_SECONDS,
    maxBytes: SMALL_FRAME_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'telemetry',
    direction: 'host>tab',
    burst: HEARTBEAT_BURST,
    everySeconds: SAMPLE_SECONDS,
    maxBytes: SAMPLE_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
  ...CHANNEL_KINDS,
  ...FILE_KINDS,
];

/** The most frames a second a session's kinds may add up to in one direction (R41). */
const DIRECTION_FRAMES_PER_SECOND = 12;
/** The most a kind of this project may be once padded (R20): one 5 KB metered message as an event. */
const MAX_PADDED_BYTES = 3_072;
const DIRECTIONS: readonly Direction[] = ['tab>host', 'host>tab'];
/** AppSync's largest event, in bytes (read 2026-11-27 at https://docs.aws.amazon.com/general/latest/gr/appsync.html). */
const APPSYNC_EVENT_BYTES = 245_760;
/** The sealed envelope's JSON beside its base64url body: `{"v":1,"n":<counter>,"c":"…"}`, counter at most 16 digits. */
const ENVELOPE_OVERHEAD = 40;
const GCM_TAG_BYTES = 16;
const BASE64_IN = 3;
const BASE64_OUT = 4;

/** The bytes of a kind's largest frame once padded, sealed and encoded as an event. */
function sealedSize(maxBytes: number): number {
  return Math.ceil(((paddedSize(maxBytes) + GCM_TAG_BYTES) * BASE64_OUT) / BASE64_IN) + ENVELOPE_OVERHEAD;
}

/** What is wrong with a registry, as sentences; empty when it holds (R20, R41). */
export function registryProblems(kinds: readonly FrameKind[]): string[] {
  const names = kinds.map((each) => each.kind);
  const twice = new Set(names).size === names.length ? [] : ['a kind is registered twice'];
  const rates = DIRECTIONS.flatMap((direction) => {
    const rate = kinds
      .filter((each) => each.direction === direction)
      .reduce((sum, each) => sum + 1 / each.everySeconds, 0);
    return rate > DIRECTION_FRAMES_PER_SECOND
      ? [
          `the ${direction} kinds add up to ${String(rate)} frames a second, over ${String(DIRECTION_FRAMES_PER_SECOND)}`,
        ]
      : [];
  });
  const each = kinds.flatMap((kind) => [
    ...(!CHANNEL_KIND_NAMES.has(kind.kind) && paddedSize(kind.maxBytes) > MAX_PADDED_BYTES
      ? [`${kind.kind} is over 3 KB once padded`]
      : []),
    ...(sealedSize(kind.maxBytes) > APPSYNC_EVENT_BYTES ? [`${kind.kind} is over one AppSync event once sealed`] : []),
    ...((kind.direction === 'tab>host') === (kind.roles !== null)
      ? []
      : [`${kind.kind} names roles for the wrong direction`]),
  ]);
  return [...twice, ...rates, ...each];
}

export function kindOf(name: string): FrameKind | undefined {
  return FRAME_KINDS.find((each) => each.kind === name);
}

/** The switches a host says are on, and where its memory figure comes from (Telemetry). */
interface Caps {
  readonly telemetry: boolean;
  /** `vm_stat` on macOS (the harness's reader), `os` elsewhere (Node's `os.totalmem()` and `os.freemem()`). */
  readonly memory: 'vm_stat' | 'os';
  /** Apple silicon: the GPU shares this memory. */
  readonly unified: boolean;
}

/** One telemetry sample, exactly R28's fields. */
export interface Sample {
  /** The one-minute load average. */
  readonly cpuLoad: number;
  /** Bytes. */
  readonly memUsed: number;
  readonly memTotal: number;
  /** Bytes free under `ASHA_HOME`. */
  readonly diskFree: number;
  readonly agents: number;
  /** Catalogue ids, never a file name or a path. */
  readonly models: readonly string[];
}

/** A frame the host sends; a Cloud Connect 3 kind's body is its fields but `k`, checked as it is written. */
export type HostFrame =
  | { readonly kind: 'caps'; readonly caps: Caps }
  | { readonly kind: 'heartbeat_ack' }
  | { readonly kind: 'telemetry'; readonly sample: Sample }
  | { readonly kind: HostChannelKind; readonly body: Readonly<Record<string, unknown>> };

/** A frame from the tab, read and checked. */
export type TabFrame =
  | { readonly kind: 'open'; readonly token: string; readonly replaces?: string }
  | { readonly kind: 'heartbeat'; readonly token: string }
  | { readonly kind: 'bye' }
  | { readonly kind: 'ch_ack' }
  | ({ readonly kind: 'ch_action' } & ActionFrame)
  | ({ readonly kind: 'file_req' } & FileRequest);

/** Why a frame from the tab was dropped and counted (R20). */
export type TabFrameProblem = 'unknown-kind' | 'wrong-direction' | 'too-large' | 'malformed';

/**
 * 32 lower-case hex characters: a session id `replaces` names. Matches 32 `"0"`s; rejects 31 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const SID = /^[0-9a-f]{32}$/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactly(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** The tab frame of a registered kind's exact form, or undefined. */
function tabFrameOf(kind: string, value: Readonly<Record<string, unknown>>): TabFrame | undefined {
  if (kind === 'ch_action' || kind === 'ch_ack') return readChannelFrame(kind, value);
  if (kind === 'file_req') {
    const request = readFileRequest(value);
    return request === undefined ? undefined : { kind, ...request };
  }
  const token = value['token'];
  if (kind === 'bye') return hasExactly(value, ['k']) ? { kind: 'bye' } : undefined;
  if (kind === 'heartbeat') return hasExactly(value, ['k', 'token']) && nonEmpty(token) ? { kind, token } : undefined;
  const replaces = value['replaces'];
  if (hasExactly(value, ['k', 'token']) && nonEmpty(token)) return { kind: 'open', token };
  return hasExactly(value, ['k', 'token', 'replaces']) &&
    nonEmpty(token) &&
    typeof replaces === 'string' &&
    SID.test(replaces)
    ? { kind: 'open', token, replaces }
    : undefined;
}

/** A tab's frame from its decrypted plaintext (R20): a registered kind, of the tab's direction, within its size. */
export function readTabFrame(
  plain: Buffer,
):
  | { readonly ok: true; readonly frame: TabFrame; readonly kind: FrameKind }
  | { readonly ok: false; readonly why: TabFrameProblem } {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    return { ok: false, why: 'malformed' };
  }
  if (!isRecord(value) || typeof value['k'] !== 'string') return { ok: false, why: 'malformed' };
  const kind = kindOf(value['k']);
  if (kind === undefined) return { ok: false, why: 'unknown-kind' };
  if (kind.direction !== 'tab>host') return { ok: false, why: 'wrong-direction' };
  if (plain.length > kind.maxBytes) return { ok: false, why: 'too-large' };
  const frame = tabFrameOf(kind.kind, value);
  return frame === undefined ? { ok: false, why: 'malformed' } : { ok: true, frame, kind };
}

/** A host frame's plaintext, held to its kind's size: a frame over it is a defect and throws. */
export function writeHostFrame(frame: HostFrame): Buffer {
  let body: Readonly<Record<string, unknown>> = { k: 'heartbeat_ack' };
  if (frame.kind === 'caps') body = { k: 'caps', ...frame.caps };
  if (frame.kind === 'telemetry') body = { k: 'telemetry', ...frame.sample };
  if ('body' in frame) {
    body = { k: frame.kind, ...frame.body };
    if (!hostBodyOk(frame.kind, body)) throw new Error(`a ${frame.kind} frame is not of its form`);
  }
  const plain = Buffer.from(JSON.stringify(body), 'utf8');
  const kind = kindOf(frame.kind);
  if (kind === undefined || plain.length > kind.maxBytes)
    throw new Error(`a ${frame.kind} frame is over its registered size`);
  return plain;
}

const MS_PER_SECOND = 1_000;

/**
 * A receiver's count of one session's frames of each kind (R20): a token bucket per kind, so a frame over its kind's
 * rate is refused and counted, not acted on.
 */
export class KindRates {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  admit(kind: FrameKind, nowMs: number): boolean {
    const bucket = this.buckets.get(kind.kind) ?? { tokens: kind.burst, at: nowMs };
    const refilled = Math.min(kind.burst, bucket.tokens + (nowMs - bucket.at) / (kind.everySeconds * MS_PER_SECOND));
    const admitted = refilled >= 1;
    this.buckets.set(kind.kind, { tokens: admitted ? refilled - 1 : refilled, at: nowMs });
    return admitted;
  }
}
