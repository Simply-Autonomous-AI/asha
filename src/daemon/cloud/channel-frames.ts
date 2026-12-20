// Cloud Connect 3's six frame kinds, their fields (the web plan cloud-connect-live-channels.md, "Frames, sizes and
// rates" and "The frames' fields"; R3, R4, R13, R32, R33): a tab's `ch_action` and `ch_ack`, read of their exact form,
// and the host's `ch_reply`, `ch_list`, `ch_event` and `ch_delta`, checked before they are sealed, so a frame the host
// builds wrongly is a defect that throws, never a frame sent. The registry entries are in relay-frames.ts; the shared
// file tests/fixtures/cloud/relay-channel-vectors.json holds the website's and this side's cases.

import { byCodeUnit } from '../../shared/order.js';
import { appJobOk, appsOk } from './app-frames.js';
import { appResOk, UPLOAD_ID } from './app-requests.js';
import { fileInfoOk } from './artifacts-frames.js';
import { isoTime } from './fields.js';

/** The longest `channel`, `to` and `conversation` a frame may name. */
const NAME_MAX = 128;
/** A `ch_action`'s `id`: an integer from 0 to 2^31 − 1. */
const ID_MAX = 2_147_483_647;
/** The most parts one event is split into (R14). */
export const MAX_PARTS = 3;
/** The longest `detail` of a `refused` reply. */
const DETAIL_MAX = 64;

/** One action a tab may ask for (R3): exactly the six of the plan's table, each with exactly its fields. */
export type ChannelAction =
  | { readonly a: 'list' }
  | { readonly a: 'subscribe'; readonly channel: string; readonly details: boolean }
  | { readonly a: 'unsubscribe'; readonly channel: string }
  /** `upload` (docs/plans/archive/applications.md R82): the id of an image this session uploaded and has not yet sent. */
  | {
      readonly a: 'say';
      readonly channel: string;
      readonly text: string;
      readonly to?: string;
      readonly upload?: string;
    }
  | { readonly a: 'answer'; readonly channel: string; readonly conversation: string; readonly text: string }
  | { readonly a: 'stop'; readonly channel: string };

/** A tab's `ch_action`, read. */
export interface ActionFrame {
  readonly id: number;
  readonly action: ChannelAction;
}

type Fields = Readonly<Record<string, unknown>>;

function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function name(value: unknown): value is string {
  return text(value) && value.length <= NAME_MAX;
}

function id(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= ID_MAX;
}

const BASE = ['k', 'id', 'a'];

/** Each action's reader of a body whose `channel` is a name: its action, or undefined. */
const READERS: Readonly<Record<string, (value: Fields, channel: string) => ChannelAction | undefined>> = {
  subscribe: (value, channel) => {
    const details = value['details'];
    return keysAre(value, [...BASE, 'channel', 'details']) && typeof details === 'boolean'
      ? { a: 'subscribe', channel, details }
      : undefined;
  },
  unsubscribe: (value, channel) => (keysAre(value, [...BASE, 'channel']) ? { a: 'unsubscribe', channel } : undefined),
  stop: (value, channel) => (keysAre(value, [...BASE, 'channel']) ? { a: 'stop', channel } : undefined),
  say: (value, channel) => {
    const { text: said, to, upload } = value;
    // `to` and `upload` are each optional (R82 adds `upload`); the keys are exactly the base's, `channel`, `text` and
    // those given.
    const optional = [...(to === undefined ? [] : ['to']), ...(upload === undefined ? [] : ['upload'])];
    if (!text(said) || !keysAre(value, [...BASE, 'channel', 'text', ...optional])) return undefined;
    if (to !== undefined && !name(to)) return undefined;
    if (upload !== undefined && (typeof upload !== 'string' || !UPLOAD_ID.test(upload))) return undefined;
    return {
      a: 'say',
      channel,
      text: said,
      ...(to === undefined ? {} : { to }),
      ...(upload === undefined ? {} : { upload }),
    };
  },
  answer: (value, channel) => {
    const said = value['text'];
    const conversation = value['conversation'];
    return keysAre(value, [...BASE, 'channel', 'conversation', 'text']) && text(said) && name(conversation)
      ? { a: 'answer', channel, conversation, text: said }
      : undefined;
  },
};

/** The action of a `ch_action` body (its `k` and `id` checked by the caller), or undefined. */
function actionOf(value: Fields): ChannelAction | undefined {
  const { a, channel } = value;
  if (a === 'list') return keysAre(value, BASE) ? { a } : undefined;
  const reader = typeof a === 'string' && Object.hasOwn(READERS, a) ? READERS[a] : undefined;
  return reader !== undefined && name(channel) ? reader(value, channel) : undefined;
}

/** A tab's `ch_action` or `ch_ack` of its exact form (R3), or undefined: dropped and counted by the caller. */
export function readChannelFrame(
  kind: 'ch_action' | 'ch_ack',
  value: Fields,
): { readonly kind: 'ch_ack' } | ({ readonly kind: 'ch_action' } & ActionFrame) | undefined {
  if (kind === 'ch_ack') return keysAre(value, ['k']) ? { kind } : undefined;
  if (!id(value['id'])) return undefined;
  const action = actionOf(value);
  return action === undefined ? undefined : { kind, id: value['id'], action };
}

/** Why the host refused an action (R2, R13, R27, R30, R31; The frames' fields). */
export type ReplyWhy =
  | 'relay_off'
  | 'input_off'
  | 'unknown_channel'
  | 'not_awaiting'
  | 'too_long'
  | 'busy'
  | 'too_many_channels'
  | 'refused'
  | 'failed';

/** Why relay is off for a session (R2). */
export type OffReason = 'off' | 'not_agreed' | 'stage';

const WHYS: readonly ReplyWhy[] = [
  'relay_off',
  'input_off',
  'unknown_channel',
  'not_awaiting',
  'too_long',
  'busy',
  'too_many_channels',
  'refused',
  'failed',
];
const REASONS: readonly OffReason[] = ['off', 'not_agreed', 'stage'];
const PARTS = ['thinking', 'text', 'tool_args'] as const;

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function replyOk(body: Fields): boolean {
  if (!id(body['id'])) return false;
  if (body['ok'] === true)
    return (
      keysAre(body, ['k', 'id', 'ok']) ||
      (keysAre(body, ['k', 'id', 'ok', 'conversation']) && name(body['conversation']))
    );
  const why = WHYS.find((each) => each === body['why']);
  if (body['ok'] !== false || why === undefined) return false;
  if (why === 'relay_off')
    return keysAre(body, ['k', 'id', 'ok', 'why', 'reason']) && REASONS.some((each) => each === body['reason']);
  const detail = body['detail'];
  if (why === 'refused')
    return keysAre(body, ['k', 'id', 'ok', 'why', 'detail']) && text(detail) && detail.length <= DETAIL_MAX;
  return keysAre(body, ['k', 'id', 'ok', 'why']);
}

function agentOk(value: unknown): boolean {
  return (
    isRecord(value) &&
    keysAre(value, ['handle', 'recipe', 'working']) &&
    text(value['handle']) &&
    text(value['recipe']) &&
    typeof value['working'] === 'boolean'
  );
}

/**
 * A channel's `lastAt` (console-live-fields R7, R8): its newest relayed message's time as an ISO 8601 UTC string, or
 * null when it has none since the daemon started. Always present: an entry without it is refused.
 */
function lastAtOk(value: unknown): boolean {
  return value === null || (isoTime(value) !== undefined && (value as string).endsWith('Z'));
}

/**
 * A channel's `entry` (team-default-recipient R9): the handle of the agent a message that names none is for, one of the
 * entry's own `agents`, or null for none. Always present: an entry without it is refused.
 */
function entryOk(value: unknown, agents: readonly unknown[]): boolean {
  return value === null || agents.some((each) => isRecord(each) && each['handle'] === value);
}

function listOk(body: Fields): boolean {
  const channels = body['channels'];
  if (!Array.isArray(channels)) return false;
  if (body['mode'] === 'off')
    return (
      keysAre(body, ['k', 'mode', 'reason', 'channels']) &&
      REASONS.some((each) => each === body['reason']) &&
      channels.length === 0
    );
  return (
    (body['mode'] === 'on' || body['mode'] === 'watch') &&
    keysAre(body, ['k', 'mode', 'channels']) &&
    channels.every(
      (each) =>
        isRecord(each) &&
        keysAre(each, ['name', 'agents', 'lastAt', 'entry']) &&
        name(each['name']) &&
        lastAtOk(each['lastAt']) &&
        Array.isArray(each['agents']) &&
        each['agents'].every(agentOk) &&
        entryOk(each['entry'], each['agents']),
    )
  );
}

function count(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high;
}

function eventOk(body: Fields): boolean {
  const { part, parts } = body;
  return (
    keysAre(body, ['k', 'channel', 'seq', 'history', 'part', 'parts', 'body']) &&
    name(body['channel']) &&
    count(body['seq'], 0, Number.MAX_SAFE_INTEGER) &&
    typeof body['history'] === 'boolean' &&
    count(parts, 1, MAX_PARTS) &&
    count(part, 1, parts) &&
    typeof body['body'] === 'string'
  );
}

function pieceOk(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const base = ['channel', 'agent', 'conversation', 'call', 'part', 'seq', 'text'];
  const part = PARTS.find((each) => each === value['part']);
  const fields =
    part === 'tool_args'
      ? keysAre(value, [...base, 'tool', 'index']) &&
        text(value['tool']) &&
        count(value['index'], 0, Number.MAX_SAFE_INTEGER)
      : keysAre(value, base);
  return (
    part !== undefined &&
    fields &&
    ['channel', 'agent', 'conversation', 'call'].every((key) => name(value[key])) &&
    count(value['seq'], 0, Number.MAX_SAFE_INTEGER) &&
    typeof value['text'] === 'string'
  );
}

function cutOk(value: unknown): boolean {
  return (
    isRecord(value) &&
    keysAre(value, ['channel', 'call', 'part']) &&
    name(value['channel']) &&
    name(value['call']) &&
    PARTS.some((each) => each === value['part'])
  );
}

function deltaOk(body: Fields): boolean {
  const { pieces, cut } = body;
  return (
    keysAre(body, ['k', 'pieces', 'cut']) &&
    Array.isArray(pieces) &&
    pieces.every(pieceOk) &&
    Array.isArray(cut) &&
    cut.every(cutOk)
  );
}

/**
 * The host's kinds of this project, Cloud Connect 4's `file_info`, the console's `apps` and `app_job`
 * (console-live-fields R1, R4) and an application's `app_res` (docs/plans/archive/applications.md R62), which share its queue
 * and budget.
 */
export type HostChannelKind =
  'ch_reply' | 'ch_list' | 'ch_event' | 'ch_delta' | 'file_info' | 'apps' | 'app_job' | 'app_res';

/** Whether a host frame's body, `k` included, is exactly its kind's form (The frames' fields). */
export function hostBodyOk(kind: HostChannelKind, body: Fields): boolean {
  if (body['k'] !== kind) return false;
  if (kind === 'ch_reply') return replyOk(body);
  if (kind === 'ch_list') return listOk(body);
  if (kind === 'ch_event') return eventOk(body);
  if (kind === 'file_info') return fileInfoOk(body);
  if (kind === 'apps') return appsOk(body);
  if (kind === 'app_job') return appJobOk(body);
  if (kind === 'app_res') return appResOk(body);
  return deltaOk(body);
}
