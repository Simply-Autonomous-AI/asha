// Cloud Connect 3's channel relay, the host's side (the web plan cloud-connect-live-channels.md, How it works, Frames,
// The agreement at login, Isolation; R2, R3, R5, R8–R14, R27, R29–R33, R35, R37). It runs in the daemon beside project
// 2's sessions (relay-sessions.ts), which tell it of every session that opens and closes and hand it each `ch_action`
// and `ch_ack` decrypted on the session's own `in` (R6). It is a client of the daemon's own control API over loopback
// (channel-control.ts) and of the channel's transcript files, and of nothing else.
//
// - The mode in force is the stored one (channels.json, read every 2 s) under the stage's permission (the relay
//   token's `channels`): `off` with a reason answers every action `relay_off` and names nothing (R2); `watch` refuses
//   `say`, `answer` and `stop` with `input_off` (R27). A drop to `off` is sent to every session at once as a `ch_list`
//   of mode `off` and no channels, and every subscription and stream is dropped with it.
// - `subscribe`, `say`, `answer` and `stop` act only on a channel of the list computed from `GET /v1/health` within
//   5 s, so no frame makes the daemon create a channel (R30); request bodies are built anew from checked fields, and
//   the daemon user is never a frame's (R31).
// - Per session: at most 4 subscribed channels, each with its sequence numbers; a queue of at most 256 frames and 2 MB;
//   each kind at its registered rate; at most 1 MB of padded plaintext a minute; model output batched every 250 ms
//   (R5, R14, R32). Nothing is forwarded into a session whose tab has sent nothing for 30 s, and a `gap` follows its next
//   frame (R33). All of it is dropped in the step that closes the session (R5, R35).
// - One watch stream per channel serves every session subscribed to it, closed with the last subscription (R9).

import { ASK_WINDOW_MS, type ConversationEvent, type WatchEvent } from '../../shared/protocol.js';
import { ConversationTracker } from '../../shared/lines.js';
import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import {
  DeltaBatch,
  PieceRedactor,
  TEXT_CAPS,
  cleaner,
  eventParts,
  maySee,
  relayEvent,
  relayMessage,
  type Clean,
  type Piece,
  type RelayedMessage,
  type Viewer,
} from './channel-content.js';
import { whyFor, type FileRequest } from './artifacts-frames.js';
import type { ControlApi, PostEnd, SayBody } from './channel-control.js';
import {
  hostBodyOk,
  type ActionFrame,
  type ChannelAction,
  type HostChannelKind,
  type OffReason,
  type ReplyWhy,
} from './channel-frames.js';
import { effectiveMode, type ChannelSettings } from './channel-settings.js';
import { paddedSize } from './relay-crypto.js';
import { KindRates, kindOf, type FrameKind } from './relay-frames.js';
import type { Grant } from './relay-api.js';
import type { ChannelHook, ChannelSession } from './relay-sessions.js';
import type { RelayClock } from './relay-socket.js';

/** R5: the most channels one session subscribes to. */
const MAX_SUBSCRIPTIONS = 4;
/** R10: the most history messages sent on a subscribe. */
const HISTORY_MESSAGES = 50;
/** R8, R30: the list is read again this often while a session wants it, and is current for this long. */
const LIST_EVERY_MS = 5_000;
/** R36: the stored mode is read this often, so a change reaches open sessions within 5 s. */
const MODE_POLL_MS = 2_000;
/** R33: a session whose tab has sent nothing this long is not forwarded to. */
export const QUIET_MS = 30_000;
/** A watch stream the daemon ended is opened again after this long, with a `gap`. */
const REOPEN_MS = 5_000;
/** R31: the most conversation streams one session holds. */
export const MAX_STREAMS = 8;
/** R13: the longest text a `say` or `answer` may carry, in UTF-8 bytes. */
const TEXT_MAX_BYTES = 65_536;
/** R32: one session's queue. */
const QUEUE_FRAMES = 256;
const QUEUE_BYTES = 2 * 1_024 * 1_024;
/** R14: the padded plaintext one session may be sent in a minute. */
const MINUTE_BYTES = 1_024 * 1_024;
/** R14: model output leaves this often. */
const TICK_MS = 250;
const MINUTE_MS = 60_000;

export interface ChannelRelayDeps {
  readonly clock: RelayClock;
  readonly logger: Logger;
  readonly api: ControlApi;
  /** The binding's stored mode, agreement and user, or undefined when the host is not bound. */
  readonly readSettings: () => Promise<ChannelSettings | undefined>;
  /** Whether the stage permits channels for this host's account: the last relay token's `channels` (R25). */
  readonly stageAllows: () => boolean;
  /** The accounts this host is shared with: the last relay token's `grants`, which R37's routing reads. */
  readonly grants: () => readonly Grant[];
  /** Every record of the channel's two newest transcript day files, oldest first (R10). */
  readonly history: (channel: string) => Promise<readonly unknown[]>;
  /** The secrets the harness holds, which no relayed text may carry (R29). */
  readonly secrets: () => readonly string[];
  /** Whether a tool an agent's model calls may be consequential: its `tool_args` pieces never leave (R29). */
  readonly consequential: (handle: string, tool: string) => boolean;
  /** The open sessions and the last action from the website changed, for `--cloud status` (R36). */
  readonly reported?: (report: ChannelReport) => void;
  /** Cloud Connect 4's uploader, where the daemon runs one: each relayed reply's files, and each `file_req`. */
  readonly files?: FilesHook;
}

/** What Cloud Connect 4's uploader takes from the relay (the web plan cloud-connect-artifacts R4, R7, R29). */
export interface FilesHook {
  /** A reply relayed live, with the files its agent returned (never a history line). */
  returned(channel: string, reply: RelayedMessage, files: unknown): Promise<void>;
  /** A session's `file_req`; `listRoom` is whether 256 KB of the minute's budget is unused (R29). */
  request(
    viewer: Viewer & { readonly sid: string },
    request: FileRequest,
    listRoom: boolean,
    answer: (body: Readonly<Record<string, unknown>>) => void,
  ): Promise<void>;
}

/** CC4's R29: a list page is sent only while this much of the minute's budget is unused. */
const LIST_ROOM_BYTES = 262_144;
/** CC4's What a session carries: more `file_info` frames than this waiting are not kept. */
const FILE_QUEUE = 8;

/** What `--cloud status` shows of the website (R36). */
/** An action from the website that `--cloud status` names (R36). */
export type WebsiteAction = 'say' | 'answer' | 'stop';

export interface ChannelReport {
  readonly sessions: readonly { readonly cal: string; readonly openedAt: string }[];
  readonly last: { readonly at: string; readonly cal: string; readonly action: WebsiteAction } | null;
}

type Mode = { readonly mode: 'on' | 'watch' } | { readonly mode: 'off'; readonly reason: OffReason };

interface Sub {
  readonly details: boolean;
  seq: number;
  /** While history is read: what arrived live, sent after it (R10). */
  holding: { readonly event: Record<string, unknown>; readonly id?: string }[] | null;
  /** The ids sent as history (at most 50): a live copy of one is not sent again (R10). */
  readonly historyIds: Set<string>;
}

interface Queued {
  readonly kind: HostChannelKind;
  readonly body: Readonly<Record<string, unknown>>;
  readonly bytes: number;
  readonly channel?: string;
}

interface State {
  readonly session: ChannelSession;
  readonly openedAt: string;
  readonly subs: Map<string, Sub>;
  readonly queue: Queued[];
  /** CC4's `file_info` frames: sent after the chat's, from the same budget, so no chat frame waits for one (R29). */
  readonly files: Queued[];
  readonly rates: KindRates;
  readonly sent: { readonly at: number; readonly bytes: number }[];
  readonly delta: DeltaBatch;
  readonly streams: Set<() => void>;
  wantsList: boolean;
  lastList: string | undefined;
  heardAt: number;
  quiet: boolean;
  queuedBytes: number;
  pumping: (() => void) | undefined;
}

interface Watch {
  hangUp: (() => void) | undefined;
  /** Each conversation's user, from a message seen on the stream or read from the transcript (R37). */
  readonly users: Map<string, string>;
  /** Each conversation waiting on a question, and the user it was put to (R31). */
  readonly asks: Map<string, string>;
  readonly redactor: PieceRedactor;
  /** Events of a conversation whose user is being looked up in the transcript. */
  readonly pending: Map<string, WatchEvent[]>;
  reopen: (() => void) | undefined;
}

interface ListedChannel {
  readonly name: string;
  readonly agents: readonly { readonly handle: string; readonly recipe: string; readonly working: boolean }[];
}

/** A registered kind of this project's: every one is registered, so a missing one is a defect. */
function registered(kind: HostChannelKind): FrameKind {
  const found = kindOf(kind);
  if (found === undefined) throw new Error(`the frame kind ${kind} is not registered`);
  return found;
}

function bytesOf(kind: HostChannelKind, body: Readonly<Record<string, unknown>>): number {
  return Buffer.byteLength(JSON.stringify({ k: kind, ...body }), 'utf8');
}

/** The relay of channels into every open session: built once with the daemon's relay, `stop` at its stop. */
export class ChannelRelay implements ChannelHook {
  /** What was dropped and counted, by why (R3, R32, R37). */
  readonly counts = new Map<string, number>();
  private readonly states = new Map<string, State>();
  private readonly watches = new Map<string, Watch>();
  private settings: ChannelSettings | undefined;
  private current: Mode = { mode: 'off', reason: 'off' };
  private list: { readonly at: number; readonly channels: readonly ListedChannel[] } | undefined;
  private listing: Promise<void> | undefined;
  private last: ChannelReport['last'] = null;
  private stopped = false;
  private readonly timers = new Map<string, () => void>();
  private readonly clean: Clean;

  constructor(private readonly deps: ChannelRelayDeps) {
    this.clean = cleaner(deps.secrets);
  }

  /** Reads the mode now and every 2 s after. */
  async start(): Promise<void> {
    await this.readMode();
    this.every('mode', MODE_POLL_MS, () => this.readMode());
    this.every('quiet', TICK_MS * 4, () => {
      this.checkQuiet();
      return Promise.resolve();
    });
  }

  stop(): void {
    this.stopped = true;
    this.timers.forEach((cancel) => {
      cancel();
    });
    this.timers.clear();
    [...this.states.keys()].forEach((sid) => {
      this.closed(sid);
    });
  }

  private every(name: string, ms: number, run: () => Promise<void>): void {
    this.timers.set(
      name,
      this.deps.clock.schedule(() => {
        void this.repeat(name, ms, run);
      }, ms),
    );
  }

  private async repeat(name: string, ms: number, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.deps.logger.error('cloud.channel_relay_failed', { step: name, error });
    }
    if (!this.stopped) this.every(name, ms, run);
  }

  private count(why: string): void {
    this.counts.set(why, (this.counts.get(why) ?? 0) + 1);
  }

  /** The mode in force: the stage's permission first, then the stored agreement and mode (R2, R25). */
  private modeOf(settings: ChannelSettings | undefined): Mode {
    if (settings === undefined) return { mode: 'off', reason: 'off' };
    if (!this.deps.stageAllows()) return { mode: 'off', reason: 'stage' };
    return effectiveMode(settings);
  }

  private async readMode(): Promise<void> {
    this.settings = await this.deps.readSettings();
    const next = this.modeOf(this.settings);
    const before = this.current;
    this.current = next;
    if (before.mode === next.mode && (before.mode !== 'off' || next.mode !== 'off' || before.reason === next.reason))
      return;
    this.deps.logger.info('cloud.channel_mode', {
      mode: next.mode,
      ...(next.mode === 'off' ? { reason: next.reason } : {}),
    });
    if (next.mode === 'off') {
      this.states.forEach((state) => {
        this.dropAll(state);
        this.enqueue(state, 'ch_list', { mode: 'off', reason: next.reason, channels: [] });
      });
      return;
    }
    this.states.forEach((state) => {
      if (state.wantsList) void this.sendList(state);
    });
  }

  // ------------------------------------------------------------------ sessions (ChannelHook)

  opened(session: ChannelSession): void {
    this.states.set(session.sid, {
      session,
      openedAt: new Date(this.deps.clock.now()).toISOString(),
      subs: new Map(),
      queue: [],
      files: [],
      rates: new KindRates(),
      sent: [],
      delta: new DeltaBatch(),
      streams: new Set(),
      wantsList: false,
      lastList: undefined,
      heardAt: this.deps.clock.now(),
      quiet: false,
      queuedBytes: 0,
      pumping: undefined,
    });
    this.report();
  }

  heard(sid: string): void {
    const state = this.states.get(sid);
    if (state === undefined) return;
    state.heardAt = this.deps.clock.now();
    if (!state.quiet) return;
    state.quiet = false;
    // R33: the tab reads history again.
    [...state.subs.keys()].forEach((channel) => {
      this.sendEvent(state, channel, { type: 'gap' }, false);
    });
  }

  closed(sid: string): void {
    const state = this.states.get(sid);
    if (state === undefined) return;
    this.states.delete(sid);
    this.dropAll(state);
    state.pumping?.();
    this.report();
  }

  frame(
    sid: string,
    frame:
      | { readonly kind: 'ch_ack' }
      | ({ readonly kind: 'ch_action' } & ActionFrame)
      | ({ readonly kind: 'file_req' } & FileRequest),
  ): void {
    const state = this.states.get(sid);
    if (state === undefined || frame.kind === 'ch_ack') return;
    if (frame.kind === 'file_req') {
      void this.fileRequest(state, frame);
      return;
    }
    void this.actSafely(state, frame.id, frame.action);
  }

  // ------------------------------------------------------------------ Cloud Connect 4's files (its R7, R29, R39)

  /** A `file_req`: answered `off` with no uploader or the relay off, else by the uploader for this session's files. */
  private async fileRequest(state: State, request: FileRequest): Promise<void> {
    const answer = (body: Readonly<Record<string, unknown>>): void => {
      this.enqueueFile(state, { id: request.id, ...body });
    };
    const files = this.deps.files;
    if (files === undefined || this.current.mode === 'off') {
      answer({ why: 'off' });
      return;
    }
    try {
      await files.request(state.session, request, this.unused(state) >= LIST_ROOM_BYTES, answer);
    } catch (error) {
      this.deps.logger.error('cloud.file_request_failed', { form: request.form, error });
      answer({ why: 'failed' });
    }
  }

  /** A `file_info` announcement to every session that may see `user`'s conversations (CC4's R7). */
  announce(user: string, body: Readonly<Record<string, unknown>>): void {
    const grants = this.deps.grants();
    this.states.forEach((state) => {
      if (maySee(state.session, user, grants)) this.enqueueFile(state, body);
    });
  }

  /** One `file_info` waiting, a refusal named as R39 lets this session's role learn it. */
  private enqueueFile(state: State, given: Readonly<Record<string, unknown>>): void {
    if (!this.live(state)) return;
    const why = given['why'];
    const body = typeof why === 'string' ? { ...given, why: whyFor(state.session.role, why) } : given;
    if (state.files.length >= FILE_QUEUE) {
      this.count('file-queue-full');
      return;
    }
    if (!hostBodyOk('file_info', { k: 'file_info', ...body })) throw new Error('a file_info frame is not of its form');
    state.files.push({ kind: 'file_info', body, bytes: bytesOf('file_info', body) });
    this.pump(state);
  }

  /** The padded plaintext of the current minute's 1 MB not yet used (R14; CC4's R29). */
  private unused(state: State): number {
    const now = this.deps.clock.now();
    while ((state.sent[0]?.at ?? now) <= now - MINUTE_MS) state.sent.shift();
    return MINUTE_BYTES - state.sent.reduce((sum, each) => sum + each.bytes, 0);
  }

  private async actSafely(state: State, id: number, action: ChannelAction): Promise<void> {
    try {
      await this.act(state, id, action);
    } catch (error) {
      this.deps.logger.error('cloud.channel_action_failed', { action: action.a, error });
      this.reply(state, id, 'failed');
    }
  }

  private report(): void {
    this.deps.reported?.({
      sessions: [...this.states.values()].map((each) => ({ cal: each.session.cal, openedAt: each.openedAt })),
      last: this.last,
    });
  }

  /** Every subscription and conversation stream of a session dropped, and what waits for it. */
  private dropAll(state: State): void {
    [...state.subs.keys()].forEach((channel) => {
      this.unsubscribe(state, channel);
    });
    state.streams.forEach((hangUp) => {
      hangUp();
    });
    state.streams.clear();
    state.files.splice(0);
    state.wantsList = false;
    state.lastList = undefined;
  }

  // ------------------------------------------------------------------ sending (R14, R32)

  private live(state: State): boolean {
    return this.states.get(state.session.sid) === state;
  }

  private reply(state: State, id: number, why?: ReplyWhy, extra: Readonly<Record<string, unknown>> = {}): void {
    this.enqueue(state, 'ch_reply', why === undefined ? { id, ok: true, ...extra } : { id, ok: false, why, ...extra });
  }

  private enqueue(
    state: State,
    kind: HostChannelKind,
    body: Readonly<Record<string, unknown>>,
    channel?: string,
  ): void {
    if (!this.live(state)) return;
    const bytes = bytesOf(kind, body);
    if (kind === 'ch_list') {
      // Only the newest list waits.
      const index = state.queue.findIndex((each) => each.kind === 'ch_list');
      if (index >= 0) this.unqueue(state, index);
    }
    const full = state.queue.length >= QUEUE_FRAMES || state.queuedBytes + bytes > QUEUE_BYTES;
    if (full && kind === 'ch_event' && channel !== undefined) {
      this.overflow(state, channel);
      return;
    }
    state.queue.push({ kind, body, bytes, ...(channel === undefined ? {} : { channel }) });
    state.queuedBytes += bytes;
    this.pump(state);
  }

  private unqueue(state: State, index: number): void {
    const [removed] = state.queue.splice(index, 1);
    if (removed !== undefined) state.queuedBytes -= removed.bytes;
  }

  /** R32: the channel's waiting events dropped and counted, one `gap` in their place. */
  private overflow(state: State, channel: string): void {
    for (let index = state.queue.length - 1; index >= 0; index -= 1) {
      if (state.queue[index]?.kind === 'ch_event' && state.queue[index]?.channel === channel) {
        this.unqueue(state, index);
        this.count('queue-full');
      }
    }
    const sub = state.subs.get(channel);
    if (sub === undefined) return;
    const body = { channel, seq: sub.seq, history: false, part: 1, parts: 1, body: JSON.stringify({ type: 'gap' }) };
    sub.seq += 1;
    state.queue.push({ kind: 'ch_event', body, bytes: bytesOf('ch_event', body), channel });
    state.queuedBytes += bytesOf('ch_event', body);
    this.pump(state);
  }

  /** The padded plaintext sent in the last minute, with `bytes` more, fits 1 MB (R14). */
  private budgetFits(state: State, bytes: number): boolean {
    const now = this.deps.clock.now();
    while ((state.sent[0]?.at ?? now) <= now - MINUTE_MS) state.sent.shift();
    return state.sent.reduce((sum, each) => sum + each.bytes, 0) + paddedSize(bytes) <= MINUTE_BYTES;
  }

  private sendNow(state: State, kind: HostChannelKind, body: Readonly<Record<string, unknown>>, bytes: number): void {
    state.sent.push({ at: this.deps.clock.now(), bytes: paddedSize(bytes) });
    state.session.send({ kind, body });
  }

  /** Sends what each kind's rate and the minute's budget allow now, and comes back in 250 ms while anything waits. */
  private pump(state: State): void {
    if (state.pumping !== undefined || !this.live(state)) return;
    const now = this.deps.clock.now();
    while (state.queue.length > 0) {
      const head = state.queue[0];
      if (head === undefined || !this.budgetFits(state, head.bytes)) break;
      if (!state.rates.admit(registered(head.kind), now)) break;
      this.unqueue(state, 0);
      this.sendNow(state, head.kind, head.body, head.bytes);
    }
    this.pumpFiles(state, now);
    if (!state.delta.empty && !state.quiet) {
      const taken = state.delta.take();
      const bytes = bytesOf('ch_delta', taken);
      if (this.budgetFits(state, bytes) && state.rates.admit(registered('ch_delta'), now))
        this.sendNow(state, 'ch_delta', taken, bytes);
      else
        taken.pieces.forEach((piece) => {
          state.delta.add(piece as unknown as Piece);
        });
    }
    if (state.queue.length === 0 && state.files.length === 0 && state.delta.empty) return;
    state.pumping = this.deps.clock.schedule(() => {
      state.pumping = undefined;
      this.pump(state);
    }, TICK_MS);
  }

  /** CC4's R29: a `file_info` only after the chat's frames, so none of them waits for one. */
  private pumpFiles(state: State, now: number): void {
    while (state.queue.length === 0 && state.files.length > 0) {
      const head = state.files[0];
      if (head === undefined || !this.budgetFits(state, head.bytes)) break;
      if (!state.rates.admit(registered(head.kind), now)) break;
      state.files.shift();
      this.sendNow(state, head.kind, head.body, head.bytes);
    }
  }

  /** One relayed event into one session's subscription, in its sequence, split into parts (R11, R14). */
  private sendEvent(state: State, channel: string, event: Record<string, unknown>, history: boolean): void {
    const sub = state.subs.get(channel);
    if (sub === undefined) return;
    const parts = eventParts(channel, sub.seq, history, JSON.stringify(event));
    if (parts === undefined) {
      this.count('event-too-large');
      return;
    }
    const seq = sub.seq;
    sub.seq += 1;
    parts.forEach((body, index) => {
      this.enqueue(state, 'ch_event', { channel, seq, history, part: index + 1, parts: parts.length, body }, channel);
    });
  }

  // ------------------------------------------------------------------ the list (R8, R30)

  private async refreshList(): Promise<void> {
    if (this.list !== undefined && this.list.at > this.deps.clock.now() - LIST_EVERY_MS) return;
    this.listing ??= this.readList();
    try {
      await this.listing;
    } finally {
      this.listing = undefined;
    }
  }

  private async readList(): Promise<void> {
    const agents = await this.deps.api.health();
    const names = [...new Set(agents.map((each) => each.channel))].sort(byCodeUnit);
    const working = await Promise.all(names.map((name) => this.deps.api.working(name)));
    this.list = {
      at: this.deps.clock.now(),
      channels: names.map((name, index) => ({
        name,
        agents: agents
          .filter((each) => each.channel === name)
          .map((each) => ({
            handle: each.handle,
            recipe: each.recipe,
            working: working[index]?.has(each.handle) === true,
          })),
      })),
    };
  }

  private listed(channel: string): ListedChannel | undefined {
    return this.list?.channels.find((each) => each.name === channel);
  }

  private async sendList(state: State): Promise<void> {
    await this.refreshList();
    const mode = this.current;
    if (mode.mode === 'off' || !this.live(state)) return;
    const body = { mode: mode.mode, channels: this.list?.channels ?? [] };
    const text = JSON.stringify(body);
    if (text === state.lastList) return;
    state.lastList = text;
    this.enqueue(state, 'ch_list', body);
  }

  /** While any session wants the list: read every 5 s and sent where it changed (R8). */
  private keepListing(): void {
    if (this.timers.has('list')) return;
    this.every('list', LIST_EVERY_MS, async () => {
      const wanting = [...this.states.values()].filter((each) => each.wantsList);
      if (wanting.length === 0 || this.current.mode === 'off') return;
      this.list = undefined;
      await Promise.all(wanting.map((each) => this.sendList(each)));
    });
  }

  // ------------------------------------------------------------------ actions (R3, R12, R13, R27, R30, R31)

  private async act(state: State, id: number, action: ChannelAction): Promise<void> {
    const mode = this.current;
    if (mode.mode === 'off') {
      this.reply(state, id, 'relay_off', { reason: mode.reason });
      return;
    }
    if (action.a === 'list') {
      state.wantsList = true;
      state.lastList = undefined;
      this.reply(state, id);
      this.keepListing();
      await this.sendList(state);
      return;
    }
    if (action.a === 'unsubscribe') {
      this.unsubscribe(state, action.channel);
      this.reply(state, id);
      return;
    }
    if (action.a !== 'subscribe' && mode.mode === 'watch') {
      this.reply(state, id, 'input_off');
      return;
    }
    await this.refreshList();
    const listed = this.listed(action.channel);
    if (listed === undefined) {
      this.reply(state, id, 'unknown_channel');
      return;
    }
    if (action.a === 'subscribe') {
      await this.subscribe(state, id, action.channel, action.details);
      return;
    }
    if (action.a === 'stop') {
      await this.stopChannel(state, id, action.channel);
      return;
    }
    this.converse(state, id, action, listed);
  }

  private log(state: State, action: WebsiteAction, channel: string, user: string, outcome: string): void {
    this.deps.logger.info(action === 'stop' ? 'cloud.channel_stop' : 'cloud.channel_action', {
      action,
      cal: state.session.cal,
      role: state.session.role,
      user,
      channel,
      outcome,
    });
  }

  private noteLast(state: State, action: WebsiteAction): void {
    this.last = { at: new Date(this.deps.clock.now()).toISOString(), cal: state.session.cal, action };
    this.report();
  }

  private async stopChannel(state: State, id: number, channel: string): Promise<void> {
    const user = this.settings?.user ?? '';
    // R12: the line is written before the daemon is asked.
    this.log(state, 'stop', channel, user, 'asked');
    this.noteLast(state, 'stop');
    const answer = await this.deps.api.stop(channel);
    this.log(state, 'stop', channel, user, answer.ok ? 'ok' : answer.detail);
    if (answer.ok) this.reply(state, id);
    else this.reply(state, id, 'refused', { detail: answer.detail });
  }

  /** `say` and `answer` (R12, R13, R21, R31): a body of exactly its fields, the user never the tab's. */
  private converse(
    state: State,
    id: number,
    action: Extract<ChannelAction, { a: 'say' | 'answer' }>,
    listed: ListedChannel,
  ): void {
    if (Buffer.byteLength(action.text, 'utf8') > TEXT_MAX_BYTES) {
      this.reply(state, id, 'too_long');
      return;
    }
    let body: SayBody;
    if (action.a === 'say') {
      if (action.to !== undefined && !listed.agents.some((each) => each.handle === action.to)) {
        this.reply(state, id, 'unknown_channel');
        return;
      }
      const user = this.settings?.user;
      if (user === undefined) {
        this.reply(state, id, 'relay_off', { reason: 'not_agreed' });
        return;
      }
      body = {
        channel: action.channel,
        user,
        message: action.text,
        ...(action.to === undefined ? {} : { to: action.to }),
      };
    } else {
      const asker = this.watches.get(action.channel)?.asks.get(action.conversation);
      if (asker === undefined || !maySee(state.session, asker, this.deps.grants())) {
        this.reply(state, id, 'not_awaiting');
        return;
      }
      body = { channel: action.channel, user: asker, message: action.text, conversation: action.conversation };
    }
    if (state.streams.size >= MAX_STREAMS) {
      this.reply(state, id, 'busy');
      return;
    }
    this.follow(state, id, action.a, body);
  }

  /** The conversation's stream, read with the shared settle rule and hung up when it settles, idles 10 min or the session closes. */
  private follow(state: State, id: number, action: 'say' | 'answer', body: SayBody): void {
    const tracker = new ConversationTracker(
      { stdout: () => undefined, stderr: () => undefined, progress: () => undefined },
      { sameBuild: true, deltas: null },
    );
    let replied = false;
    let idle: (() => void) | undefined;
    let hangUp: () => void = () => undefined;
    const finish = (): void => {
      idle?.();
      hangUp();
      state.streams.delete(finish);
    };
    const touch = (): void => {
      idle?.();
      idle = this.deps.clock.schedule(finish, ASK_WINDOW_MS);
    };
    const onEvent = (event: ConversationEvent): void => {
      touch();
      if (event.type === 'posted' && !replied) {
        replied = true;
        this.log(state, action, body.channel, body.user, 'posted');
        this.reply(state, id, undefined, { conversation: event.message.conversation });
      }
      if (tracker.handle(event) !== undefined) finish();
    };
    const onEnd = (end: PostEnd): void => {
      finish();
      if (replied) return;
      replied = true;
      if (end.ok) return;
      const detail = 'detail' in end ? end.detail : 'failed';
      this.log(state, action, body.channel, body.user, detail);
      if ('detail' in end)
        this.reply(
          state,
          id,
          end.detail === 'not_awaiting' ? 'not_awaiting' : 'refused',
          end.detail === 'not_awaiting' ? {} : { detail: end.detail },
        );
      else {
        this.deps.logger.error('cloud.channel_post_failed', { action, error: end.error });
        this.reply(state, id, 'failed');
      }
    };
    state.streams.add(finish);
    this.noteLast(state, action);
    touch();
    hangUp = this.deps.api.post(body, onEvent, onEnd);
  }

  // ------------------------------------------------------------------ subscriptions (R5, R9, R10, R37)

  private async subscribe(state: State, id: number, channel: string, details: boolean): Promise<void> {
    if (!state.subs.has(channel) && state.subs.size >= MAX_SUBSCRIPTIONS) {
      this.reply(state, id, 'too_many_channels');
      return;
    }
    // A repeated subscribe replaces the subscription and sends the history again.
    state.subs.delete(channel);
    state.delta.forget(channel);
    this.reply(state, id);
    const sub: Sub = { details, seq: 0, holding: [], historyIds: new Set() };
    state.subs.set(channel, sub);
    const watch = this.watch(channel);
    const records = await this.deps.history(channel);
    if (state.subs.get(channel) !== sub || !this.live(state)) return;
    const sent = sub.historyIds;
    const seen = records
      .map((record) => this.historyMessage(watch, record))
      .filter((each): each is RelayedMessage => each !== undefined)
      .filter((each) => each.user === null || maySee(state.session, each.user, this.deps.grants()));
    seen.slice(-HISTORY_MESSAGES).forEach((each) => {
      sent.add(each.id);
      this.sendEvent(state, channel, { type: 'message', message: each.message }, true);
    });
    const held = sub.holding;
    sub.holding = null;
    (held ?? [])
      .filter((each) => each.id === undefined || !sent.has(each.id))
      .forEach((each) => {
        this.sendEvent(state, channel, each.event, false);
      });
  }

  /** A transcript record as history: a message line only, its conversation's user and question noted (R10, R37). */
  private historyMessage(watch: Watch, record: unknown): RelayedMessage | undefined {
    if (record === null) {
      this.count('unreadable-history-line');
      return undefined;
    }
    if (typeof record !== 'object' || (record as { type?: unknown }).type !== 'message') return undefined;
    const relayed = this.fitted(record);
    if (relayed === undefined) {
      this.count('bad-history-line');
      return undefined;
    }
    this.note(watch, relayed);
    return relayed;
  }

  /** A message whose event fits three parts: its texts cut to 256 KB, then smaller (R14). */
  private fitted(value: unknown): RelayedMessage | undefined {
    let relayed: RelayedMessage | undefined;
    for (const cap of TEXT_CAPS) {
      relayed = relayMessage(value, (text) => this.clean(text, cap));
      if (relayed === undefined) return undefined;
      const event = JSON.stringify({ type: 'message', message: relayed.message });
      if (eventParts('x'.repeat(128), Number.MAX_SAFE_INTEGER, true, event) !== undefined) return relayed;
    }
    return relayed;
  }

  /** A message's conversation, its user and any question it asks (R31, R37). */
  private note(watch: Watch, message: RelayedMessage): void {
    if (message.conversation === null || message.user === null) return;
    watch.users.set(message.conversation, message.user);
    if (message.asks) watch.asks.set(message.conversation, message.user);
    else if (message.message['kind'] === 'input') watch.asks.delete(message.conversation);
  }

  private unsubscribe(state: State, channel: string): void {
    if (!state.subs.delete(channel)) return;
    state.delta.forget(channel);
    for (let index = state.queue.length - 1; index >= 0; index -= 1)
      if (state.queue[index]?.channel === channel) this.unqueue(state, index);
    this.release(channel);
  }

  /** R9: the channel's watch closed when no session is subscribed to it. */
  private release(channel: string): void {
    if ([...this.states.values()].some((each) => each.subs.has(channel))) return;
    const watch = this.watches.get(channel);
    if (watch === undefined) return;
    this.watches.delete(channel);
    watch.hangUp?.();
    watch.reopen?.();
  }

  private watch(channel: string): Watch {
    const held = this.watches.get(channel);
    if (held !== undefined) return held;
    const watch: Watch = {
      hangUp: undefined,
      users: new Map(),
      asks: new Map(),
      redactor: new PieceRedactor(this.deps.secrets),
      pending: new Map(),
      reopen: undefined,
    };
    this.watches.set(channel, watch);
    this.openWatch(channel, watch);
    return watch;
  }

  private openWatch(channel: string, watch: Watch): void {
    watch.hangUp = this.deps.api.watch(
      channel,
      (event) => {
        if (this.watches.get(channel) === watch) this.dispatch(channel, watch, event);
      },
      (error) => {
        if (this.watches.get(channel) !== watch) return;
        if (error !== undefined)
          this.deps.logger.warn('cloud.channel_watch_ended', {
            detail: error instanceof Error ? error.message : JSON.stringify(error),
          });
        watch.hangUp = undefined;
        watch.reopen = this.deps.clock.schedule(() => {
          watch.reopen = undefined;
          if (this.watches.get(channel) !== watch) return;
          this.openWatch(channel, watch);
          this.subscribers(channel).forEach((state) => {
            this.sendEvent(state, channel, { type: 'gap' }, false);
          });
        }, REOPEN_MS);
      },
    );
  }

  private subscribers(channel: string): State[] {
    return [...this.states.values()].filter((each) => each.subs.has(channel));
  }

  /** One event of a channel's stream, to every session subscribed to it that may see it (R5, R29, R37). */
  private dispatch(channel: string, watch: Watch, event: WatchEvent): void {
    if (event.type === 'watching') return;
    if (event.type === 'message') {
      const relayed = this.fitted(event.message);
      if (relayed === undefined) {
        this.count('bad-message');
        return;
      }
      this.note(watch, relayed);
      this.toSessions(channel, relayed.user, { type: 'message', message: relayed.message }, relayed.id);
      if ('files' in event.message) void this.returned(channel, relayed, event.message.files);
      return;
    }
    const conversation = 'conversation' in event ? event.conversation : null;
    if (conversation !== null && !watch.users.has(conversation)) {
      this.lookUp(channel, watch, conversation, event);
      return;
    }
    const user = conversation === null ? null : (watch.users.get(conversation) ?? null);
    if (event.type === 'model_delta') {
      this.piece(channel, watch, user, event);
      return;
    }
    if (event.type === 'model_done')
      watch.redactor.done(event.call).forEach((each) => {
        this.toDeltas(channel, user, each);
      });
    const relayed = relayEvent(event, this.clean);
    if (relayed !== undefined) this.toSessions(channel, user, relayed.event);
  }

  /** R37: a conversation the relay has not seen a message of is looked for in the transcript; without one, dropped. */
  private lookUp(channel: string, watch: Watch, conversation: string, event: WatchEvent): void {
    const waiting = watch.pending.get(conversation);
    if (waiting !== undefined) {
      waiting.push(event);
      return;
    }
    watch.pending.set(conversation, [event]);
    void this.place(channel, watch, conversation);
  }

  private async place(channel: string, watch: Watch, conversation: string): Promise<void> {
    try {
      const records = await this.deps.history(channel);
      records.forEach((record) => {
        this.historyMessage(watch, record);
      });
    } catch (error) {
      this.deps.logger.error('cloud.channel_history_failed', { error });
    }
    const events = watch.pending.get(conversation) ?? [];
    watch.pending.delete(conversation);
    if (this.watches.get(channel) !== watch) return;
    if (!watch.users.has(conversation)) {
      events.forEach(() => {
        this.count('unplaced-conversation');
      });
      return;
    }
    events.forEach((each) => {
      this.dispatch(channel, watch, each);
    });
  }

  private piece(
    channel: string,
    watch: Watch,
    user: string | null,
    event: Extract<WatchEvent, { type: 'model_delta' }>,
  ): void {
    // R29: a consequential tool's arguments never leave, whatever the channel shows locally.
    if (event.part === 'tool_args' && this.deps.consequential(event.handle, event.name)) {
      this.count('consequential-tool-args');
      return;
    }
    const piece: Piece = {
      channel,
      agent: event.handle,
      conversation: event.conversation,
      call: event.call,
      part: event.part,
      seq: event.seq,
      text: event.text,
      ...(event.part === 'tool_args' ? { tool: event.name, index: event.index } : {}),
    };
    const out = watch.redactor.push(piece);
    if (out !== undefined) this.toDeltas(channel, user, out);
  }

  private toDeltas(channel: string, user: string | null, piece: Piece): void {
    this.subscribers(channel).forEach((state) => {
      const sub = state.subs.get(channel);
      if (sub === undefined || sub.holding !== null || state.quiet) return;
      if (user !== null && !maySee(state.session, user, this.deps.grants())) return;
      if (piece.part !== 'text' && !sub.details) return;
      state.delta.add(piece);
      this.pump(state);
    });
  }

  private toSessions(channel: string, user: string | null, event: Record<string, unknown>, id?: string): void {
    this.subscribers(channel).forEach((state) => {
      const sub = state.subs.get(channel);
      if (sub === undefined || state.quiet) return;
      if (user !== null && !maySee(state.session, user, this.deps.grants())) return;
      if (id !== undefined && sub.historyIds.has(id)) return;
      if (sub.holding !== null) {
        sub.holding.push({ event, ...(id === undefined ? {} : { id }) });
        return;
      }
      this.sendEvent(state, channel, event, false);
    });
  }

  /** CC4's R4: a relayed reply's returned files to the uploader; its failure is logged, never the relay's. */
  private async returned(channel: string, relayed: RelayedMessage, files: unknown): Promise<void> {
    try {
      await this.deps.files?.returned(channel, relayed, files);
    } catch (error) {
      this.deps.logger.error('cloud.artifact_returned_failed', { error });
    }
  }

  /** R33: sessions whose tab has sent nothing for 30 s stop being forwarded to, and what waited for them is dropped. */
  private checkQuiet(): void {
    const now = this.deps.clock.now();
    this.states.forEach((state) => {
      if (state.quiet || now - state.heardAt < QUIET_MS) return;
      state.quiet = true;
      for (let index = state.queue.length - 1; index >= 0; index -= 1)
        if (state.queue[index]?.kind === 'ch_event') this.unqueue(state, index);
      state.delta.take();
    });
  }
}
