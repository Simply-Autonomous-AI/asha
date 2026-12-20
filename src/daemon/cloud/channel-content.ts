// What Cloud Connect 3 relays of a channel, and to whom (the web plan cloud-connect-live-channels.md, "What is relayed",
// "Whose conversations", "Frames, sizes and rates"; R10, R14, R15, R29, R37). Pure functions and small classes, no I/O:
//
// - every relayed event is built field by field into a new object from the "Relayed" column, so a field the daemon
//   adds later is not sent until that table names it (R29); a file is its name, size and hash, never its path (R15);
// - every text passes through the harness's redaction of the secrets it holds, and a text over 256 KB is cut with the
//   transcript's own marker (R14, R29); a model's pieces are redacted across their boundaries by holding back the last
//   characters of each call and part until the next piece or the call's end;
// - `personOf` is the one rule for whose a conversation is, which `maySee` (whether a session may see it) and
//   `uploadWho` (whom a returned file is stored for, the files plan's R37) both read;
// - an event is split into at most three `ch_event` parts, and model output is batched into `ch_delta` frames of at
//   most 16 KB that drop their oldest text and name what lost it (R14).

import { basename } from 'node:path';

import { SEND_LABEL, type ModelDeltaEvent, type WatchEvent } from '../../shared/protocol.js';
import { MIN_FRAGMENT, redact } from '../modules/redact.js';
import { isSharedUser, USER_CAL_CHARS } from '../../shared/shared-user.js';
import { cutString, TRANSCRIPT_FIELD_CAP_BYTES } from '../transcripts/index.js';
import { MAX_PARTS } from './channel-frames.js';

// `sharedUserOf` lives in the shared module beside `isSharedUser`; re-exported for its existing importers.
export { sharedUserOf } from '../../shared/shared-user.js';

/** The roles a session can have: the owner's (this project) and an invited person's (Cloud Connect 5's operator). */
export type Role = 'owner' | 'operator';

/** A session as R37 asks of it: its role and its account's `cal`. */
export interface Viewer {
  readonly role: Role;
  readonly cal: string;
}

/** An account the host is shared with, as the relay token's `grants` lists it: its 40 hex `cal` is all R37 reads. */
interface GrantCal {
  readonly cal: string;
}

/**
 * Whose a conversation is (R37; the files plan's "Whose file it is"): the owner's for any user not of the cloud form;
 * for `c` and 31 hex, the account of the current grant whose `cal` starts with those 31; else nobody's.
 */
type Person =
  { readonly kind: 'owner' } | { readonly kind: 'shared'; readonly cal: string } | { readonly kind: 'nobody' };

/** The one rule for whose a conversation's `user` is (R37): the relay's routing and the files' `who` both read it. */
function personOf(user: string, grants: readonly GrantCal[]): Person {
  if (!isSharedUser(user)) return { kind: 'owner' };
  const chars = user.slice(1);
  const grant = grants.find((each) => each.cal.slice(0, USER_CAL_CHARS) === chars);
  return grant === undefined ? { kind: 'nobody' } : { kind: 'shared', cal: grant.cal };
}

/**
 * R37: whether a session may see a conversation whose `user` is `user`. An owner's session sees every local user's and
 * never another account's; an invited person's sees only conversations of its own account's grant.
 */
export function maySee(viewer: Viewer, user: string, grants: readonly GrantCal[]): boolean {
  const person = personOf(user, grants);
  if (person.kind === 'owner') return viewer.role === 'owner';
  return person.kind === 'shared' && viewer.role !== 'owner' && viewer.cal === person.cal;
}

/**
 * The files plan's R4 and R37: whom a file returned in a reply is uploaded for, `owner` or a grant's `cal`, from
 * {@link personOf}, with the user it is for; `who` null uploads nothing, and says why. The one stated exception to "uploaded for whoever gets the message" (the
 * lead's call, 2026-11-28): a reply with no `user`, or an empty one, is relayed to every session (a message outside a
 * conversation) or to the owner's, yet R4 forbids its upload.
 */
export function uploadWho(
  user: string | null,
  grants: readonly GrantCal[],
): { readonly who: string; readonly user: string } | { readonly who: null; readonly why: 'no_user' | 'no_grant' } {
  if (user === null || user === '') return { who: null, why: 'no_user' };
  const person = personOf(user, grants);
  if (person.kind === 'nobody') return { who: null, why: 'no_grant' };
  return { who: person.kind === 'owner' ? 'owner' : person.cal, user };
}

/** A text made fit to relay: redacted of the harness's secrets, then cut at `cap` bytes with the marker (R14, R29). */
export type Clean = (text: string, cap?: number) => string;

export function cleaner(secrets: () => readonly string[]): Clean {
  return (text, cap = TRANSCRIPT_FIELD_CAP_BYTES) => cutString(redact(text, secrets()), cap);
}

type Fields = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): value is string {
  return typeof value === 'string';
}

function num(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * What a builder carries beyond the relay's own column. Without it, or with `thread` false, a builder's output is what it
 * was before the argument existed, byte for byte (the old `ch_event` bodies).
 */
export interface ContentOptions {
  /**
   * Carry a conversation's `thread` (chat step 9, R17) on a message and on the call and tool events that name one: only
   * a {@link SEND_LABEL}, and only when the event or message has it.
   */
  readonly thread?: boolean;
}

/** A conversation's `thread` as a session key's stream carries it: the label itself, or nothing for anything else. */
export function sendLabel(value: unknown): string | undefined {
  return str(value) && SEND_LABEL.test(value) ? value : undefined;
}

/** The `thread` of an event or a message, when `options` ask for it. */
function threadOf(value: { readonly thread?: unknown }, options: ContentOptions): string | undefined {
  return options.thread === true ? sendLabel(value.thread) : undefined;
}

/** Only the keys whose values are defined. */
function defined(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined));
}

const KINDS = ['input', 'internal', 'output', 'status'];

/** A file as R15 relays it: its name, size and hash. `name` is a returned file's own, an attachment's its path's last part. */
function fileOf(value: unknown, clean: Clean): Record<string, unknown> | undefined {
  if (!isRecord(value) || !num(value['size']) || !str(value['sha256'])) return undefined;
  const given = value['name'];
  const path = value['path'];
  let name: string | undefined;
  if (str(given)) name = given;
  else if (str(path)) name = basename(path);
  return name === undefined ? undefined : { name: clean(name), size: value['size'], sha256: value['sha256'] };
}

function filesOf(value: unknown, clean: Clean): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((each) => fileOf(each, clean)).filter((each): each is Record<string, unknown> => each !== undefined);
}

function requestsOf(value: unknown, clean: Clean): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : [])
    .filter(isRecord)
    .filter((each) => str(each['to']) && str(each['text']))
    .map((each) => ({ to: each['to'], text: clean(String(each['text'])) }));
}

function answersOf(value: unknown, clean: Clean): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : [])
    .filter(isRecord)
    .filter((each) => str(each['from']) && str(each['outcome']))
    .map((each) =>
      defined({
        from: each['from'],
        outcome: each['outcome'],
        text: str(each['text']) ? clean(each['text']) : undefined,
        reason: str(each['reason']) ? clean(each['reason']) : undefined,
        detail: str(each['detail']) ? clean(each['detail']) : undefined,
      }),
    );
}

/** The mark of one agent consulting others, with the texts it holds, field by field. */
function callOf(value: unknown, clean: Clean): Record<string, unknown> | undefined {
  if (!isRecord(value) || !str(value['id']) || !str(value['role'])) return undefined;
  const context = value['context'];
  const parent = value['parent'];
  const earlier = value['earlier'];
  return defined({
    id: value['id'],
    role: value['role'],
    outcome: str(value['outcome']) ? value['outcome'] : undefined,
    context:
      isRecord(context) && str(context['from']) && str(context['text'])
        ? { from: context['from'], text: clean(context['text']) }
        : undefined,
    requests: value['requests'] === undefined ? undefined : requestsOf(value['requests'], clean),
    answers: value['answers'] === undefined ? undefined : answersOf(value['answers'], clean),
    earlier: Array.isArray(earlier)
      ? earlier.filter(isRecord).map((each) => ({
          requests: requestsOf(each['requests'], clean),
          answers: answersOf(each['answers'], clean),
        }))
      : undefined,
    parent:
      isRecord(parent) && str(parent['id']) && str(parent['asker'])
        ? { id: parent['id'], asker: parent['asker'] }
        : undefined,
  });
}

/** A relayed message, and whose conversation it is (null for a presence status). */
export interface RelayedMessage {
  readonly message: Record<string, unknown>;
  readonly conversation: string | null;
  readonly user: string | null;
  readonly id: string;
  /** The message asks its user a question (R21, R31). */
  readonly asks: boolean;
}

/** Whether a message's shape is one the channel writes: its id, sender, kind, text and time, and its conversation's user. */
function messageShapeOk(value: Fields): boolean {
  const { id, from, to, kind, text, at, conversation, user } = value;
  return (
    str(id) &&
    str(from) &&
    (to === null || str(to)) &&
    KINDS.includes(String(kind)) &&
    str(text) &&
    str(at) &&
    ((conversation === null && user === undefined) || (str(conversation) && str(user)))
  );
}

/**
 * A channel message, live or a transcript line, as R29 relays it, field by field; undefined for one that is not of the
 * channel's shape. Never the `approved` result, a file's path or bytes, or any field the table does not name. With
 * `options.thread`, the conversation's `thread` is carried, and nothing else changes.
 */
export function relayMessage(value: unknown, clean: Clean, options: ContentOptions = {}): RelayedMessage | undefined {
  if (!isRecord(value) || !messageShapeOk(value)) return undefined;
  const conversation = str(value['conversation']) ? value['conversation'] : null;
  const user = str(value['user']) ? value['user'] : null;
  const message = defined({
    id: value['id'],
    from: value['from'],
    to: value['to'],
    kind: value['kind'],
    text: clean(String(value['text'])),
    at: value['at'],
    conversation,
    user: user ?? undefined,
    thread: threadOf(value, options),
    asks: value['asks'] === true ? true : undefined,
    topic: str(value['topic']) ? value['topic'] : undefined,
    call: callOf(value['call'], clean),
    files: filesOf(value['files'], clean),
    attachments: filesOf(value['attachments'], clean),
  });
  return { message, conversation, user, id: String(value['id']), asks: value['asks'] === true };
}

/** The reason a tool's outcome may carry: at most 64 characters (`tool_done`). */
const OUTCOME_MAX = 64;

/** A tool event's own fields, field by field. */
function toolOf(
  event: Extract<WatchEvent, { type: 'tool_start' | 'tool_progress' | 'tool_done' }>,
  clean: Clean,
  thread: string | undefined,
): Record<string, unknown> {
  const base = {
    type: event.type,
    handle: event.handle,
    conversation: event.conversation,
    call: event.call,
    module: event.module,
    tool: event.tool,
  };
  if (event.type === 'tool_start')
    return defined({
      ...base,
      at: event.at,
      estimateSeconds: event.estimateSeconds,
      summary: clean(event.summary),
      // image-generation R39: a rung id of the module's own ladder, the model the call runs on.
      rung: event.rung,
      thread,
    });
  if (event.type === 'tool_progress')
    return defined({
      ...base,
      step: event.step,
      total: event.total,
      elapsedMs: event.elapsedMs,
      leftMs: event.leftMs,
      at: event.at,
      thread,
    });
  return {
    ...base,
    at: event.at,
    durationMs: event.durationMs,
    outcome: clean(event.outcome).slice(0, OUTCOME_MAX),
    ...(thread === undefined ? {} : { thread }),
  };
}

/**
 * The shape of a model name the relay passes (image-generation R45; short review 2026-12-06 M1): a catalogue id
 * (lower-case letters, digits, dots, dashes and underscores, 1 to 128), optionally `/` and a provider model's name (1 to
 * 64 of the same), which is all a chat call's model is (`modelName` in `src/daemon/agents/index.ts`). A measurement
 * call's model is a run model's name, `job <id>/<path>` (`src/daemon/run-models/service.ts`), its path a file name a
 * job's command wrote: a space, so never this shape. Matches "qwen3-vl-8b-instruct-q4_k_m" and "openai_compat/gpt-4.1";
 * rejects "job 9f3c2a7b1d4e5f60/model-q8_0.gguf", "a/b/c" and "Chat-Model".
 * https://regex101.com/?flavor=javascript&regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._-%5D%7B0%2C127%7D(%3F%3A%5C%2F%5Ba-z0-9%5D%5Ba-z0-9._-%5D%7B0%2C63%7D)%3F%24&testString=qwen3-vl-8b-instruct-q4_k_m%0Aopenai_compat%2Fgpt-4.1%0Ajob%209f3c2a7b1d4e5f60%2Fmodel-q8_0.gguf%0Aa%2Fb%2Fc%0AChat-Model
 */
const RELAYED_MODEL = /^[a-z0-9][a-z0-9._-]{0,127}(?:\/[a-z0-9][a-z0-9._-]{0,63})?$/;

/** A call's model as the relay passes it: whole when it is {@link RELAYED_MODEL}'s shape, and left out otherwise. */
function relayedModel(model: string): string | undefined {
  return RELAYED_MODEL.test(model) ? model : undefined;
}

/**
 * An event of the channel's stream other than a message or a model's piece, as R29 relays it, with the conversation
 * it belongs to (null when none). `watching` is the relay's own and never relayed. With `options.thread`, the conversation's
 * `thread` is carried on `model_start`, `model_done` and the three tool kinds, and nothing else changes.
 */
export function relayEvent(
  event: WatchEvent,
  clean: Clean,
  options: ContentOptions = {},
): { readonly event: Record<string, unknown>; readonly conversation: string | null } | undefined {
  switch (event.type) {
    // applications R125: a call begun, its agent and id only — no word of its output, so R29 holds for it; and
    // image-generation R45: the model it runs on, where that is an id ({@link relayedModel}), never content.
    case 'model_start':
      return {
        event: defined({
          type: event.type,
          handle: event.handle,
          conversation: event.conversation,
          call: event.call,
          model: relayedModel(event.model),
          thread: threadOf(event, options),
        }),
        conversation: event.conversation,
      };
    case 'model_done':
      return {
        event: defined({
          type: event.type,
          handle: event.handle,
          conversation: event.conversation,
          call: event.call,
          outcome: event.outcome,
          model: relayedModel(event.model),
          thread: threadOf(event, options),
        }),
        conversation: event.conversation,
      };
    case 'tool_start':
    case 'tool_progress':
    case 'tool_done':
      return { event: toolOf(event, clean, threadOf(event, options)), conversation: event.conversation };
    case 'agent_joined':
      return { event: { type: event.type, agent: event.agent }, conversation: null };
    case 'agent_left':
      return { event: { type: event.type, agent: event.agent, detail: clean(event.detail) }, conversation: null };
    case 'error':
      return { event: { type: event.type, reason: event.reason, detail: clean(event.detail) }, conversation: null };
    default:
      return undefined;
  }
}

// ------------------------------------------------------------------ splitting (R14)

/** A frame's largest plaintext, `ch_event`'s and `ch_list`'s (Frames). */
export const EVENT_FRAME_BYTES = 122_880;

function escapedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8') - 2;
}

/** Whether the code unit before `at` is the high half of a character of two, which a cut at `at` would split. */
function endsInHighSurrogate(text: string, at: number): boolean {
  const HIGH_FIRST = 0xd800;
  const HIGH_LAST = 0xdbff;
  const code = text.charCodeAt(at - 1);
  return code >= HIGH_FIRST && code <= HIGH_LAST;
}

/** The end of the longest slice of `text` from `start` whose escaped form fits `budget` bytes, whole characters only. */
function sliceEnd(text: string, start: number, budget: number): number {
  let low = start;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (escapedBytes(text.slice(start, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  // A high surrogate at the end would split a character: leave it to the next slice.
  return low > start + 1 && endsInHighSurrogate(text, low) ? low - 1 : low;
}

/**
 * The bodies of an event's `ch_event` parts: its JSON text whole when its frame fits, else in at most three slices, each
 * frame within `EVENT_FRAME_BYTES`; undefined when three are not enough.
 */
export function eventParts(channel: string, seq: number, history: boolean, eventJson: string): string[] | undefined {
  const frame = (body: string, parts: number): number =>
    Buffer.byteLength(JSON.stringify({ k: 'ch_event', channel, seq, history, part: parts, parts, body }), 'utf8');
  if (frame(eventJson, 1) <= EVENT_FRAME_BYTES) return [eventJson];
  const budget = EVENT_FRAME_BYTES - frame('', MAX_PARTS);
  const parts: string[] = [];
  let start = 0;
  while (start < eventJson.length) {
    if (parts.length === MAX_PARTS) return undefined;
    const end = sliceEnd(eventJson, start, budget);
    parts.push(eventJson.slice(start, end));
    start = end;
  }
  return parts;
}

/** The caps a message's texts are cut to, in turn, until its event fits three parts (R14: 256 KB first). */
const KB = 1_024;
export const TEXT_CAPS: readonly number[] = [TRANSCRIPT_FIELD_CAP_BYTES, 64 * KB, 16 * KB, 4 * KB];

// ------------------------------------------------------------------ model output (R14, R29)

/** One piece of a model's output as a `ch_delta` carries it. */
export interface Piece {
  readonly channel: string;
  readonly agent: string;
  readonly conversation: string;
  readonly call: string;
  readonly part: ModelDeltaEvent['part'];
  readonly seq: number;
  readonly text: string;
  readonly tool?: string;
  readonly index?: number;
}

/**
 * A channel's model pieces, redacted across their boundaries (R29): each call and part's text is held back by the
 * longest secret's length less one until more of it arrives or the call ends, so a secret split over pieces is whole
 * in one redaction. One per channel, before the pieces are fanned out to its sessions.
 */
export class PieceRedactor {
  /** Each call and part's held text, and whether any of its text has left already (what is held is then mid-text). */
  private readonly held = new Map<string, { piece: Piece; raw: string; released: boolean }>();

  constructor(private readonly secrets: () => readonly string[]) {}

  private keep(): number {
    return Math.max(0, ...this.secrets().map((each) => each.length - 1));
  }

  private static key(piece: Pick<Piece, 'call' | 'part' | 'index'>): string {
    return `${piece.call}\u0000${piece.part}\u0000${String(piece.index ?? '')}`;
  }

  /** `cut`, moved back to the start of any whole secret it would split, so a secret is redacted once, whole. */
  private safeCut(raw: string, cut: number): number {
    return this.secrets()
      .filter((secret) => secret !== '')
      .reduce((at, secret) => {
        const from = raw.lastIndexOf(secret, at - 1);
        return from >= 0 && from < at && from + secret.length > at ? from : at;
      }, cut);
  }

  /**
   * Where what leaves ends: the held-back length less one from the end, moved back before any secret or character it
   * would split, until neither moves it (a step back for a character may land inside a secret, and the reverse).
   */
  private releasable(raw: string, cut = Math.max(0, raw.length - this.keep())): number {
    const whole = this.safeCut(raw, cut);
    const next = endsInHighSurrogate(raw, whole) ? whole - 1 : whole;
    return next === cut ? cut : this.releasable(raw, next);
  }

  /**
   * Whether the start of `raw` is, or may yet turn out to be, the second half of a secret that a slice of `cut` characters
   * would not hold whole: the start of a text is redacted for one, as the saved message is, so such a start waits.
   */
  private mayBeginWithSecretsEnd(raw: string, cut: number): boolean {
    return this.secrets().some((secret) =>
      Array.from({ length: Math.max(0, secret.length - MIN_FRAGMENT) }, (_, i) => MIN_FRAGMENT + i).some(
        (n) => cut < n && secret.slice(secret.length - n).startsWith(raw.slice(0, n)),
      ),
    );
  }

  /**
   * A piece in; what of its stream may leave now, redacted, or undefined. What leaves is a slice of the text, so a secret
   * is replaced where it is whole and a fragment of one is not (a word beside a secret that begins like it is text, and
   * the held end keeps back any fragment that is the start of a secret still arriving); the text's own start, a secret's
   * second half there, is redacted as the saved message redacts it, and the text's own end by `done`. What has left, and
   * what is held until the call ends, are the saved message's text, cut in two.
   */
  push(piece: Piece): Piece | undefined {
    const key = PieceRedactor.key(piece);
    const before = this.held.get(key);
    const raw = (before?.raw ?? '') + piece.text;
    const first = before?.piece ?? piece;
    const released = before?.released ?? false;
    const cut = this.releasable(raw);
    if (cut === 0 || (!released && this.mayBeginWithSecretsEnd(raw, cut))) {
      this.held.set(key, { piece: first, raw, released });
      return undefined;
    }
    // What is held from here on is numbered from this piece.
    this.held.set(key, { piece, raw: raw.slice(cut), released: true });
    return { ...first, text: redact(raw.slice(0, cut), this.secrets(), { leading: !released, trailing: false }) };
  }

  /** The call ended: everything held for it, redacted as the end of its text. */
  done(call: string): Piece[] {
    const out: Piece[] = [];
    for (const [key, { piece, raw, released }] of [...this.held]) {
      if (piece.call !== call) continue;
      this.held.delete(key);
      if (raw !== '') out.push({ ...piece, text: redact(raw, this.secrets(), { leading: !released }) });
    }
    return out;
  }
}

/** A `ch_delta`'s largest plaintext (Frames). */
export const DELTA_FRAME_BYTES = 16_384;

interface Cut {
  readonly channel: string;
  readonly call: string;
  readonly part: Piece['part'];
}

function sameStream(a: Piece, b: Piece): boolean {
  return (
    a.channel === b.channel && a.call === b.call && a.part === b.part && a.index === b.index && a.agent === b.agent
  );
}

function pieceBody(piece: Piece): Record<string, unknown> {
  return defined({ ...piece });
}

/**
 * One session's waiting model output (R14): consecutive pieces of one call and part joined; at most one frame's worth,
 * the oldest text dropped past 16 KB and each call and part that lost text named in the next frame's `cut`.
 */
export class DeltaBatch {
  private pieces: Piece[] = [];
  private cuts: Cut[] = [];

  get empty(): boolean {
    return this.pieces.length === 0 && this.cuts.length === 0;
  }

  add(piece: Piece): void {
    const last = this.pieces.at(-1);
    if (last !== undefined && sameStream(last, piece))
      this.pieces[this.pieces.length - 1] = { ...last, text: last.text + piece.text };
    else this.pieces.push(piece);
    this.trim();
  }

  private size(): number {
    return Buffer.byteLength(JSON.stringify(this.body()), 'utf8');
  }

  private noteCut(piece: Piece): void {
    if (
      !this.cuts.some((each) => each.call === piece.call && each.part === piece.part && each.channel === piece.channel)
    )
      this.cuts.push({ channel: piece.channel, call: piece.call, part: piece.part });
  }

  /** Past 16 KB the oldest text goes first: whole pieces, then the front of the oldest left. */
  private trim(): void {
    while (this.size() > DELTA_FRAME_BYTES) {
      const oldest = this.pieces[0];
      if (oldest === undefined) return;
      this.noteCut(oldest);
      const over = this.size() - DELTA_FRAME_BYTES;
      if (this.pieces.length > 1 || escapedBytes(oldest.text) <= over) {
        this.pieces.shift();
        continue;
      }
      this.pieces[0] = { ...oldest, text: oldest.text.slice(Math.min(oldest.text.length, Math.max(1, over))) };
    }
  }

  private body(): Record<string, unknown> {
    return { k: 'ch_delta', pieces: this.pieces.map(pieceBody), cut: this.cuts };
  }

  /** The frame's body without `k`, emptied. */
  take(): { readonly pieces: Record<string, unknown>[]; readonly cut: Cut[] } {
    const taken = { pieces: this.pieces.map(pieceBody), cut: this.cuts };
    this.pieces = [];
    this.cuts = [];
    return taken;
  }

  /** Every piece of a channel dropped: its session unsubscribed it. */
  forget(channel: string): void {
    this.pieces = this.pieces.filter((each) => each.channel !== channel);
    this.cuts = this.cuts.filter((each) => each.channel !== channel);
  }
}
