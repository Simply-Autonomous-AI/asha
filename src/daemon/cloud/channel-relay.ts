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
// - `subscribe`, `say`, `answer` and `stop` act only on a channel of the list computed from `GET /v1/health` read after
//   the action arrived, never a cached one, so no frame makes the daemon create a channel (R30), a channel launched a
//   moment before is acted on and one stopped a moment before is refused; request bodies are built anew from checked
//   fields, and
//   the daemon user is never a frame's (R31).
// - Per session: at most 4 subscribed channels, each with its sequence numbers; a queue of at most 256 frames and 2 MB;
//   each kind at its registered rate; at most 1 MB of padded plaintext a minute; model output batched every 250 ms
//   (R5, R14, R32). Nothing is forwarded into a session whose tab has sent nothing for 30 s, and a `gap` follows its next
//   frame (R33). All of it is dropped in the step that closes the session (R5, R35).
// - One watch stream per channel serves every session subscribed to it, closed with the last subscription (R9).
// - Cloud Connect 5 (the web plan cloud-connect-sharing.md, R12, R37, R39, R46, R47, R50): a session posts as its own
//   daemon user (the stored id for the owner's, `c` and 31 hex of its `cal` for an operator's); a conversation under a
//   cloud id is relayed, kept in history and answerable only when the relay's record of the conversations it started
//   (started-record.ts) holds it with that id, written and synced before anything of it is sent; a conversation's user
//   is taken once.
// - The console's live fields (docs/plans/archive/console-live-fields.md R1 to R8, R11): each listed channel carries `lastAt`,
//   its newest relayed message's time; and a session of the server's own account, while the channels are agreed under
//   text 2 or later and on or watched and telemetry is on, is sent `apps` after `caps` and whenever the set changes,
//   and an `app_job` for each listed application's job's progress, from the same queue and budget.
// - An application's version 1 (docs/plans/applications.md R62, R63, R78): an owner's `app_req` is answered `app_res`
//   by app-requests.ts from the same queue and budget, stating what the session may do now; and the channel of each
//   `ready` application (`app-<slug>`) is a listed channel for an owner's `subscribe` and `unsubscribe` whether or not an
//   agent is on it, so its history is read while the team is down. `say`, `answer` and `stop` keep the list's rule, and
//   the list a tab is sent is unchanged.
// - A picture read to the website (docs/plans/applications.md, Version 1.1, R92 to R97): an owner's `file_req` of the
//   form `read` is answered by app-reads.ts with a file the relay itself relayed on the application's channel, in
//   `file_info` pieces, one a second at most, after every other frame that may leave now. A read's frames are not
//   counted against the minute's 1 MB and never wait for it (the owner, 2026-12-05: "That limit should not apply to
//   files."; applications Version 1.3, R108).
// - Direct uploads (the web repository's plan direct-uploads.md, R2 to R5, R25): an owner's `up_s3` is handed to
//   app-uploads-s3.ts with the session's user, its answers an `app_res` from the same queue, where the daemon gives the
//   relay the direct path's parts; a `say` may carry the daemon's id of an upload either path answered this session.
// - The Files tab's files with file storage off (applications Version 1.6, R121; the owner, 2026-12-05: "I don't see any
//   of the generated images ... I should see them"): before a list's first page every listed channel's and ready
//   application's history is read, at most once in 5 s, and its returned files recorded without an upload; an owner's
//   `file_req` `read` naming a record's `rid` is answered as an application's read, while the channels are on or watched.

import { ASK_WINDOW_MS, type AgentSummary, type ConversationEvent, type WatchEvent } from '../../shared/protocol.js';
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
  OTHER_ACCOUNT_USER,
  relayEvent,
  relayMessage,
  sharedUserOf,
  type Clean,
  type Piece,
  type RelayedMessage,
  type Viewer,
} from './channel-content.js';
import { whyFor, type FileRequest } from './artifacts-frames.js';
import type { AppEntry } from './app-frames.js';
import { AppReads, viewAllowed, type FileRead, type Noted, type ReadsControl, type ViewSwitches } from './app-reads.js';
import { AppRequests, appChannel, appResBody, type AppRequest, type AppsControl } from './app-requests.js';
import { AppUploads, type UploadsControl, type UpPart } from './app-uploads.js';
import { DirectUploads, type UpS3 } from './app-uploads-s3.js';
import type { ObjectGet, UploadsCloud } from './uploads-cloud.js';
import type { Spool } from './spool.js';
import { AppJobs, type AppJob, type JobView } from './app-jobs.js';
import type { ControlApi, PostEnd, SayBody } from './channel-control.js';
import {
  hostBodyOk,
  type ActionFrame,
  type ChannelAction,
  type HostChannelKind,
  type OffReason,
  type ReplyWhy,
} from './channel-frames.js';
import { effectiveMode, type ChannelSettings, type WebsiteAction, type WebsiteReportBody } from './channel-settings.js';
import { paddedSize } from './relay-crypto.js';
import { KindRates, kindOf, type FrameKind } from './relay-frames.js';
import type { Grant } from './relay-api.js';
import type { ChannelHook, ChannelSession } from './relay-sessions.js';
import type { RelayClock } from './relay-socket.js';
import { kept, type StartedEntry, type StartedStore } from './started-record.js';
import type { ThumbnailMaker } from './thumbnail.js';

/** R5: the most channels one session subscribes to. */
const MAX_SUBSCRIPTIONS = 4;
/** R10: the most history messages sent on a subscribe. */
const HISTORY_MESSAGES = 50;
/** R8, R30: the list is read again this often while a session wants it, and is current for this long. */
const LIST_EVERY_MS = 5_000;
/** Applications R78: how long the read of the ready applications' channels may take, as a `state`'s (R63). */
const APPS_READ_MS = 3_000;
/** R36: the stored mode is read this often, so a change reaches open sessions within 5 s. */
const MODE_POLL_MS = 2_000;
/** R33: a session whose tab has sent nothing this long is not forwarded to. */
export const QUIET_MS = 30_000;
/** The most jobs a session is owed a frame of (console-live-fields R4; the website keeps as many of a server's jobs). */
export const OWED_JOBS = 32;
/** A watch stream the daemon ended is opened again after this long, with a `gap`. */
const REOPEN_MS = 5_000;
/** R31: the most conversation streams one session holds. */
export const MAX_STREAMS = 8;
/** CC5's R46: an event of a cloud id's conversation waits this long for that person's `say` to be answered. */
export const HOLD_MS = 10_000;
/** R13: the longest text a `say` or `answer` may carry, in UTF-8 bytes. */
const TEXT_MAX_BYTES = 65_536;
/** R32: one session's queue. */
const QUEUE_FRAMES = 256;
const QUEUE_BYTES = 2 * 1_024 * 1_024;
/** R14: the padded plaintext one session may be sent in a minute. */
const MINUTE_BYTES = 1_024 * 1_024;
/** R14: model output leaves this often. */
const TICK_MS = 250;
/**
 * A `ch_event`'s `seq` is taken when its first part leaves (the web plan's A10, the lead's decision 3 of 2026-11-29), so
 * its parts and its size are worked out at the largest number a `seq` can be, and every number fits what was measured.
 */
const SEQ_SIZING = Number.MAX_SAFE_INTEGER;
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
  /**
   * Whether a tool an agent's model calls may be consequential: its `tool_args` pieces never leave (R29). Asked by
   * channel and handle together, since handles are numbered per channel (the security review of 2026-11-30, L2).
   */
  readonly consequential: (channel: string, handle: string, tool: string) => boolean;
  /** The open sessions and the last action from the website changed, for `--cloud status` (R36). */
  readonly reported?: (report: ChannelReport) => void;
  /** Cloud Connect 4's uploader, where the daemon runs one: each relayed reply's files, and each `file_req`. */
  readonly files?: FilesHook;
  /** CC5's R46: the record of the conversations an operator's own `say` started, kept with the binding. */
  readonly started: StartedStore;
  /**
   * Each channel's newest relayed message's time, ISO 8601 UTC, or null when it has had none since the daemon started
   * (console-live-fields R7, R8): the channel's own record, which no delta, heartbeat or list request sets.
   */
  readonly lastAt: (channel: string) => string | null;
  /** Whether telemetry is on at the machine: `apps` and `app_job` are sent only while it is (console-live-fields R11). */
  readonly telemetry: () => boolean;
  /** The console's applications and their jobs (console-live-fields R1, R4). */
  readonly apps: AppsHook;
  /** An application's requests and channel (docs/plans/applications.md R62, R63, R78), where the daemon serves them. */
  readonly applications?: ApplicationsHook;
}

/** What the relay reads for an application's `app_req` and channel (applications R62, R63, R78). */
export interface ApplicationsHook {
  /**
   * The daemon's applications and, for an upload, its space and upload routes (R63, R81), and for a picture read to the
   * website its file route (Version 1.1, R93), over loopback.
   */
  readonly control: AppsControl & UploadsControl & ReadsControl;
  /** The machine's launch switch for the current binding (`asha --cloud apps`), read at every request (R63). */
  readonly launchOn: () => Promise<boolean>;
  /** Whether file storage is on now (the web plan cloud-connect-artifacts R3's five conditions). */
  readonly filesOn: () => Promise<boolean>;
  /** The daemon's thumbnail maker, for a host record's thumbnail read (Version 1.7, R124); absent, such a read is `off`. */
  readonly thumbnail?: ThumbnailMaker;
  /** Where an upload's parts and a read's file are held on the host's disk while they cross the session (spool.ts). */
  readonly spool: Spool;
  /** The direct path's host routes, its GET and the pinned bucket (the web plan direct-uploads.md); absent, it is off. */
  readonly direct?: DirectHook;
}

/** What the direct uploads take from the daemon (direct-uploads R5, R11, R12). */
interface DirectHook {
  readonly cloud: UploadsCloud;
  readonly get: ObjectGet;
  /** The bucket host the mint named while it also granted `uploads`, else undefined (R1, R11). */
  readonly bucket: () => string | undefined;
}

/** What the relay reads of the daemon's applications (console-live-fields R1, R2, R4). */
interface AppsHook {
  /** The installed applications now, checked (app-frames.ts's InstalledApps). */
  list(): readonly AppEntry[];
  /** Every change of a job's record, until the result is called. */
  jobs(listener: (job: JobView) => void): () => void;
}

/** What Cloud Connect 4's uploader takes from the relay (the web plan cloud-connect-artifacts R4, R7, R29). */
export interface FilesHook {
  /** A reply relayed live, with the files its agent returned (never a history line). */
  returned(channel: string, reply: RelayedMessage, files: unknown): Promise<void>;
  /** A channel's history: its returned files not yet recorded, recorded without an upload (applications R121). */
  recall(channel: string, records: readonly unknown[]): Promise<void>;
  /** The record of `rid` the viewer may see, for a read of it over the session (R121). */
  find(
    viewer: Viewer,
    rid: string,
  ): Promise<
    | {
        readonly fileId: string;
        readonly size: number;
        readonly sha256: string;
        readonly user: string | null;
        /** The record's declared type, which a thumbnail read's maker checks (R124). */
        readonly type: string;
      }
    | undefined
  >;
  /** A session's `file_req`; `listRoom` is whether 256 KB of the minute's budget is unused (R29). */
  request(
    viewer: Viewer & { readonly sid: string },
    request: FileRequest,
    listRoom: boolean,
    answer: (body: Readonly<Record<string, unknown>>) => void,
    /** The reads' notes of these deleted file ids, and their kept thumbnails of these sha256s, forgotten (files-delete-rename R11). */
    forget: (ids: readonly string[], sha256s: readonly string[]) => void,
  ): Promise<void>;
}

/** CC4's R29: a list page is sent only while this much of the minute's budget is unused. */
const LIST_ROOM_BYTES = 262_144;
/** CC4's What a session carries: more `file_info` frames than this waiting are not kept. */
const FILE_QUEUE = 8;

/** What `--cloud status` shows of the website (R36): the relay reports it, the daemon stores it. */
export type ChannelReport = WebsiteReportBody;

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
  /** For a `ch_event`, every field but `seq`, which `event` holds. */
  readonly body: Readonly<Record<string, unknown>>;
  readonly bytes: number;
  readonly channel?: string;
  /** A `ch_event`'s subscription and the number its parts share, taken from the subscription when the first leaves. */
  readonly event?: EventNumber;
  /** A picture read's own frame, its head or refusal: outside the minute's 1 MB (applications Version 1.3, R108). */
  readonly uncounted?: true;
}

/** Where a dropped frame or event was headed, as `cloud.channel_dropped` logs it. */
interface DropWhere {
  readonly cal?: string;
  readonly channel?: string;
}

interface EventNumber {
  readonly sub: Sub;
  readonly history: boolean;
  seq: number | undefined;
}

/**
 * The order frames wait in (A10, the lead's decision 3): each kind in its own order, a history `ch_event` after every
 * other frame, so a reply, a list and a live event never wait behind a subscription's replay.
 */
function lineOf(entry: Queued): string {
  return entry.event?.history === true ? 'history' : entry.kind;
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
  /** Frames sent while `quiet` (R33), logged when the session closes: the host's own count, which A11 reads on Beta. */
  sentWhileQuiet: number;
  queuedBytes: number;
  pumping: (() => void) | undefined;
  /** When the last `ch_delta` left, so that model output leaves once a tick at most (R14). */
  deltaAt: number | undefined;
  /** The last `apps` list sent, as JSON, and its ids: undefined until one is (console-live-fields R1, R6). */
  lastApps: string | undefined;
  appIds: ReadonlySet<string>;
  /**
   * Each job's newest `app_job` this session was not sent while it could not be (quiet, telemetry or the channels off),
   * sent once it can be, so a tab that comes back learns how a job ended (the plan review's M3); the oldest dropped
   * past {@link OWED_JOBS}.
   */
  readonly owed: Map<string, AppJob>;
  /**
   * The session's `ch_action`s, each begun once the one before it has ended, so they are applied in the order the tab
   * sent them though each now waits on a read of the list (R30; the short review of 2026-12-08, M1).
   */
  actions: Promise<void>;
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
  /**
   * Each module tool call open on the stream, by call: its start and newest progress, dropped at its end (the web plan
   * live-reconnect.md R7). A tab that subscribes to a watch already open is sent them after its history, so a page that
   * comes back while a call runs shows it running, at its step, and not waiting. A watch opened anew has them from the
   * daemon, which sends a new watcher its open calls right after `watching`.
   */
  readonly tools: Map<string, OpenTool>;
}

/** A module tool call open on a channel's stream: its start, and its newest progress once one came. */
interface OpenTool {
  readonly start: Extract<WatchEvent, { type: 'tool_start' }>;
  readonly progress: Extract<WatchEvent, { type: 'tool_progress' }> | undefined;
}

/** Keeps a watch's open tool calls as its stream tells them (live-reconnect R7). */
function trackTool(tools: Map<string, OpenTool>, event: WatchEvent): void {
  if (event.type === 'tool_start') tools.set(event.call, { start: event, progress: undefined });
  else if (event.type === 'tool_progress') {
    const open = tools.get(event.call);
    if (open !== undefined) tools.set(event.call, { start: open.start, progress: event });
  } else if (event.type === 'tool_done') tools.delete(event.call);
}

interface ListedChannel {
  readonly name: string;
  readonly agents: readonly { readonly handle: string; readonly recipe: string; readonly working: boolean }[];
  /** Console-live-fields R7: the channel's newest relayed message's time, or null. */
  readonly lastAt: string | null;
  /** The agent a message that names none is for, one of `agents`, or null for none (team-default-recipient R9). */
  readonly entry: string | null;
}

/** A read of the list (R8, R30): its number among the reads begun, when it landed, and its channels. */
interface Listed {
  readonly read: number;
  readonly at: number;
  readonly channels: readonly ListedChannel[];
}

/**
 * A channel's default agent as the list names it (team-default-recipient R9): the telemetry's, when the health answer read
 * just before it lists that agent on the channel too; null otherwise, so the list never names an agent it does not hold.
 */
function listedEntry(entry: string | null, channel: string, agents: readonly AgentSummary[]): string | null {
  return entry !== null && agents.some((each) => each.channel === channel && each.handle === entry) ? entry : null;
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
  /** The newest list read, `read` its read's number: a read that lands after a later one's is not kept. */
  private list: Listed | undefined;
  private listing: Promise<unknown> | undefined;
  /** How many reads of the list have begun: each read's number. */
  private readsBegun = 0;
  /** The number of the newest read kept as `list`, never reset, so a read that lands after a newer one is not kept. */
  private keptRead = 0;
  /**
   * The newest read of the list that actions wait on, and whether it has begun. An action joins one not yet begun, so
   * every action is decided on a read begun after it arrived, at most one such read is in flight, and actions waiting
   * on one read resume in the order they arrived (R30).
   */
  private actionRead: { readonly read: Promise<Listed>; readonly flag: { begun: boolean } } | undefined;
  private last: ChannelReport['last'] = null;
  private stopped = false;
  private readonly timers = new Map<string, () => void>();
  private readonly clean: Clean;
  /** CC5's R46: the record as loaded and written, for the binding `startedFor`; `started` is its lookup. */
  private entries: StartedEntry[] = [];
  private readonly started = new Map<string, string>();
  private startedFor: string | undefined;
  /** CC5's R46: each cloud daemon user's `say`s still waiting for the daemon's answer. */
  private readonly awaiting = new Map<string, number>();
  /** CC5's R46: events of a cloud id's conversation not yet in the record, held while its user's `say` awaits. */
  private held: {
    readonly channel: string;
    readonly watch: Watch;
    readonly event: WatchEvent;
    readonly until: number;
  }[] = [];

  private readonly appJobs: AppJobs;
  private unwatchJobs: (() => void) | undefined;
  private readonly appRequests: AppRequests | undefined;
  /** An application's uploads from the website (applications R81), where the daemon serves applications. */
  private readonly appUploads: AppUploads | undefined;
  /** An application's direct uploads (the web plan direct-uploads.md), where the daemon gives their parts. */
  private readonly directUploads: DirectUploads | undefined;
  /** An application's pictures read to the website (applications Version 1.1, R92), where the daemon serves applications. */
  private readonly appReads: AppReads | undefined;
  /** When the channels' histories were last read for their returned files (R121). */
  private recalledAt: number | undefined;

  constructor(private readonly deps: ChannelRelayDeps) {
    this.clean = cleaner(deps.secrets);
    this.appJobs = new AppJobs({
      clock: deps.clock,
      logger: deps.logger,
      listed: (module) => deps.apps.list().some((each) => each.id === module),
      send: (frame) => {
        this.toAppSessions(frame);
      },
    });
    const applications = deps.applications;
    this.appRequests =
      applications === undefined
        ? undefined
        : new AppRequests({
            logger: deps.logger,
            now: () => deps.clock.elapsed(),
            control: applications.control,
            launchOn: applications.launchOn,
            granted: async () => this.granted(await this.viewSwitches(applications)),
          });
    this.appUploads =
      applications === undefined
        ? undefined
        : new AppUploads({
            logger: deps.logger,
            schedule: deps.clock.schedule,
            control: applications.control,
            spool: applications.spool,
          });
    const direct = applications?.direct;
    const upParts = this.appUploads;
    this.directUploads =
      applications === undefined || direct === undefined
        ? undefined
        : new DirectUploads({
            logger: deps.logger,
            schedule: deps.clock.schedule,
            control: applications.control,
            spool: applications.spool,
            cloud: direct.cloud,
            get: direct.get,
            bucket: direct.bucket,
            upPartOpen: (sid) => upParts?.isOpen(sid) === true,
          });
    this.appReads =
      applications === undefined
        ? undefined
        : new AppReads({
            logger: deps.logger,
            schedule: deps.clock.schedule,
            control: applications.control,
            spool: applications.spool,
            appChannel: (channel) => this.appChannel(channel),
          });
  }

  /** Reads the mode now and every 2 s after. */
  async start(): Promise<void> {
    // R36: the report a daemon that ended without closing its sessions left behind is cleared.
    this.report();
    await this.readMode();
    this.unwatchJobs = this.deps.apps.jobs((job) => {
      this.appJobs.seen(job);
    });
    this.every('mode', MODE_POLL_MS, async () => {
      await this.readMode();
      // Console-live-fields R1: the set read again with the mode, and sent where it changed.
      this.states.forEach((state) => {
        this.sendApps(state);
      });
    });
    this.every('quiet', TICK_MS * 4, () => {
      this.checkQuiet();
      return Promise.resolve();
    });
  }

  stop(): void {
    this.stopped = true;
    this.unwatchJobs?.();
    this.unwatchJobs = undefined;
    this.appJobs.stop();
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

  /**
   * A frame, an event or a line dropped: counted, and logged with its reason (PRINCIPLES §11; A10, decision 1). Its
   * fields are named one by one, so the log-privacy guard reads each: the session's `cal` and the channel's name.
   */
  private count(why: string, where: DropWhere = {}): void {
    this.counts.set(why, (this.counts.get(why) ?? 0) + 1);
    this.deps.logger.warn('cloud.channel_dropped', { reason: why, cal: where.cal, channel: where.channel });
  }

  /** The mode in force: the stage's permission first, then the stored agreement and mode (R2, R25). */
  private modeOf(settings: ChannelSettings | undefined): Mode {
    if (settings === undefined) return { mode: 'off', reason: 'off' };
    if (!this.deps.stageAllows()) return { mode: 'off', reason: 'stage' };
    return effectiveMode(settings);
  }

  private async readMode(): Promise<void> {
    this.settings = await this.deps.readSettings();
    if (this.settings !== undefined && this.settings.hostId !== this.startedFor)
      await this.loadStarted(this.settings.hostId);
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

  // ------------------------------------------------------------------ CC5's record of the conversations it started (R46)

  /** The binding's record, read when the binding is first seen; until it reads, no cloud id's conversation is sent. */
  private async loadStarted(hostId: string): Promise<void> {
    this.entries = [];
    this.started.clear();
    this.startedFor = undefined;
    const entries = kept(await this.deps.started.load(hostId), this.deps.clock.now());
    this.entries = entries;
    entries.forEach((each) => this.started.set(each.conversation, each.user));
    this.startedFor = hostId;
  }

  /** Writes the conversation with its user, synced, and only then lets it be sent (R46). */
  private async recordStarted(conversation: string, user: string): Promise<boolean> {
    const hostId = this.startedFor;
    if (hostId === undefined) {
      this.deps.logger.error('cloud.channel_started_unrecorded', {
        reason: 'record_not_read',
        error: new Error('the record of started conversations is not read for this binding'),
      });
      return false;
    }
    const entries = [
      ...kept(this.entries, this.deps.clock.now()),
      { conversation, user, at: new Date(this.deps.clock.now()).toISOString() },
    ];
    try {
      await this.deps.started.save(hostId, entries);
    } catch (error) {
      this.deps.logger.error('cloud.channel_started_unrecorded', { reason: 'write_failed', error });
      return false;
    }
    if (this.startedFor !== hostId) return false;
    this.entries = entries;
    this.started.set(conversation, user);
    return true;
  }

  /** R37 and R46: whether a session may be sent, or act in, a conversation of `user`. */
  private mayReach(viewer: Viewer, user: string, conversation: string | null): boolean {
    if (!maySee(viewer, user, this.deps.grants())) return false;
    return !OTHER_ACCOUNT_USER.test(user) || (conversation !== null && this.started.get(conversation) === user);
  }

  /** R46: a cloud id's conversation not in the record, whose events no session is sent. */
  private unstarted(user: string | null, conversation: string | null): boolean {
    return (
      user !== null &&
      OTHER_ACCOUNT_USER.test(user) &&
      (conversation === null || this.started.get(conversation) !== user)
    );
  }

  /** R46: held events whose conversation is now recorded, or whose wait is over, decided again in their order. */
  private releaseHeld(): void {
    const now = this.deps.clock.now();
    const held = this.held;
    this.held = [];
    held.forEach((each) => {
      if (this.watches.get(each.channel) !== each.watch) return;
      if (now >= each.until) {
        this.count('unstarted-conversation', { channel: each.channel });
        return;
      }
      this.dispatch(each.channel, each.watch, each.event, each.until);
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
      actions: Promise.resolve(),
      heardAt: this.deps.clock.now(),
      quiet: false,
      sentWhileQuiet: 0,
      queuedBytes: 0,
      pumping: undefined,
      deltaAt: undefined,
      lastApps: undefined,
      appIds: new Set(),
      owed: new Map(),
    });
    this.report();
    const opened = this.states.get(session.sid);
    if (opened !== undefined) this.sendApps(opened);
  }

  heard(sid: string): void {
    const state = this.states.get(sid);
    if (state === undefined) return;
    state.heardAt = this.deps.clock.now();
    if (!state.quiet) return;
    state.quiet = false;
    // R33: the tab reads history again, and the list it was not sent while quiet.
    [...state.subs.keys()].forEach((channel) => {
      this.sendEvent(state, channel, { type: 'gap' }, false);
    });
    if (state.wantsList) void this.sendList(state);
    this.sendApps(state);
  }

  closed(sid: string): void {
    const state = this.states.get(sid);
    if (state === undefined) return;
    this.states.delete(sid);
    this.deps.logger.info('cloud.channel_session_ended', {
      cal: state.session.cal,
      quiet: state.quiet,
      sentWhileQuiet: state.sentWhileQuiet,
    });
    this.dropAll(state);
    state.pumping?.();
    this.appUploads?.closed(sid);
    this.directUploads?.closed(sid);
    this.appReads?.closed(sid);
    this.report();
  }

  frame(
    sid: string,
    frame:
      | { readonly kind: 'ch_ack' }
      | ({ readonly kind: 'ch_action' } & ActionFrame)
      | ({ readonly kind: 'file_req' } & (FileRequest | FileRead))
      | ({ readonly kind: 'app_req' } & AppRequest)
      | { readonly kind: 'up_part'; readonly part: UpPart }
      | { readonly kind: 'up_s3'; readonly up: UpS3 },
  ): void {
    const state = this.states.get(sid);
    if (state === undefined) {
      this.count('no-session');
      return;
    }
    if (frame.kind === 'ch_ack') return;
    if (frame.kind === 'app_req') {
      this.appRequest(state, frame);
      return;
    }
    if (frame.kind === 'up_part') {
      this.upPart(state, frame.part);
      return;
    }
    if (frame.kind === 'up_s3') {
      this.upS3(state, frame.up);
      return;
    }
    if (frame.kind === 'file_req') {
      if (frame.form === 'read') void this.fileRead(state, frame);
      else void this.fileRequest(state, frame);
      return;
    }
    // actSafely answers and logs its own failure, so the chain never rejects.
    state.actions = state.actions.then(() => this.actSafely(state, frame.id, frame.action));
  }

  // ------------------------------------------------------------------ an application's requests (applications R62, R63)

  /**
   * An `app_req` (R62): answered `app_res` from the session's queue. Only an owner's arrives (the registry names no other
   * role, and the sessions count an operator's `role-may-not-send`); one that arrives where the daemon serves no
   * application is dropped and counted.
   */
  private appRequest(state: State, frame: AppRequest): void {
    const requests = this.appRequests;
    if (requests === undefined || state.session.role !== 'owner') {
      this.count(requests === undefined ? 'no-applications' : 'app-not-owner', { cal: state.session.cal });
      return;
    }
    const { rid, op, app } = frame;
    void requests.handle({ cal: state.session.cal, role: state.session.role }, { rid, op, app }, (answer) => {
      this.enqueue(state, 'app_res', appResBody(answer));
    });
  }

  /**
   * An `up_part` (applications R80, R81): handed to the uploads with the session's user, its answer an `app_res` from
   * the session's queue. One that arrives where the daemon serves no application is dropped and counted.
   */
  private upPart(state: State, part: UpPart): void {
    const uploads = this.appUploads;
    if (uploads === undefined) {
      this.count('no-applications', { cal: state.session.cal });
      return;
    }
    const { sid, cal, role } = state.session;
    uploads.part({ sid, cal, role, user: this.userOf(state), relayOn: this.current.mode === 'on' }, part, (answer) => {
      this.enqueue(state, 'app_res', appResBody(answer));
    });
  }

  /**
   * An `up_s3` (the web plan direct-uploads.md R3 to R5): handed to the direct uploads with the session's user, its
   * answers `app_res` frames from the session's queue. One that arrives where the daemon gives no direct path is dropped
   * and counted.
   */
  private upS3(state: State, up: UpS3): void {
    const uploads = this.directUploads;
    if (uploads === undefined) {
      this.count('no-direct-uploads', { cal: state.session.cal });
      return;
    }
    const { sid, cal, role } = state.session;
    uploads.frame({ sid, cal, role, user: this.userOf(state), relayOn: this.current.mode === 'on' }, up, (answer) => {
      this.enqueue(state, 'app_res', appResBody(answer));
    });
  }

  /**
   * A `file_req` of the form `read` (applications Version 1.1, R92 to R95): a picture the application's team returned,
   * answered by the reads with a head and then its pieces, or a refusal. Allowed only while `files.view` is stated
   * (Version 1.3, R105: `viewAllowed`, never file storage alone), read at this request; one that arrives where the
   * daemon serves no application is answered `off`.
   */
  private async fileRead(state: State, read: FileRead): Promise<void> {
    const reads = this.appReads;
    const applications = this.deps.applications;
    const answer = (body: Readonly<Record<string, unknown>>): void => {
      this.enqueueFile(state, body, true);
    };
    if (reads === undefined || applications === undefined) {
      this.count('no-applications', { cal: state.session.cal });
      if (!('cancel' in read)) answer({ id: read.id, why: 'off' });
      return;
    }
    try {
      const { sid, cal, role } = state.session;
      // R121: the Files tab's read of a host record needs only the channels on or watched, never the applications
      // switch or file storage; an application's read is `files.view`'s (R105).
      const allowed = 'rid' in read ? this.current.mode !== 'off' : viewAllowed(await this.viewSwitches(applications));
      const sees = (user: string): boolean => maySee(state.session, user, this.deps.grants());
      const files = this.deps.files;
      const record = async (
        rid: string,
      ): Promise<(Noted & { readonly sha256: string; readonly type: string }) | undefined> => {
        const found = await files?.find(state.session, rid);
        return found === undefined
          ? undefined
          : { id: found.fileId, size: found.size, sha256: found.sha256, user: found.user, type: found.type };
      };
      // R124: the daemon's thumbnail maker, where it makes thumbnails, for a host record's thumbnail read.
      const { thumbnail } = applications;
      const reader = { sid, cal, role, allowed, sees, record, ...(thumbnail === undefined ? {} : { thumbnail }) };
      await reads.request(reader, read, answer, () => {
        this.pump(state);
      });
    } catch (error) {
      this.deps.logger.error('cloud.file_request_failed', { form: read.form, error });
      if (!('cancel' in read)) answer({ id: read.id, why: 'failed' });
    }
  }

  /**
   * What a session may do now on the channels and files (R62's last sentence): `channels.watch` while the mode is `watch`
   * or `on`; `channels.say` and, for an owner, `files.attach` (R82) while it is `on` and a user is stored for the
   * website's messages; `files.view` while `viewAllowed` (Version 1.3, R105). Sorted by code unit.
   */
  private granted(switches: ViewSwitches): ('channels.say' | 'channels.watch' | 'files.attach' | 'files.view')[] {
    const mode = this.current.mode;
    const user = this.settings?.user ?? '';
    return [
      ...(mode === 'on' && user !== '' ? (['channels.say'] as const) : []),
      ...(mode === 'off' ? [] : (['channels.watch'] as const)),
      ...(mode === 'on' && user !== '' ? (['files.attach'] as const) : []),
      ...(viewAllowed(switches) ? (['files.view'] as const) : []),
    ];
  }

  /** The switches `files.view` and a picture's read are decided by, each read now (Version 1.3, R105). */
  private async viewSwitches(applications: ApplicationsHook): Promise<ViewSwitches> {
    const [filesOn, appsOn] = await Promise.all([applications.filesOn(), applications.launchOn()]);
    return { filesOn, appsOn, mode: this.current.mode };
  }

  /**
   * R78: whether `channel` is the channel of a `ready` application, read from `GET /v1/apps` (bounded at 3 s) for each
   * ask, never a cached answer, as the list is (R30): an application made ready a moment before is subscribed to. Asked
   * by an owner's `subscribe` to a channel with no agent on it, and by every picture read (`AppReads`, R92).
   */
  private async appChannel(channel: string): Promise<boolean> {
    const applications = this.deps.applications;
    if (applications === undefined) return false;
    const answer = await applications.control.apps(APPS_READ_MS);
    return answer.apps.some((each) => each.state === 'ready' && appChannel(each.slug) === channel);
  }

  // ------------------------------------------------------------------ Cloud Connect 4's files (its R7, R29, R39)

  /**
   * A `file_req`: answered `off` with no uploader or the relay off, and a delete or a rename from a session that is not
   * the owner's (files-delete-rename R10); else by the uploader for this session's files.
   */
  private async fileRequest(state: State, request: FileRequest): Promise<void> {
    const answer = (body: Readonly<Record<string, unknown>>): void => {
      this.enqueueFile(state, { id: request.id, ...body });
    };
    const files = this.deps.files;
    // files-delete-rename R10: a delete or a rename is the owner's alone, decided by the session's role before any
    // record is looked at.
    const managing = request.form === 'delete' || request.form === 'rename';
    if (files === undefined || this.current.mode === 'off' || (managing && state.session.role !== 'owner')) {
      answer({ why: 'off' });
      return;
    }
    try {
      if (request.form === 'list' && request.page === 0) await this.recallHistory(files);
      await files.request(state.session, request, this.unused(state) >= LIST_ROOM_BYTES, answer, (ids, sha256s) => {
        this.appReads?.forget(ids, sha256s);
      });
    } catch (error) {
      this.deps.logger.error('cloud.file_request_failed', { form: request.form, error });
      answer({ why: 'failed' });
    }
  }

  /**
   * Applications Version 1.6, R121: before a list's first page, every listed channel's and ready application's history
   * is read, at most once in `LIST_EVERY_MS`, and its returned files not yet recorded are recorded, so the files returned
   * while storage was off, or before this daemon recorded them, are listed. A channel whose history cannot be read is
   * logged and left out.
   */
  private async recallHistory(files: FilesHook): Promise<void> {
    const now = this.deps.clock.now();
    if (this.recalledAt !== undefined && now - this.recalledAt < LIST_EVERY_MS) return;
    this.recalledAt = now;
    await this.refreshList();
    const served = this.deps.applications;
    const apps =
      served === undefined
        ? []
        : (await served.control.apps(APPS_READ_MS)).apps
            .filter((each) => each.state === 'ready')
            .map((each) => appChannel(each.slug));
    const channels = [...new Set([...(this.list?.channels ?? []).map((each) => each.name), ...apps])].sort(byCodeUnit);
    for (const channel of channels) {
      try {
        await files.recall(channel, await this.deps.history(channel));
      } catch (error) {
        this.deps.logger.error('cloud.channel_history_failed', { channel, error });
      }
    }
  }

  /** A `file_info` announcement to every session that may see `user`'s conversations (CC4's R7). */
  announce(user: string, body: Readonly<Record<string, unknown>>): void {
    const grants = this.deps.grants();
    this.states.forEach((state) => {
      if (maySee(state.session, user, grants)) this.enqueueFile(state, body);
    });
  }

  /**
   * One `file_info` waiting, a refusal named as R39 lets this session's role learn it; `uncounted` for a picture read's
   * head or refusal, which the minute's 1 MB does not hold back (applications Version 1.3, R108).
   */
  private enqueueFile(state: State, given: Readonly<Record<string, unknown>>, uncounted = false): void {
    if (!this.live(state)) return;
    const why = given['why'];
    const body = typeof why === 'string' ? { ...given, why: whyFor(state.session.role, why) } : given;
    if (state.files.length >= FILE_QUEUE) {
      this.count('file-queue-full', { cal: state.session.cal });
      return;
    }
    if (!hostBodyOk('file_info', { k: 'file_info', ...body })) throw new Error('a file_info frame is not of its form');
    state.files.push({
      kind: 'file_info',
      body,
      bytes: bytesOf('file_info', body),
      ...(uncounted ? { uncounted: true as const } : {}),
    });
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
    // Console-live-fields R11: nothing of the applications waits once the mode drops; a later `on` sends the list again.
    // A job's frame that waited is owed instead, so a later `on` still says how the job stands (the plan review's M3).
    for (let index = state.queue.length - 1; index >= 0; index -= 1) {
      const entry = state.queue[index];
      if (entry?.kind === 'app_job') this.owe(state, entry.body as unknown as AppJob, true);
      if (entry?.kind === 'apps' || entry?.kind === 'app_job') this.unqueue(state, index);
    }
    state.lastApps = undefined;
    state.appIds = new Set();
  }

  // ------------------------------------------------------------------ the console's applications (console-live-fields)

  /**
   * R3, R11: a session of the server's own account, while the channels are on or watched — which needs the agreement
   * of text 2 or later (`effectiveMode`), whose `see` row names applications and their jobs — and telemetry is on.
   */
  private appsAllowed(state: State): boolean {
    return state.session.role === 'owner' && this.current.mode !== 'off' && this.deps.telemetry() && !state.quiet;
  }

  /**
   * R1, R6: the list where it changed since the last one sent; nothing at all until it holds an application. A
   * session's first list is followed by each running job's newest frame, and every list, and every turn that finds the
   * session allowed again, by the frames it is owed (the plan review's M3).
   */
  private sendApps(state: State): void {
    if (!this.appsAllowed(state)) return;
    const apps = this.deps.apps.list();
    const text = JSON.stringify(apps);
    if (text !== state.lastApps && (state.lastApps !== undefined || apps.length > 0)) {
      const first = state.lastApps === undefined;
      state.lastApps = text;
      state.appIds = new Set(apps.map((each) => each.id));
      this.enqueue(state, 'apps', { apps });
      if (first)
        this.appJobs.current().forEach((frame) => {
          this.owe(state, frame, false);
        });
    }
    this.payOwed(state);
  }

  /** R4: a job's progress to every session allowed it whose last list named the job's application; owed to the rest. */
  private toAppSessions(frame: AppJob): void {
    this.states.forEach((state) => {
      if (this.appsAllowed(state) && state.appIds.has(frame.app)) this.enqueue(state, 'app_job', { ...frame });
      else this.owe(state, frame, false);
    });
  }

  /** A job's frame kept for an owner's session that cannot be sent it now; `older` keeps a newer one already owed. */
  private owe(state: State, frame: AppJob, older: boolean): void {
    if (state.session.role !== 'owner' || (older && state.owed.has(frame.job))) return;
    state.owed.delete(frame.job);
    state.owed.set(frame.job, frame);
    const oldest = state.owed.keys().next();
    if (state.owed.size > OWED_JOBS && oldest.done !== true) state.owed.delete(oldest.value);
  }

  /** What a session is owed, sent where it may be: each job of an application its last list named; the rest dropped. */
  private payOwed(state: State): void {
    if (state.owed.size === 0 || !this.appsAllowed(state)) return;
    const owed = [...state.owed.values()];
    state.owed.clear();
    owed.forEach((frame) => {
      if (state.appIds.has(frame.app)) this.enqueue(state, 'app_job', { ...frame });
    });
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
    event?: EventNumber,
  ): void {
    if (!this.live(state)) return;
    const bytes = event === undefined ? bytesOf(kind, body) : bytesOf(kind, { ...body, seq: SEQ_SIZING });
    if (kind === 'ch_list' || kind === 'apps') {
      // Only the newest list waits.
      const index = state.queue.findIndex((each) => each.kind === kind);
      if (index >= 0) this.unqueue(state, index);
    }
    if (kind === 'app_job') {
      // Only a job's newest progress waits (console-live-fields R4).
      const index = state.queue.findIndex((each) => each.kind === kind && each.body['job'] === body['job']);
      if (index >= 0) this.unqueue(state, index);
    }
    const full = state.queue.length >= QUEUE_FRAMES || state.queuedBytes + bytes > QUEUE_BYTES;
    if (full && kind === 'ch_event' && channel !== undefined) {
      this.overflow(state, channel);
      return;
    }
    state.queue.push({
      kind,
      body,
      bytes,
      ...(channel === undefined ? {} : { channel }),
      ...(event === undefined ? {} : { event }),
    });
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
        this.count('queue-full', { cal: state.session.cal, channel });
      }
    }
    const sub = state.subs.get(channel);
    if (sub === undefined) return;
    const body = { channel, history: false, part: 1, parts: 1, body: JSON.stringify({ type: 'gap' }) };
    const bytes = bytesOf('ch_event', { ...body, seq: SEQ_SIZING });
    state.queue.push({ kind: 'ch_event', body, bytes, channel, event: { sub, history: false, seq: undefined } });
    state.queuedBytes += bytes;
    this.pump(state);
  }

  /** The padded plaintext sent in the last minute, with `bytes` more, fits 1 MB (R14). */
  private budgetFits(state: State, bytes: number): boolean {
    const now = this.deps.clock.now();
    while ((state.sent[0]?.at ?? now) <= now - MINUTE_MS) state.sent.shift();
    return state.sent.reduce((sum, each) => sum + each.bytes, 0) + paddedSize(bytes) <= MINUTE_BYTES;
  }

  /** A frame sent; counted against the minute's 1 MB unless it is a picture read's (applications Version 1.3, R108). */
  private sendNow(
    state: State,
    kind: HostChannelKind,
    body: Readonly<Record<string, unknown>>,
    bytes: number,
    counted = true,
  ): void {
    if (counted) state.sent.push({ at: this.deps.clock.now(), bytes: paddedSize(bytes) });
    if (state.quiet) state.sentWhileQuiet += 1;
    state.session.send({ kind, body });
  }

  /** A queued frame sent; a `ch_event` takes its number now, the next of its subscription's, its parts the same one. */
  private sendQueued(state: State, entry: Queued): void {
    const event = entry.event;
    if (event === undefined) {
      this.sendNow(state, entry.kind, entry.body, entry.bytes);
      return;
    }
    if (event.seq === undefined) {
      event.seq = event.sub.seq;
      event.sub.seq += 1;
    }
    const { channel, ...rest } = entry.body;
    this.sendNow(state, entry.kind, { channel, seq: event.seq, ...rest }, entry.bytes);
  }

  /**
   * Sends what each kind's rate and the minute's budget allow now, and comes back in 250 ms while anything waits. Each
   * line (`lineOf`) keeps its own order and stops at its first frame refused; a history `ch_event` goes only after
   * every other waiting frame (A10, decision 3), so a reply or a list never waits for another kind's bucket.
   */
  private pump(state: State): void {
    if (state.pumping !== undefined || !this.live(state)) return;
    const now = this.deps.clock.now();
    if (!this.pumpQueue(state, now)) return;
    this.pumpFiles(state, now);
    // R14: model output is batched, one frame a tick at most, whatever burst its kind's bucket would allow.
    const ticked = state.deltaAt === undefined || now - state.deltaAt >= TICK_MS;
    if (!state.delta.empty && !state.quiet && ticked) {
      const taken = state.delta.take();
      const bytes = bytesOf('ch_delta', taken);
      if (this.budgetFits(state, bytes) && state.rates.admit(registered('ch_delta'), now)) {
        state.deltaAt = now;
        this.sendNow(state, 'ch_delta', taken, bytes);
      } else
        taken.pieces.forEach((piece) => {
          state.delta.add(piece as unknown as Piece);
        });
    }
    const reading = this.appReads?.open(state.session.sid) === true;
    if (state.queue.length === 0 && state.files.length === 0 && state.delta.empty && !reading) return;
    state.pumping = this.deps.clock.schedule(() => {
      state.pumping = undefined;
      this.pump(state);
    }, TICK_MS);
  }

  /** The queue's part of `pump`, line by line; false when the session closed while it sent. */
  private pumpQueue(state: State, now: number): boolean {
    const blocked = new Set<string>();
    const order = [
      ...state.queue.filter((each) => lineOf(each) !== 'history'),
      ...state.queue.filter((each) => lineOf(each) === 'history'),
    ];
    for (const entry of order) {
      if (!this.live(state)) return false;
      const line = lineOf(entry);
      if (blocked.has(line)) continue;
      if (!this.budgetFits(state, entry.bytes) || !state.rates.admit(registered(entry.kind), now)) {
        blocked.add(line);
        continue;
      }
      this.unqueue(state, state.queue.indexOf(entry));
      this.sendQueued(state, entry);
    }
    return true;
  }

  /**
   * CC4's R29: a `file_info` only after the chat's frames, so none of them waits for one. A picture read's head or
   * refusal leaves after every chat frame that may leave now, outside the minute's 1 MB (applications Version 1.3, R108).
   */
  private pumpFiles(state: State, now: number): void {
    while (state.files.length > 0) {
      const head = state.files[0];
      if (head === undefined) break;
      const counted = head.uncounted !== true;
      if (counted && (state.queue.length > 0 || !this.budgetFits(state, head.bytes))) break;
      if (!state.rates.admit(registered(head.kind), now)) break;
      state.files.shift();
      this.sendNow(state, head.kind, head.body, head.bytes, counted);
    }
    this.pumpRead(state, now);
  }

  /**
   * Applications Version 1.1, R92, as Version 1.3's R108 amends it: the next piece of the session's read, after every
   * other frame that may leave now and the session's waiting `file_info` frames, at `file_info`'s rate, one a second
   * (the host's kinds stand at 11.98 of R41's 12 frames a second, so no faster). Not counted against the minute's 1 MB
   * and never held back by it (the owner, 2026-12-05: "That limit should not apply to files.").
   */
  private pumpRead(state: State, now: number): void {
    const reads = this.appReads;
    if (reads === undefined || state.files.length > 0) return;
    const piece = reads.next(state.session.sid);
    if (piece === undefined) return;
    if (!hostBodyOk('file_info', { k: 'file_info', ...piece })) throw new Error('a file_info frame is not of its form');
    if (!state.rates.admit(registered('file_info'), now)) return;
    this.sendNow(state, 'file_info', piece, bytesOf('file_info', piece), false);
    reads.sent(state.session.sid);
  }

  /**
   * R2 (the security review of 2026-11-30, M2): whether the mode is off now, in which case the session's subscription
   * to `channel`, which should not exist, is dropped and counted. The last guard before anything of a channel leaves.
   */
  private offNow(state: State, channel: string): boolean {
    if (this.current.mode !== 'off') return false;
    this.count('mode-off', { cal: state.session.cal, channel });
    this.unsubscribe(state, channel);
    return true;
  }

  /** One relayed event into one session's subscription, in its sequence, split into parts (R11, R14). */
  private sendEvent(state: State, channel: string, event: Record<string, unknown>, history: boolean): void {
    const sub = state.subs.get(channel);
    // R2 (the security review of 2026-11-30, M2): nothing of a channel leaves while the mode is off, whatever path
    // reached here; a subscription that outlived a drop is dropped now.
    if (sub === undefined || this.offNow(state, channel)) return;
    const parts = eventParts(channel, SEQ_SIZING, history, JSON.stringify(event));
    if (parts === undefined) {
      this.count('event-too-large', { cal: state.session.cal, channel });
      return;
    }
    const number: EventNumber = { sub, history, seq: undefined };
    parts.forEach((body, index) => {
      this.enqueue(
        state,
        'ch_event',
        { channel, history, part: index + 1, parts: parts.length, body },
        channel,
        number,
      );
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

  /** The list read now, kept as the relay's list unless a read begun later has already landed. */
  private async readList(): Promise<Listed> {
    this.readsBegun += 1;
    const read = this.readsBegun;
    const agents = await this.deps.api.health();
    const names = [...new Set(agents.map((each) => each.channel))].sort(byCodeUnit);
    const online = await Promise.all(names.map((name) => this.deps.api.online(name)));
    const list: Listed = {
      read,
      at: this.deps.clock.now(),
      channels: names.map((name, index) => ({
        name,
        agents: agents
          .filter((each) => each.channel === name)
          .map((each) => ({
            handle: each.handle,
            recipe: each.recipe,
            working: online[index]?.working.has(each.handle) === true,
          })),
        lastAt: this.deps.lastAt(name),
        entry: listedEntry(online[index]?.entry ?? null, name, agents),
      })),
    };
    if (read > this.keptRead) {
      this.keptRead = read;
      this.list = list;
    }
    return list;
  }

  /**
   * R30: the list an action is decided on, read after the action arrived and never a cached one: the read not yet
   * begun that earlier arrivals wait on, else one begun now, or once the read in flight lands. A read's failure reaches
   * each action that waits on it (`actSafely`), so the next one begins whether the one before it landed or failed.
   */
  private listForAction(): Promise<Listed> {
    const newest = this.actionRead;
    if (newest !== undefined && !newest.flag.begun) return newest.read;
    const flag = { begun: false };
    const begin = (): Promise<Listed> => {
      flag.begun = true;
      return this.readList();
    };
    const slot = { read: newest === undefined ? begin() : newest.read.then(begin, begin), flag };
    this.actionRead = slot;
    const done = (): void => {
      if (this.actionRead === slot) this.actionRead = undefined;
    };
    void slot.read.then(done, done);
    return slot.read;
  }

  private async sendList(state: State): Promise<void> {
    await this.refreshList();
    const mode = this.current;
    // R33: a quiet session is sent no new list; `heard` sends it the one it missed.
    if (mode.mode === 'off' || !this.live(state) || state.quiet) return;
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

  /**
   * R2 and R3, read from the mode in force now: whether `action` is refused, and if so answered. Asked before an action
   * and again after every wait (the security review of 2026-11-30, M2), so a mode that drops while the list is read
   * stops the action that waited on it.
   */
  private refusedNow(state: State, id: number, action: ChannelAction): boolean {
    const mode = this.current;
    if (mode.mode === 'off') {
      this.refuse(state, id, action, 'relay_off', { reason: mode.reason });
      return true;
    }
    if (mode.mode === 'watch' && (action.a === 'say' || action.a === 'answer' || action.a === 'stop')) {
      this.refuse(state, id, action, 'input_off');
      return true;
    }
    return false;
  }

  private async act(state: State, id: number, action: ChannelAction): Promise<void> {
    if (this.refusedNow(state, id, action)) return;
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
    // R30: decided on a list read for this action, never a cached one, so a channel launched a moment before is acted
    // on and one stopped a moment before is refused (the stage suite's run 14 against Beta, 2026-12-08: a `say` 1.2 s
    // after its application's launch was refused `unknown_channel` on a list read up to 5 s before it).
    const list = await this.listForAction();
    if (!this.live(state) || this.refusedNow(state, id, action)) return;
    const listed = list.channels.find((each) => each.name === action.channel);
    if (listed === undefined) {
      // R78: an owner may subscribe to a ready application's channel with no agent on it; nothing else changes.
      if (action.a === 'subscribe' && state.session.role === 'owner' && (await this.appChannel(action.channel))) {
        if (!this.live(state) || this.refusedNow(state, id, action)) return;
        await this.subscribe(state, id, action.channel, action.details);
        return;
      }
      this.refuse(state, id, action, 'unknown_channel');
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

  /**
   * A refusal (R50): a `say`, `answer` or `stop` refused leaves its log line, as one acted on does, with the reason for
   * its outcome; any other action is only answered.
   */
  private refuse(
    state: State,
    id: number,
    action: ChannelAction,
    why: ReplyWhy,
    extra: Readonly<Record<string, unknown>> = {},
  ): void {
    if (action.a === 'say' || action.a === 'answer' || action.a === 'stop')
      this.log(state, action.a, action.channel, this.userOf(state) ?? '', why);
    // A10 (decision 1): every other refusal is logged too, so a drill's records name it.
    else
      this.deps.logger.warn('cloud.channel_refused', {
        action: action.a,
        cal: state.session.cal,
        role: state.session.role,
        channel: 'channel' in action ? action.channel : null,
        why,
      });
    this.reply(state, id, why, extra);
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

  /**
   * The session's daemon user (CC3 R31, CC5 R12): the stored id for an owner's session, and for any other `c` and the
   * first 31 hex characters of the ring's `cal`; never a field of a frame. Undefined while no id is stored.
   */
  private userOf(state: State): string | undefined {
    if (state.session.role === 'owner') return this.settings?.user;
    return this.settings?.user === undefined ? undefined : sharedUserOf(state.session.cal);
  }

  private async stopChannel(state: State, id: number, channel: string): Promise<void> {
    const user = this.userOf(state) ?? '';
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
      this.refuse(state, id, action, 'too_long');
      return;
    }
    const body = action.a === 'say' ? this.sayBody(state, id, action, listed) : this.answerBody(state, id, action);
    if (body === undefined) return;
    if (state.streams.size >= MAX_STREAMS) {
      this.refuse(state, id, action, 'busy');
      return;
    }
    this.follow(state, id, action.a, body);
  }

  /** A `say`'s body, or undefined once it is refused or dropped: the stored user, and an upload of this session's (R82). */
  private sayBody(
    state: State,
    id: number,
    action: Extract<ChannelAction, { a: 'say' }>,
    listed: ListedChannel,
  ): SayBody | undefined {
    if (action.to !== undefined && !listed.agents.some((each) => each.handle === action.to)) {
      this.refuse(state, id, action, 'unknown_channel');
      return undefined;
    }
    const user = this.userOf(state);
    if (user === undefined) {
      this.refuse(state, id, action, 'relay_off', { reason: 'not_agreed' });
      return undefined;
    }
    // R82: an upload only this session finished and has not yet sent, spent here; any other is a bad frame. Either path's
    // (direct-uploads R25).
    const sid = state.session.sid;
    const spent = (upload: string): boolean =>
      this.appUploads?.spend(sid, upload) === true || this.directUploads?.spend(sid, upload) === true;
    if (action.upload !== undefined && !spent(action.upload)) {
      this.count('bad-upload', { cal: state.session.cal, channel: action.channel });
      return undefined;
    }
    return {
      channel: action.channel,
      user,
      message: action.text,
      ...(action.to === undefined ? {} : { to: action.to }),
      ...(action.upload === undefined ? {} : { attachments: action.upload }),
    };
  }

  /** An `answer`'s body as the user it was asked of, or undefined once it is refused. */
  private answerBody(state: State, id: number, action: Extract<ChannelAction, { a: 'answer' }>): SayBody | undefined {
    const asker = this.watches.get(action.channel)?.asks.get(action.conversation);
    if (asker === undefined || !this.mayReach(state.session, asker, action.conversation)) {
      this.refuse(state, id, action, 'not_awaiting');
      return undefined;
    }
    return { channel: action.channel, user: asker, message: action.text, conversation: action.conversation };
  }

  /** The conversation's stream, read with the shared settle rule and hung up when it settles, idles 10 min or the session closes. */
  private follow(state: State, id: number, action: 'say' | 'answer', body: SayBody): void {
    // R46: an operator's `say` starts a conversation the relay must record before anything of it is sent.
    const records = action === 'say' && state.session.role !== 'owner';
    let awaiting = records;
    if (records) this.awaiting.set(body.user, (this.awaiting.get(body.user) ?? 0) + 1);
    const settled = (): void => {
      if (!awaiting) return;
      awaiting = false;
      const left = (this.awaiting.get(body.user) ?? 1) - 1;
      if (left > 0) this.awaiting.set(body.user, left);
      else this.awaiting.delete(body.user);
      this.releaseHeld();
    };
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
        const conversation = event.message.conversation;
        if (!records) {
          this.log(state, action, body.channel, body.user, 'posted');
          this.reply(state, id, undefined, { conversation });
        } else
          void this.recordStarted(conversation, body.user).then((ok) => {
            this.log(state, action, body.channel, body.user, ok ? 'posted' : 'unrecorded');
            if (ok) this.reply(state, id, undefined, { conversation });
            else this.reply(state, id, 'failed');
            settled();
          });
      }
      if (tracker.handle(event) !== undefined) finish();
    };
    const onEnd = (end: PostEnd): void => {
      finish();
      if (replied) return;
      settled();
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
      this.refuse(state, id, { a: 'subscribe', channel, details }, 'too_many_channels');
      return;
    }
    // A repeated subscribe replaces the subscription and sends the history again; what still waited for the one it
    // replaces goes, since the page drops it (R11) and it would hold up the new history (A10).
    state.subs.delete(channel);
    state.delta.forget(channel);
    for (let index = state.queue.length - 1; index >= 0; index -= 1)
      if (state.queue[index]?.channel === channel) this.unqueue(state, index);
    this.reply(state, id);
    const sub: Sub = { details, seq: 0, holding: [], historyIds: new Set() };
    state.subs.set(channel, sub);
    // live-reconnect R7: a watch already open has the calls running now; a new one is sent them by the daemon, held below.
    const reused = this.watches.has(channel);
    const watch = this.watch(channel);
    const running = reused
      ? [...watch.tools.values()].flatMap((open) => [
          open.start,
          ...(open.progress === undefined ? [] : [open.progress]),
        ])
      : [];
    const records = await this.deps.history(channel);
    if (state.subs.get(channel) !== sub || !this.live(state)) return;
    // M2: a drop while the history was read has dropped this subscription already; the mode is asked here as well.
    if (this.offNow(state, channel)) return;
    const sent = sub.historyIds;
    const seen = records
      .map((record) => this.historyMessage(watch, record))
      .filter((each): each is RelayedMessage => each !== undefined)
      .filter((each) => each.user === null || this.mayReach(state.session, each.user, each.conversation));
    this.noteHistory(channel, records);
    seen.slice(-HISTORY_MESSAGES).forEach((each) => {
      sent.add(each.id);
      this.sendEvent(state, channel, { type: 'message', message: each.message }, true);
    });
    running.forEach((event) => {
      this.sendRunning(state, channel, watch, event);
    });
    const held = sub.holding;
    sub.holding = null;
    (held ?? [])
      .filter((each) => each.id === undefined || !sent.has(each.id))
      .forEach((each) => {
        this.sendEvent(state, channel, each.event, false);
      });
  }

  /**
   * A tool call running when a tab subscribed (live-reconnect R7), to that tab alone and by the rules a live event of it
   * meets: a conversation the relay knows the user of, that the relay may relay, and that the session may see.
   */
  private sendRunning(state: State, channel: string, watch: Watch, event: WatchEvent): void {
    const conversation = 'conversation' in event ? event.conversation : null;
    const user = conversation === null ? null : watch.users.get(conversation);
    if (user === undefined || this.unstarted(user, conversation)) return;
    if (user !== null && !this.mayReach(state.session, user, conversation)) return;
    const relayed = relayEvent(event, this.clean);
    if (relayed !== undefined) this.sendEvent(state, channel, relayed.event, false);
  }

  /** Applications Version 1.1, R93: the returned files of a channel's history, as a live message's are noted. */
  private noteHistory(channel: string, records: readonly unknown[]): void {
    records.forEach((record) => {
      if (typeof record !== 'object' || record === null) return;
      const { type, files, user } = record as { type?: unknown; files?: unknown; user?: unknown };
      if (type === 'message') this.appReads?.note(channel, files, typeof user === 'string' ? user : null);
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
    return this.note(watch, relayed) ? relayed : undefined;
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

  /**
   * A message's conversation, its user and any question it asks (R31, R37). The user is taken once (CC5 R47): a later
   * message naming another user for the same conversation is refused, counted and changes nothing.
   */
  private note(watch: Watch, message: RelayedMessage): boolean {
    if (message.conversation === null || message.user === null) return true;
    const taken = watch.users.get(message.conversation);
    if (taken !== undefined && taken !== message.user) {
      this.count('conversation-user-changed');
      return false;
    }
    watch.users.set(message.conversation, message.user);
    if (message.asks) watch.asks.set(message.conversation, message.user);
    else if (message.message['kind'] === 'input') watch.asks.delete(message.conversation);
    return true;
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
      tools: new Map(),
    };
    this.watches.set(channel, watch);
    this.openWatch(channel, watch);
    return watch;
  }

  private openWatch(channel: string, watch: Watch): void {
    watch.hangUp = this.deps.api.watch(
      channel,
      (event) => {
        if (this.watches.get(channel) !== watch) return;
        trackTool(watch.tools, event);
        this.dispatch(channel, watch, event);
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
          // A call may have ended while the stream was down: the new stream says again which are open (R7).
          watch.tools.clear();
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

  /** One message of a channel's stream (R37, R46, R47). */
  private dispatchMessage(
    channel: string,
    watch: Watch,
    event: Extract<WatchEvent, { type: 'message' }>,
    until: number | undefined,
  ): void {
    const relayed = this.fitted(event.message);
    if (relayed === undefined) {
      this.count('bad-message', { channel });
      return;
    }
    if (!this.note(watch, relayed)) return;
    if (this.unstarted(relayed.user, relayed.conversation)) {
      this.hold(channel, watch, event, relayed.user, until);
      return;
    }
    // Applications Version 1.1, R93: the files of a message the relay relays are the ones a session may read.
    if ('files' in event.message) this.appReads?.note(channel, event.message.files, relayed.user);
    this.toSessions(
      channel,
      relayed.user,
      relayed.conversation,
      { type: 'message', message: relayed.message },
      relayed.id,
    );
    if ('files' in event.message) void this.returned(channel, relayed, event.message.files);
  }

  /** One event of a channel's stream, to every session subscribed to it that may see it (R5, R29, R37, R46). */
  private dispatch(channel: string, watch: Watch, event: WatchEvent, until?: number): void {
    if (event.type === 'watching') return;
    if (event.type === 'message') {
      this.dispatchMessage(channel, watch, event, until);
      return;
    }
    const conversation = 'conversation' in event ? event.conversation : null;
    if (conversation !== null && !watch.users.has(conversation)) {
      this.lookUp(channel, watch, conversation, event);
      return;
    }
    const user = conversation === null ? null : (watch.users.get(conversation) ?? null);
    if (this.unstarted(user, conversation)) {
      this.hold(channel, watch, event, user, until);
      return;
    }
    if (event.type === 'model_delta') {
      this.piece(channel, watch, user, event);
      return;
    }
    if (event.type === 'model_done')
      watch.redactor.done(event.call).forEach((each) => {
        this.toDeltas(channel, user, each);
      });
    const relayed = relayEvent(event, this.clean);
    if (relayed !== undefined) this.toSessions(channel, user, conversation, relayed.event);
  }

  /**
   * R46: an event of a cloud id's conversation the record does not hold. While that person's `say` awaits the daemon's
   * answer it is held in order, for at most 10 s; otherwise it is dropped and counted, for every session.
   */
  private hold(channel: string, watch: Watch, event: WatchEvent, user: string | null, until: number | undefined): void {
    if (user === null || (this.awaiting.get(user) ?? 0) === 0) {
      this.count('unstarted-conversation', { channel });
      return;
    }
    const deadline = until ?? this.deps.clock.now() + HOLD_MS;
    this.held.push({ channel, watch, event, until: deadline });
    if (until === undefined)
      this.deps.clock.schedule(() => {
        this.releaseHeld();
      }, HOLD_MS);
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
        this.count('unplaced-conversation', { channel });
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
    if (event.part === 'tool_args' && this.deps.consequential(channel, event.handle, event.name)) {
      this.count('consequential-tool-args', { channel });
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
      if (sub === undefined || sub.holding !== null || state.quiet || this.offNow(state, channel)) return;
      if (user !== null && !this.mayReach(state.session, user, piece.conversation)) return;
      if (piece.part !== 'text' && !sub.details) return;
      state.delta.add(piece);
      this.pump(state);
    });
  }

  private toSessions(
    channel: string,
    user: string | null,
    conversation: string | null,
    event: Record<string, unknown>,
    id?: string,
  ): void {
    this.subscribers(channel).forEach((state) => {
      const sub = state.subs.get(channel);
      if (sub === undefined || state.quiet || this.offNow(state, channel)) return;
      if (user !== null && !this.mayReach(state.session, user, conversation)) return;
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
      this.deps.logger.info('cloud.channel_quiet', { cal: state.session.cal });
      for (let index = state.queue.length - 1; index >= 0; index -= 1)
        if (state.queue[index]?.kind === 'ch_event') this.unqueue(state, index);
      state.delta.take();
    });
  }
}
