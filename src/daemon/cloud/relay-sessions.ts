// The host's live sessions (Cloud Connect 2, the web plan's "How a session starts", "How it ends", "Abuse and limits";
// R12, R13, R16, R19, R20, R25, R28, R38, R41, R49, R52). A `ring` that passed R38 on the doorbell subscription comes
// here, and:
//
// - a repeated `jti` or `sid`, a seventh ring in a minute from one `cal`, and a ring whose role is not `owner` and
//   whose `cal` the last `grants` does not list (after one renewal to read it again) are dropped and counted, with no
//   key derived and nothing published (R16, R38);
// - Cloud Connect 5 (the web plan cloud-connect-sharing.md, R11, R43, R44, R45): a ring's `srol` is `owner` or
//   `operator`, any other is dropped. An owner's ring is acted on only when its `cal` is the `ocal` of the last token
//   answer; an operator's only while sharing is on at the machine, with a grants list at most 60 s old that names its
//   `cal` as `operator` (never `ocal`). Each check that fails earns one renewal (at most one in 10 s, R45) and the
//   ring is decided on the new answer. An `end` for a `cal`, or a renewal that drops it from the list, marks it: every
//   ring for it is dropped until an answer asked for after the mark names it again, and a ring issued at or before
//   the last end for it is dropped in any case. A renewal closes the sessions of every `cal` it no longer lists;
//   turning sharing off closes every session that is not the owner's;
// - with no slot (8 in all, 4 for one `cal`, the eighth for the owner) the host answers a `hello` signed `busy` (R16);
// - otherwise it subscribes once to the session's `in` (R52: a refusal, an error or no answer drops the session with
//   nothing published), makes a fresh ECDH key, derives the session's keys and publishes the signed `hello` on `out`.
//
// Nothing more is published until `open` decrypts and its token passes R19's checks; without it the session is dropped
// 15 s after the `hello` (R12). Then `caps`, a `heartbeat_ack` for each accepted heartbeat and, with telemetry on, a
// `telemetry` frame at the first of its page's `reads`, FIRST_FRAME_WAIT_MS after its `open` or the one sampler's next
// window close, then one each window, built from one sample taken for the window (fleet-readings R7 to R10, below).
// A session closes on `bye`, 150 s after its last accepted heartbeat, at the expiry of the
// latest-expiring token accepted in it (one that comes after a later one never moves it earlier, and a refused one
// never moves it: R19's "the last token accepted" read since 2026-12-18 as the newest token the tab holds; before, the
// token accepted last, which a late older one could cut short), at the third frame that fails authentication, on an
// `end` that names it (R25), when its
// publishing is refused (`capped` asks the mint once, R49), and when `open` names it as `replaces` for the same `cal` once its own `open` was accepted.
// Keys live in this object only (R13).
//
// R20 as amended 2026-12-06 (web `1812be7`): a tab frame past the seal, the replay window, its form and its role that is
// over its kind's rate is held in the session's `RateHold` (relay-hold.ts) and acted on when its turn comes, never
// dropped: the tab's publish scheduler carries up to 5 waiting frames in a request, so a slow or retried publish lands
// frames it sent at their rate together. A `bye` waits for every frame held before it. More of a kind waiting than
// `holdLimit` with the 150 s heartbeat silence closes the session `flooded`, logged `cloud.frames_flooded`.
//
// Cloud Connect 5's R54 (the web plan cloud-connect-sharing.md; A9's Beta walk of 2026-12-01): a console session whose
// `open` was accepted and which the host closes for an `end`, a grant a renewal no longer lists, sharing turned off or
// a replacement is told so in one `host_bye` with its reason, sealed as every host frame is (the session's host-to-tab
// key, its next counter, its `out` path) and sent on a lane of its own, after the session's own lane and everything
// waiting in it are gone. No other close says anything, and nothing is said to a session before its `open` (R12).
//
// Cloud Connect 6 (the web plan cloud-connect-inference.md, R34, R36, R38): a ring the mint signed with `spur:
// "inference"` (it does so only for a connector) makes the session an inference session for its whole life; nothing
// the client sends can change it. It is answered `inf_state` in place of `caps`, takes no sample, is never
// told to the channel relay, and carries only the base kinds and the inference kinds, which go to the inference hook.
// With inference off (or no hook) its `inf_state` says so and the session closes INFERENCE_OFF_CLOSE_MS later.

import { createHash, type KeyObject } from 'node:crypto';

import type { Logger } from '../log.js';
import {
  REPLAY_WINDOW,
  ReplayWindow,
  directionKeys,
  openEnvelope,
  readEnvelope,
  seal,
  signHello,
  type DirectionKeys,
  type HostSessionKey,
} from './relay-crypto.js';
import {
  AGAIN_BURST,
  AGAIN_MOST,
  KindRates,
  RECEIVE_TOLERANCE,
  kindOf,
  readTabFrame,
  writeHostFrame,
  type FrameKind,
  type HostByeReason,
  type HostFrame,
  type Sample,
  type SessionPurpose,
  type TabFrame,
  type TabFrameProblem,
  AGE_MOST,
  type RecentFrame,
} from './relay-frames.js';
import type { InferenceHostFrame, InferenceTabFrame } from './inference-frames.js';
import { RateHold } from './relay-hold.js';
import type { ApiSink, CloseReason as ApiCloseReason } from './api-frames.js';
import { KeptFrames } from './relay-kept.js';
import { checkTabToken, claimedExp, noticeIat, type Own, type RelayKeys, type Ring, type End } from './relay-notice.js';
import type { Lane, LaneHandle, Outcome, PublishReport, RefusalCode, RelayClock } from './relay-socket.js';
import type { Grant } from './relay-api.js';
import type { Role } from './channel-content.js';
import {
  POINT_FRESH_MS,
  type MemoryView,
  type MemoryWanted,
  type ReleaseCause,
  type UsageReading,
  type UsageRole,
} from './host-usage.js';
import type { Grant as UsageGrant, Point } from './recent-points.js';
import { mayShareTake, Observations, readsOf, sessionSample, type Reads } from './session-telemetry.js';
import { WINDOW_MS, type ClosedWindow } from './usage-sampler.js';

/**
 * The kinds whose every frame a session is sent is logged `cloud.frame_sent` with its fields, so a test that drives
 * the website compares what the page shows with what the host sent (the web plan stage-e2e.md, R25). None of them
 * carries a key, a token or a file's content: `telemetry`'s figures, `recent`'s time and count, `ch_list`'s channels,
 * `apps`' entries, `app_job`'s counts and `switches`' settings.
 */
const LOGGED_FRAME_KINDS: ReadonlySet<string> = new Set([
  'telemetry',
  'recent',
  'ch_list',
  'apps',
  'app_job',
  'switches',
]);

/** The `telemetry` keys logged as they are sent (fleet-readings R27): every one but `programs`, logged as its count. */
const LOGGED_SAMPLE_KEYS: readonly (keyof Sample)[] = [
  'cpuLoad',
  'memUsed',
  'memTotal',
  'diskFree',
  'agents',
  'models',
  'loaded',
  'others',
  'cpuCores',
  'cpuPercent',
  'gpuPercent',
  'at',
  'age',
  'next',
  'pending',
  'memPressure',
  'ashaMem',
];

/** A frame's plaintext fields but `k`, for a kind of {@link LOGGED_FRAME_KINDS}; undefined for every other kind. */
export function loggedFields(frame: HostFrame): Readonly<Record<string, unknown>> | undefined {
  if (!LOGGED_FRAME_KINDS.has(frame.kind)) return undefined;
  // An allow-list, with `programs` as its count alone (R27): a program's name never reaches a log line.
  if (frame.kind === 'telemetry') {
    const { sample } = frame;
    const logged = Object.fromEntries(
      LOGGED_SAMPLE_KEYS.filter((key) => key in sample).map((key) => [key, sample[key]]),
    );
    return { ...logged, ...(sample.programs === undefined ? {} : { programs: sample.programs.length }) };
  }
  // The recent minutes as their newest time and their count (R27).
  if (frame.kind === 'recent') return { at: frame.recent.at, points: frame.recent.points.length };
  if (frame.kind === 'switches') return { ...frame.switches };
  return 'body' in frame ? { ...frame.body } : undefined;
}

/** The most sessions a host holds, the most for one caller, and the most rings a minute it acts on from one (R16). */
export const MAX_SESSIONS = 8;
export const MAX_PER_CALLER = 4;
export const RINGS_PER_MINUTE = 6;
/** CC5's R45: a shared person's ring is decided on a grants list no older than this. */
const GRANTS_FRESH_MS = 60_000;
/** A session whose `open` has not decrypted this long after its `hello` is dropped (R12). */
export const OPEN_WAIT_MS = 15_000;
/**
 * The same `hello` is published again this long after AppSync answered for the last while nothing authentic has come from its tab, twice at most (the web plan
 * live-resilience R16): AppSync can accept an event and not deliver it, or late. Measured on Beta, 2026-12-11, 116 sessions: the open
 * came 625 ms after the hello at the latest. One from a page that had it is ignored, by every website released.
 */
export const HELLO_AGAIN_MS = 1_500;
const HELLO_REPEATS = 2;
/** A session with no accepted heartbeat this long is closed (R19). */
export const HEARTBEAT_SILENCE_MS = 150_000;
/**
 * Fleet-readings R8: a console session's first `telemetry` frame waits this long after its `open` for its page's `reads`,
 * unless a window closes sooner, so the first frame carries what the page reads (A29 confirms it against `afterOpenMs`).
 */
export const FIRST_FRAME_WAIT_MS = 1_500;
/** R8's one exception: a late `reads` newly naming one of these is sent one more frame of the same window. */
const NAMES_AGAIN: readonly string[] = ['others', 'pressure', 'programs'];
/** R23: the kept frames that may carry what a grant, telemetry or the pressure state allows: a session's readings. */
const READING_FRAMES: ReadonlySet<string> = new Set(['telemetry', 'recent']);
/** The figures a frame carries with no usage hook, or a frame that may not carry the window it was built for. */
const NO_USAGE: UsageReading = { figures: {}, pending: false };
/**
 * How long a `bye` waits for the frames sealed under lower counters that have not arrived (the stage run
 * stg-mxstckac-a6c4c4, S21: AppSync brought a page's bye before the unsubscribe it had published in the same request, and
 * the unsubscribe was lost with the session). A page's counters have gaps that never fill, each frame's pre-sealed `bye`
 * that was never sent, so a page's bye nearly always waits this long. 2 s is four times the widest spread seen between the
 * events of one publish (about 0.5 s, the stage records of 2026-12-18), and short against what the wait holds: a slot,
 * and the host's frames to a page that has gone.
 */
export const BYE_SETTLE_MS = 2_000;
/** The most frames that came for a closed session that are logged for it; the rest are counted `after-close`. */
const AFTER_CLOSE_LINES = 8;
/** A `host_bye`'s own lane is taken out this long after it was queued, sent or not (CC5's R54), as a `busy` hello's is. */
const BYE_LANE_MS = OPEN_WAIT_MS;
/** A stopping daemon waits this long at most for AppSync to take its sessions' `host_bye`s, before its connection closes. */
export const BYES_WAIT_MS = 2_000;
/** The third frame that fails authentication ends the session (R12). */
const AUTH_FAILURES_TO_END = 3;
const MINUTE_MS = 60_000;
/** A session's refused frames are logged one line a second at most, each counted (the review of T3, M2). */
const REFUSED_LOG_EVERY_MS = 1_000;
/** The keys of drops with no session the host remembers before it forgets those a second old (DropKey). */
const DROP_KEYS_HELD = 256;
const MS_PER_SECOND = 1_000;
/** How long a seen `jti` or `sid` is remembered: far past a notice's 30 s life. */
const SEEN_FOR_MS = 3_600_000;

const HELLO_EVERY_SECONDS = 60;
const HELLO_MAX_BYTES = 512;

/** A `hello` travels through the publish budget like a frame, and closes the session if it cannot queue. */
const HELLO_KIND: FrameKind = {
  kind: 'hello',
  direction: 'host>tab',
  burst: 1,
  everySeconds: HELLO_EVERY_SECONDS,
  maxBytes: HELLO_MAX_BYTES,
  whenFull: 'close',
  roles: null,
};

/**
 * A frame published again (the web plan live-resilience R18): the bytes it was first published as, whatever its kind,
 * in a queue of its own, so a repeat never pushes a newer frame out of its kind's. The queue takes what every asking a
 * page's rate allows at once names, so none of those logged as repeated is dropped for another.
 */
const REPEAT_KIND: FrameKind = {
  ...HELLO_KIND,
  kind: 'repeat',
  whenFull: 'drop-oldest',
  queue: AGAIN_MOST * (AGAIN_BURST + RECEIVE_TOLERANCE),
};

export interface SessionsDeps {
  readonly clock: RelayClock;
  readonly logger: Logger;
  /** The host's bound Ed25519 identity key: it signs every `hello` (R11). */
  readonly identity: KeyObject;
  /** A fresh ECDH key for each session (R13). */
  readonly newKey: () => HostSessionKey;
  /**
   * What the mint last said this host is, and the keys it trusts: with CC5's `ocal` (the owner's `cal`, R43) and when
   * its grants list arrived (`grantsAt`, ms by the clock's monotonic `elapsed`, R45).
   */
  readonly own: () => Own & {
    readonly keys: RelayKeys;
    readonly grants: readonly Grant[];
    readonly ocal: string;
    readonly grantsAt: number;
  };
  /** CC5's R13: whether sharing is on at the machine, as `asha --cloud sharing on|off` stored it. */
  readonly sharing: () => boolean;
  /** The host's current relay token, which each publish carries. */
  readonly hostToken: () => string;
  /** Subscribes once with the host's current token (R52). */
  readonly subscribe: (channel: string, onEvent: (event: unknown) => void) => Promise<Outcome>;
  /** Leaves a channel; an event of it that arrives within relay-socket.ts's LATE_DELIVERY_MS goes to `late`. */
  readonly unsubscribe: (channel: string, late?: (event: unknown) => void) => void;
  /** A place in the connection's publish budget (R41). */
  readonly lane: (lane: Lane) => LaneHandle;
  /** Renews the host's relay token, to read `grants` and `ocal` again, at most once in 10 s (R16, R42; CC5's R45). */
  readonly renewForGrants: () => Promise<boolean>;
  /** A publish was refused `capped`: the relay asks the mint once (R49). */
  readonly publishCapped: () => void;
  readonly telemetry: () => boolean;
  readonly caps: () => { readonly memory: 'vm_stat' | 'os'; readonly unified: boolean };
  /** One sample, bounded at 5 s; undefined when it failed (R29). */
  readonly sample: () => Promise<Sample | undefined>;
  /**
   * Fleet-readings R2 to R10: the one sampler's façade (host-usage.ts). Each console session's frame goes at its windows'
   * closes and carries the figures and points its grant and role allow. With none, a session is sent its first frame
   * alone, with no usage figure, no `window` key and no `recent`: there is no window to send.
   */
  readonly usage?: UsageHook;
  /** The number of open sessions changed: the relay's state and the daemon's lifetime follow it (R17). */
  readonly changed: (count: number) => void;
  /** Cloud Connect 3's channel relay, where the daemon runs one: every session's opening, frames and closing. */
  readonly channels?: ChannelHook;
  /** Cloud Connect 6's remote inference, where the daemon runs one: every inference session (R36, R38). */
  readonly inference?: InferenceHook;
  /**
   * An application's own API, where the daemon runs one (the Part 2 list S1): every console session's `api_req` and
   * `api_cancel`, and its close. With none, a frame of either kind is counted `no-api` and dropped.
   */
  readonly api?: ApiSink;
}

/** What the sessions ask of the one sampler's façade (fleet-readings R2 to R10; host-usage.ts `HostUsage`). */
export interface UsageHook {
  /** A console session's `open` was accepted: what it may be sent counts from now (R7). */
  opened(sid: string, role: UsageRole): void;
  /** The grant read again, then what this session's frame may carry now; never a rejection. */
  reading(sid: string): Promise<UsageReading>;
  /** The grant as last read: `held` decides R7's take rule and R10's `recent`. */
  lastGrant(): UsageGrant | null;
  /** The kept points, oldest first (R4). */
  recent(): readonly Point[];
  /** Ms to the next window's close (R9's `next`). */
  nextCloseIn(): number;
  /** The newest window's memory view, the summary taken once for it where `wanted` needs one (R17 to R22); never rejects. */
  memory(wanted: MemoryWanted): Promise<MemoryView>;
  /** The newest memory view as it stands, for a frame sent between two closes. */
  lastMemory(): MemoryView;
  /** Calls `listener` at each grant read applied and when the state leaves pressured (R23); returns what removes it. */
  onRelease(listener: (cause: ReleaseCause) => void): () => void;
  /** Calls `listener` at each window's close; returns what removes it. */
  onWindow(listener: (closed: ClosedWindow) => void): () => void;
  /** A session told `opened` closed, whatever closed it. */
  closed(sid: string): void;
}

/** An inference session as the inference relay sees it (CC6's R36). */
export interface InferenceSession {
  readonly sid: string;
  readonly cal: string;
  /** Seals and queues one frame; false when the session is closed or the frame's kind queue closed it. */
  send(frame: InferenceHostFrame): boolean;
}

/** What remote inference is at the machine, as `inf_state` says it (CC6's R38). */
interface InferenceState {
  readonly on: boolean;
  readonly models: readonly string[];
  readonly max: number;
}

/** Cloud Connect 6's inference relay, told by the sessions (the web plan cloud-connect-inference.md, R36, R38). */
export interface InferenceHook {
  /** What `inf_state` says, read when an inference session opens. */
  state(): InferenceState;
  /** An inference session's `open` was accepted, with inference on: it may now be sent frames. */
  opened(session: InferenceSession): void;
  /** An inference kind from the connector, of its exact form and its role checked, at its turn in the session's hold. */
  frame(sid: string, frame: InferenceTabFrame): void;
  /** The session closed, whatever closed it. */
  closed(sid: string): void;
}

/** An inference session opened while inference is off is closed this long after its `inf_state` (CC6's R38). */
export const INFERENCE_OFF_CLOSE_MS = 5_000;
const INFERENCE_OFF: InferenceState = { on: false, models: [], max: 0 };

/** An open session as Cloud Connect 3's relay sees it: who holds it, and a way to send it a frame. */
export interface ChannelSession {
  readonly sid: string;
  readonly cal: string;
  readonly role: Role;
  /** Seals and queues one frame; false when the session is closed or the frame's kind queue closed it. */
  send(frame: Exclude<HostFrame, { readonly kind: 'host_bye' }>): boolean;
  /** The frames of `kind` sent here and still waiting to be published, so a sender of many keeps to what AppSync takes. */
  waiting(kind: HostFrame['kind']): number;
  /** What its page's newest `reads` named that its role may have (fleet-readings R15, R16: the `switches` it is sent). */
  reads(): Reads;
}

/** Cloud Connect 3's relay, told by the sessions (the web plan cloud-connect-live-channels.md R5, R6, R33, R35). */
export interface ChannelHook {
  /** A session's `open` was accepted: it may now be sent frames. */
  opened(session: ChannelSession): void;
  /** Any frame was accepted from the session's tab (R33's 30 seconds). */
  heard(sid: string): void;
  /**
   * A `ch_action`, `ch_ack`, `file_req`, or an application's `app_req` or `up_s3` (docs/plans/archive/applications.md
   * R62, R80; the web plan direct-uploads.md R3), decrypted on the session's own `in`, of its exact form and its role
   * checked (R6), at its turn in the session's hold (R20 as amended 2026-12-06). `n` is its counter: the place the page
   * gave it, which is not the order frames arrive in.
   */
  frame(
    sid: string,
    frame: Extract<TabFrame, { readonly kind: 'ch_action' | 'ch_ack' | 'file_req' | 'app_req' | 'up_s3' }>,
    n: number,
  ): void;
  /** The session closed, whatever closed it: its state goes in the same step (R5, R35). */
  closed(sid: string): void;
}

/** Why something was dropped or a session closed: counted, and the counts logged when a session closes. */
export type DropReason =
  | 'repeated-jti'
  | 'repeated-sid'
  | 'ring-rate'
  | 'role-not-granted'
  | 'role-unsupported'
  | 'owner-not-ocal'
  | 'operator-is-owner'
  | 'sharing-off'
  | 'grants-stale'
  | 'cal-ended'
  | 'before-end'
  | 'subscribe-refused'
  | 'replayed'
  | 'auth-failed'
  | 'bad-frame'
  | 'role-may-not-send'
  | 'before-open'
  | 'after-bye'
  | 'after-close'
  | 'no-channels'
  | 'bad-token'
  | 'no-api'
  | 'stopping';

export type CloseReason =
  | 'bye'
  | 'no-open'
  | 'heartbeat-silence'
  | 'token-expired'
  | 'auth-failures'
  | 'end'
  | 'replaced'
  | 'publish-capped'
  | 'publish-refused'
  | 'revoked'
  | 'sharing-off'
  | 'inference-off'
  | 'flooded'
  | 'frame-failed'
  | 'closed'
  | 'stopping';

/**
 * What an application's API is told of each close of a session (the Part 2 list O15): the five reasons it can tell
 * apart. `revoked` and `sharing-off` say that the session was ended from outside: by a renewal that no longer lists an
 * operator, by an `end` notice (the cloud's, of an unbind, a deleted host or account, a recovered sign-in, or a grant
 * revoked or left; `BYE_FOR` reads it so too), or by the owner turning sharing off. They do not say that anyone's access
 * is gone: an `end` of scope `all` closes the owner's own sessions, and one of a recovered sign-in leaves the share
 * standing. Whose access ended is for the grants to say (T9 reads the grants list after a renewal, for an operator's
 * session), never this reason. The tab's silence and its token's expiry are their own; every other close (the tab said
 * bye, was replaced, was cut by the host for a flood or a bad frame, or the daemon stopped) is `bye`: a closed tab,
 * whatever closed it. A later task that needs one told apart widens the five and this table together; a reason added
 * to `CloseReason` fails to compile until it has a line here.
 */
const API_CLOSE_REASON: Readonly<Record<CloseReason, ApiCloseReason>> = {
  bye: 'bye',
  'heartbeat-silence': 'silence',
  'token-expired': 'expired',
  revoked: 'revoked',
  end: 'revoked',
  'sharing-off': 'sharing-off',
  'no-open': 'bye',
  'auth-failures': 'bye',
  replaced: 'bye',
  'publish-capped': 'bye',
  'publish-refused': 'bye',
  'inference-off': 'bye',
  flooded: 'bye',
  'frame-failed': 'bye',
  closed: 'bye',
  stopping: 'bye',
};

/** What an application's API is told of a session's close: one of five reasons (the Part 2 list O15). */
export function apiCloseReason(reason: CloseReason): ApiCloseReason {
  return API_CLOSE_REASON[reason];
}

/**
 * What a `host_bye` says for each close (CC5's R54), or null where the host says nothing: only the closes the host
 * itself decides against a session that is otherwise in order. A grant a renewal no longer lists reads `end`, as the
 * notice it stands in for does.
 */
const BYE_FOR: Readonly<Record<CloseReason, HostByeReason | null>> = {
  end: 'end',
  revoked: 'end',
  'sharing-off': 'sharing-off',
  replaced: 'replaced',
  bye: null,
  'no-open': null,
  'heartbeat-silence': null,
  'token-expired': null,
  'auth-failures': null,
  'publish-capped': null,
  'publish-refused': null,
  'inference-off': null,
  flooded: null,
  'frame-failed': null,
  closed: null,
  stopping: 'stopping',
};

/** A frame from the tab with its counter. */
export interface Numbered {
  readonly frame: TabFrame;
  readonly n: number;
  /**
   * An `api_req` that has a body: the frame's plaintext as it came, so that while it waits for its turn it is kept as
   * this text and the objects its body parses to are let go (`keepWaiting`). Parsed, a body of 32 KB costs 13 to 21
   * times that in heap, and a session may hold 303 of them.
   */
  readonly plain?: Buffer;
  /** Set on a request that waits as its text: its `frame` is a stub of its id alone, and `plain` is read again. */
  readonly waiting?: true;
}

/**
 * What a frame that must wait keeps of itself. A request with a body keeps its text, copied (the decrypted buffer may be
 * a slice of a larger one) and read again at its turn; its parsed body is let go. Every other frame is kept as it is.
 */
export function keepWaiting(item: Numbered): Numbered {
  const { frame, plain, n } = item;
  if (frame.kind !== 'api_req') return { frame, n };
  if (plain === undefined || frame.request.body === undefined) return { frame, n };
  const { id, method, target } = frame.request;
  // Memory of its own: `Buffer.from` of under 32 KB is a slice of Node's shared 64 KB pool, which a held copy would pin
  // whole, among the garbage of the frame it was read from (3.3 times its bytes at 20 KB: the review of T3, M8).
  const own = Buffer.allocUnsafeSlow(plain.length);
  plain.copy(own);
  return { frame: { kind: 'api_req', request: { id, method, target } }, n, plain: own, waiting: true };
}

/**
 * A frame kept by `keepWaiting`, whole again for its turn: a request read again from its text by the same reader that
 * took it. A text that does not read as it did is a defect, and throws, which ends the session as any frame's does.
 */
export function restoreWaiting(item: Numbered, purpose: SessionPurpose): Numbered {
  if (item.waiting !== true) return item;
  const read = item.plain === undefined ? undefined : readTabFrame(item.plain, purpose);
  if (read === undefined || !read.ok || read.frame.kind !== 'api_req')
    throw new Error('a request that waited could not be read again');
  return { frame: read.frame, n: item.n };
}

/**
 * The request a frame begins or cancels, named: a relayed model request, a picture's read, an upload or an application's
 * API call. Undefined for every other frame; what those undo of each other is channel-relay.ts's to say.
 */
function cancellable(frame: TabFrame): { readonly key: string; readonly cancel: boolean } | undefined {
  if (frame.kind === 'inf_req' || frame.kind === 'inf_part') return { key: `inf ${frame.id}`, cancel: false };
  if (frame.kind === 'inf_cancel') return { key: `inf ${frame.id}`, cancel: true };
  if (frame.kind === 'up_s3') return { key: `up ${frame.up.uid}`, cancel: frame.up.form === 'cancel' };
  if (frame.kind === 'api_req') return { key: `api ${frame.request.id}`, cancel: false };
  if (frame.kind === 'api_cancel') return { key: `api ${frame.id}`, cancel: true };
  if (frame.kind === 'file_req' && frame.form === 'read')
    return { key: `read ${String(frame.id)}`, cancel: 'cancel' in frame };
  return undefined;
}

/** Where a page's frame was dropped: its session, and its counter when it was read. */
interface DropAt {
  readonly session: Session;
  readonly n?: number;
}

/** A drop with no session yet, a ring's or an end's: the key its lines are throttled by beside the reason. */
interface DropKey {
  readonly key: string;
}

/** When a drop's key was last logged, and how many of it were dropped since. */
interface DropLine {
  readonly at: number;
  skipped: number;
}

interface Session {
  readonly sid: string;
  readonly cal: string;
  readonly role: Role;
  readonly inChannel: string;
  readonly outChannel: string;
  readonly keys: DirectionKeys;
  readonly window: ReplayWindow;
  /** Authentic frames over their kind's rate, each acted on when its turn comes (R20 as amended 2026-12-06). */
  readonly hold: RateHold<Numbered>;
  /** What the page cancelled, by its key, with the cancel's counter: the request it ends may still be on its way. */
  readonly cancelled: Map<string, number>;
  readonly lane: LaneHandle;
  readonly timers: Map<string, () => void>;
  counter: number;
  authFailures: number;
  /**
   * R19: the latest `exp` of the proofs accepted in it, whole seconds, which its `token` timer closes it at; undefined
   * before its `open`. A proof that came after a later one (AppSync promises no order) never moves it earlier: the stage
   * run stg-mxsrrnb1-a03c87 (2026-12-18) lost a session renewed 5 s before, held to its old proof by a heartbeat sealed
   * just before the renewal and taken just after the one that carried the new proof.
   */
  holdsTo: number | undefined;
  /** When a proof was last accepted in it (the clock's `elapsed`), for the line that logs a refused one. */
  acceptedAt: number | undefined;
  /** The counter of the `bye` the session waits to act on, for the frames below it still on their way (BYE_SETTLE_MS). */
  byeAt: number | undefined;
  /** Once closed: why and when (the clock's `elapsed`), and the frames that came after logged, for those AppSync brings late. */
  closedFor: CloseReason | undefined;
  closedAt: number | undefined;
  afterClose: number;
  /** Its drops' lines, one a second for each reason (`count`). */
  readonly dropsLogged: Map<string, DropLine>;
  /** When a refused proof of this session was last logged, and how many were refused since: a line a second at most. */
  tokenRefusedLoggedAt: number | undefined;
  tokenRefusedSkipped: number;
  opened: boolean;
  subscribed: boolean;
  /** `inference` when the ring carried the mint's `spur` (CC6's R34, R36), else `console`; never changed. */
  readonly purpose: SessionPurpose;
  /** Whether the inference hook was told of this session's opening, so must be told of its close. */
  hooked: boolean;
  /**
   * What its page's newest `reads` named that this host knows and its role may have (fleet-readings R29): only these
   * add to its frames, as a website before them refuses a sample with a key it does not know whole.
   */
  reads: Reads;
  /** Whether its first `telemetry` frame is under way or sent (R8): then it is sent one a window. */
  framed: boolean;
  /** Its last `telemetry` frame, for R8's one more of the same window and its never twice. */
  last: LastFrame | undefined;
  /** Whether R8's one more frame was sent, and its `recent` (R10): each at most once a session. */
  againSent: boolean;
  recentSent: boolean;
  /**
   * The session's step log (upload-10mb-failure instrumentation, 2026-12-09), by the clock's `elapsed`: its ring
   * accepted, its `open` accepted, and its last authentic frame from the tab; and the frames read. Logged at its close,
   * so a close says how old the session was and how long the page had been silent.
   */
  readonly startedAt: number;
  openedAt: number | undefined;
  lastFrameAt: number | undefined;
  frames: number;
  /** When a refused frame of this session was last logged, and how many were refused since: a line a second at most. */
  refusedLoggedAt: number | undefined;
  refusedSkipped: number;
  /** Its newest sealed frames, for one the page says never came (relay-kept.ts); let go at its close. */
  readonly kept: KeptFrames;
  /** Its signed `hello` as published, and the copies of it sent after the first. */
  hello: string;
  helloRepeats: number;
  /** How AppSync answered what this session published, logged at its close (cloud-relay.md, Files and log events). */
  readonly told: PublishTotals;
}

/** What a session's last `telemetry` frame was built from: its observation's key and time, its take and its point. */
interface LastFrame {
  readonly key: string;
  /** The base-sample read it was built from: reads are numbered in the order they began, so a later one is newer. */
  readonly takeId: number;
  readonly at: number;
  readonly base: Sample;
  readonly start: number | undefined;
  readonly point: Point | undefined;
}

/** One read of the base sample (`HostMetrics.take`), begun at `begunAt` by the monotonic clock (R7, R8). */
interface Take {
  readonly id: number;
  readonly begunAt: number;
  readonly sample: Promise<Sample | undefined>;
}

/** What a session's frame may carry now: the reading, its point, and the grant it was read under. */
interface Readout {
  readonly reading: UsageReading;
  readonly point: Point | undefined;
  readonly grant: UsageGrant | null;
  readonly report: boolean;
  readonly held: boolean;
}

/** Whether two grants as read are the same in every part (R5). */
function sameGrant(a: UsageGrant | null, b: UsageGrant | null): boolean {
  if (a === null || b === null) return a === b;
  return a.hostId === b.hostId && a.report === b.report && a.held === b.held;
}

/** A session's publishes: the requests taken and their frames, those refused, the frames lost, and the slowest. */
interface PublishTotals {
  /** The requests sent and not answered yet. */
  unanswered: number;
  requests: number;
  accepted: number;
  refused: number;
  lost: number;
  slowestMs: number;
  lastAcceptedAt: number | undefined;
}

/**
 * A session's tag in the log: the first 12 hex digits of its id's sha256, so an open, its frames and its close, and a
 * close `replaced` and the session that replaced it, are told apart and matched, and the id itself is not written.
 */
export function sessionTag(sid: string): string {
  return createHash('sha256').update(sid).digest('hex').slice(0, SESSION_TAG_HEX);
}
const SESSION_TAG_HEX = 12;

/**
 * A run of 32 hex digits or more in a page's trace line: a session's id, or something as long, in either case. In
 * "old 0123456789abcdef0123456789abcdef ended" it matches the 32 digits; it rejects "0123456789abcdef0123456789abcde"
 * (31) and "ended".
 * https://regex101.com/?regex=%5B0-9a-fA-F%5D%7B32%2C%7D&flags=g&testString=old%200123456789abcdef0123456789abcdef%20ended
 */
const ID_RUN = /[0-9a-fA-F]{32,}/g;

/** A trace line with each such run written as its tag, so the log holds no session id the page named. */
function withoutIds(line: string): string {
  return line.replace(ID_RUN, (run) => `sid:${sessionTag(run.toLowerCase())}`);
}

/** The ms since `at`, or null where it never happened. */
function since(now: number, at: number | undefined): number | null {
  return at === undefined ? null : now - at;
}

type RoledRing = Ring & { readonly srol: Role };

/** CC5's R11 and R43: a grants entry for `cal` with the role `operator`, never one for the owner's `ocal`. */
function granted(own: { readonly grants: readonly Grant[]; readonly ocal: string }, cal: string): boolean {
  return cal !== own.ocal && own.grants.some((each) => each.cal === cal && each.role === 'operator');
}

/** A host frame's registered kind: every kind `HostFrame` names is registered, so a missing one is a defect. */
function hostKind(name: HostFrame['kind']): FrameKind {
  const kind = kindOf(name);
  if (kind === undefined) throw new Error(`the frame kind ${name} is not registered`);
  return kind;
}

/**
 * R19, R22, R25: what the open console sessions need of a window's memory reading. An owner's or an operator's session
 * that named `pressure` needs the managed reading; only an owner's session that named `programs` whose grant now holds
 * `report` and `held` needs the external program rows and names.
 */
export function wantedBy(
  readouts: readonly {
    readonly session: { readonly role: UsageRole; readonly reads: Reads };
    readonly readout: { readonly report: boolean; readonly held: boolean };
  }[],
): MemoryWanted {
  const owners = readouts.filter(({ session }) => session.role === 'owner');
  const programs = owners.filter(
    ({ session, readout }) => session.reads.has('programs') && readout.report && readout.held,
  );
  return {
    managedWanted: readouts.some(({ session }) => session.reads.has('pressure')) || programs.length > 0,
    programsWanted: programs.length > 0,
  };
}

/** Every session the host holds, on the doorbell's connection. */
export class HostSessions {
  readonly counts = new Map<DropReason, number>();
  /** The lines of drops with no session (a ring's, an end's), one a second for each key and reason (`count`). */
  private readonly dropsLogged = new Map<string, DropLine>();
  /** The `host_bye`s AppSync has not answered for yet. */
  private readonly byes = new Set<Promise<void>>();
  /** Whether the daemon is stopping: no session starts any more. */
  private stopping = false;
  private readonly sessions = new Map<string, Session>();
  private readonly seenJti = new Map<string, number>();
  private readonly seenSid = new Map<string, number>();
  private readonly rings = new Map<string, number[]>();
  /** CC5's R44: each ended `cal` and the time of its end; and the `iat` of the last end acted on for each. */
  private readonly marks = new Map<string, number>();
  private readonly lastEnd = new Map<string, number>();
  /** Fleet-readings R9: one strictly rising `at` for the host's observations. */
  private readonly observations = new Observations();
  /** R7, R8: the newest base sample's read, which a session's first frame shares where R7 lets it, and how many began. */
  private latest: Take | undefined;
  private takes = 0;
  /** What stops the sampler's window closes reaching here: set while a console session is open. */
  private unlisten: (() => void) | undefined;
  /** R23: the grant and the telemetry switch as the kept frames were last judged under. */
  private keptGrant: UsageGrant | null = null;
  private keptOn = false;

  constructor(private readonly deps: SessionsDeps) {}

  get size(): number {
    return this.sessions.size;
  }

  /** What a session closed for `reason` is told in its `host_bye`, or null when it is told nothing (CC5's R54). */
  static byeFor(reason: CloseReason): HostByeReason | null {
    return BYE_FOR[reason];
  }

  /**
   * A dropped ring, notice or frame: counted, and logged with its reason, its kind where it was read (`ring`, `end` or
   * a frame's) and its caller (PRINCIPLES §11; the web plan cloud-connect-live-channels.md A10, the lead's decision 1).
   */
  /**
   * A drop, counted and logged with its reason, kind and caller, and for a page's frame its session's tag and its counter,
   * which travel in the clear (the stage run stg-mxsuaig2-0c3319, S20); never the frame. Every drop is counted; its line
   * is written once a second for each session and reason (a ring's or an end's: each key and reason), with `skipped`.
   */
  private count(reason: DropReason, kind: string | null, cal: string | null, at?: DropAt | DropKey): void {
    this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1);
    const page = at !== undefined && 'session' in at ? at : undefined;
    const hostKey = at !== undefined && 'key' in at ? at.key : '';
    const skipped =
      page === undefined
        ? this.throttled(this.dropsLogged, `${hostKey} ${reason}`)
        : this.throttled(page.session.dropsLogged, reason);
    if (skipped === undefined) return;
    this.deps.logger.warn('cloud.frame_dropped', {
      reason,
      kind,
      cal,
      session: page === undefined ? undefined : sessionTag(page.session.sid),
      n: page?.n,
      skipped: skipped === 0 ? undefined : skipped,
    });
  }

  /**
   * One line a second for each key of `lines` (the review of relay-drops, I1: a page's frame replayed in a loop wrote a
   * warn line for each copy): undefined when this drop is only counted, else how many were since the key's last line.
   * The host's own table forgets keys a second old once it holds DROP_KEYS_HELD.
   */
  private throttled(lines: Map<string, DropLine>, key: string): number | undefined {
    const now = this.deps.clock.elapsed();
    const last = lines.get(key);
    if (last !== undefined && now - last.at < REFUSED_LOG_EVERY_MS) {
      last.skipped += 1;
      return undefined;
    }
    if (lines.size >= DROP_KEYS_HELD)
      [...lines].filter(([, each]) => now - each.at >= REFUSED_LOG_EVERY_MS).forEach(([each]) => lines.delete(each));
    lines.set(key, { at: now, skipped: 0 });
    return last?.skipped ?? 0;
  }

  /** Forgets seen ids past their time; true when the id was seen already, and remembers it. */
  private seen(table: Map<string, number>, id: string): boolean {
    const now = this.deps.clock.elapsed();
    [...table].filter(([, at]) => at <= now - SEEN_FOR_MS).forEach(([each]) => table.delete(each));
    if (table.has(id)) return true;
    table.set(id, now);
    return false;
  }

  /** At most six rings a minute acted on for one caller (R16). */
  private overRate(cal: string): boolean {
    const now = this.deps.clock.elapsed();
    const recent = (this.rings.get(cal) ?? []).filter((at) => at > now - MINUTE_MS);
    const over = recent.length >= RINGS_PER_MINUTE;
    this.rings.set(cal, over ? recent : [...recent, now]);
    return over;
  }

  /** A `ring` that passed R38, from the doorbell subscription (R16). */
  async ring(ring: Ring): Promise<void> {
    const drop = (reason: DropReason): void => {
      this.count(reason, 'ring', ring.cal, { key: `ring ${sessionTag(ring.sid)}` });
    };
    if (this.seen(this.seenJti, ring.jti)) {
      drop('repeated-jti');
      return;
    }
    if (this.seen(this.seenSid, ring.sid)) {
      drop('repeated-sid');
      return;
    }
    if (this.overRate(ring.cal)) {
      drop('ring-rate');
      return;
    }
    if (ring.srol !== 'owner' && ring.srol !== 'operator') {
      drop('role-unsupported');
      return;
    }
    const roled: RoledRing = { ...ring, srol: ring.srol };
    if (noticeIat(ring) <= (this.lastEnd.get(ring.cal) ?? Number.NEGATIVE_INFINITY)) {
      drop('before-end');
      return;
    }
    const why = this.refusal(roled) === undefined ? undefined : await this.refusalAfterRenewal(roled);
    if (why !== undefined) {
      drop(why);
      return;
    }
    // The daemon stops, and its sessions have been told: one started now would not be (live-resilience R25).
    if (this.stopping) {
      drop('stopping');
      return;
    }
    const perCaller = [...this.sessions.values()].filter((each) => each.cal === ring.cal).length;
    // The eighth session is the owner's (R16).
    const room = roled.srol === 'owner' ? MAX_SESSIONS : MAX_SESSIONS - 1;
    if (this.sessions.size >= room || perCaller >= MAX_PER_CALLER) {
      this.busy(roled);
      return;
    }
    await this.start(roled);
  }

  /** CC5's R11, R43, R44, R45: why a ring may not be acted on with what the host holds now, or undefined. */
  private refusal(ring: RoledRing): DropReason | undefined {
    const own = this.deps.own();
    if (this.marks.has(ring.cal)) return 'cal-ended';
    if (ring.srol === 'owner') return ring.cal === own.ocal ? undefined : 'owner-not-ocal';
    if (!this.deps.sharing()) return 'sharing-off';
    if (ring.cal === own.ocal) return 'operator-is-owner';
    if (this.deps.clock.elapsed() - own.grantsAt > GRANTS_FRESH_MS) return 'grants-stale';
    return granted(own, ring.cal) ? undefined : 'role-not-granted';
  }

  /** One renewal, where a renewal could change the answer, and the ring decided on what it brought. */
  private async refusalAfterRenewal(ring: RoledRing): Promise<DropReason | undefined> {
    const first = this.refusal(ring);
    if (first === 'sharing-off' || first === 'operator-is-owner') return first;
    if (!(await this.deps.renewForGrants())) return first;
    return this.refusal(ring);
  }

  /**
   * A token answer the host asked for at `askedAt` arrived (R11, R44): the sessions of every `cal` it no longer lists
   * are closed and marked, and a mark older than the answer goes for a `cal` it names. `askedAt` and the marks are wall
   * clock, since a mark is also an `end`'s signed `iat` (R44); every duration here is on the monotonic clock.
   */
  renewed(askedAt: number): void {
    const own = this.deps.own();
    const names = (cal: string): boolean => cal === own.ocal || granted(own, cal);
    [...this.marks].filter(([cal, at]) => at < askedAt && names(cal)).forEach(([cal]) => this.marks.delete(cal));
    [...this.sessions.values()]
      .filter((each) => each.role === 'operator' && !granted(own, each.cal))
      .forEach((each) => {
        this.marks.set(each.cal, askedAt);
        // As after an `end` of the `cal`: a ring signed at or before the closure is never acted on (R44).
        this.ended(each.cal, Math.floor(askedAt / MS_PER_SECOND));
        this.close(each, 'revoked');
      });
  }

  /** The latest moment, in seconds, at or before which a ring for `cal` is never acted on (R44). */
  private ended(cal: string, iat: number): void {
    this.lastEnd.set(cal, Math.max(iat, this.lastEnd.get(cal) ?? Number.NEGATIVE_INFINITY));
  }

  /** CC5's R13: `asha --cloud sharing off` closes every session that is not the owner's. */
  closeShared(): void {
    [...this.sessions.values()]
      .filter((each) => each.role !== 'owner')
      .forEach((each) => {
        this.close(each, 'sharing-off');
      });
  }

  private channels(sid: string): { readonly inChannel: string; readonly outChannel: string } {
    const { acct, hst } = this.deps.own();
    return { inChannel: `/in/${acct}/${hst}/${sid}`, outChannel: `/out/${acct}/${hst}/${sid}` };
  }

  /** No slot: a `hello` signed `busy`, on a lane of its own that leaves once it is sent. */
  private busy(ring: RoledRing): void {
    const { outChannel } = this.channels(ring.sid);
    const own = this.deps.own();
    const key = this.deps.newKey();
    const hello = signHello(this.deps.identity, {
      stage: own.stage,
      status: 'busy',
      role: ring.srol,
      acct: own.acct,
      hst: own.hst,
      sid: ring.sid,
      cal: ring.cal,
      tabKey: ring.tpk,
      hostKey: key.publicKey,
    });
    const lane = this.deps.lane({
      channel: outChannel,
      token: this.deps.hostToken,
      stop: () => undefined,
    });
    lane.enqueue(HELLO_KIND, JSON.stringify(hello.event));
    this.deps.clock.schedule(() => {
      lane.remove();
    }, OPEN_WAIT_MS);
  }

  private async start(ring: RoledRing): Promise<void> {
    const own = this.deps.own();
    const { inChannel, outChannel } = this.channels(ring.sid);
    const key = this.deps.newKey();
    const hello = signHello(this.deps.identity, {
      stage: own.stage,
      status: 'ok',
      role: ring.srol,
      acct: own.acct,
      hst: own.hst,
      sid: ring.sid,
      cal: ring.cal,
      tabKey: ring.tpk,
      hostKey: key.publicKey,
    });
    const keys = directionKeys(key.secretWith(ring.tpk), hello.transcript);
    const lane = this.deps.lane({
      channel: outChannel,
      token: this.deps.hostToken,
      stop: (code) => {
        // A sid is acted on once (R16), so the session under it is this one.
        const held = this.sessions.get(ring.sid);
        if (held !== undefined) this.stopped(held, code);
      },
      asked: () => {
        session.told.unanswered += 1;
      },
      settled: (events) => {
        this.settled(session, events);
      },
      answered: (report) => {
        this.published(session, report);
      },
    });
    const purposeOf: SessionPurpose = ring.spur ?? 'console';
    const session: Session = {
      sid: ring.sid,
      cal: ring.cal,
      role: ring.srol,
      inChannel,
      outChannel,
      keys,
      window: new ReplayWindow(),
      cancelled: new Map(),
      hold: new RateHold<Numbered>({
        now: () => this.deps.clock.now(),
        schedule: this.deps.clock.schedule,
        rates: new KindRates(RECEIVE_TOLERANCE),
        silenceMs: HEARTBEAT_SILENCE_MS,
        last: 'bye',
        // A request's pieces and its cancel name it: none may overtake a held `inf_req` (review M1).
        together: [['inf_req', 'inf_part', 'inf_cancel']],
        keep: keepWaiting,
        restore: (item) => restoreWaiting(item, purposeOf),
        deliver: ({ frame, n }) => {
          if (!this.cancelledFirst(session, frame, n)) this.act(session, frame, n);
          this.byeSettled(session);
        },
        flooded: (kind, limit) => {
          this.deps.logger.warn('cloud.frames_flooded', { kind: kind.kind, limit, cal: ring.cal });
          this.close(session, 'flooded');
        },
        failed: (kind, error) => {
          this.deps.logger.error('cloud.frame_failed', { kind: kind.kind, cal: ring.cal, error });
          this.close(session, 'frame-failed');
        },
        held: ({ n }, kind, waiting) => {
          this.deps.logger.info('cloud.frame_held', {
            cal: ring.cal,
            session: sessionTag(ring.sid),
            kind: kind.kind,
            n,
            waiting,
          });
        },
      }),
      lane,
      timers: new Map(),
      counter: 0,
      authFailures: 0,
      holdsTo: undefined,
      acceptedAt: undefined,
      byeAt: undefined,
      closedFor: undefined,
      closedAt: undefined,
      afterClose: 0,
      dropsLogged: new Map(),
      tokenRefusedLoggedAt: undefined,
      tokenRefusedSkipped: 0,
      opened: false,
      reads: new Set(),
      framed: false,
      last: undefined,
      againSent: false,
      recentSent: false,
      subscribed: false,
      purpose: purposeOf,
      hooked: false,
      startedAt: this.deps.clock.elapsed(),
      openedAt: undefined,
      lastFrameAt: undefined,
      frames: 0,
      refusedLoggedAt: undefined,
      refusedSkipped: 0,
      kept: new KeptFrames(),
      hello: '',
      helloRepeats: 0,
      told: { unanswered: 0, requests: 0, accepted: 0, refused: 0, lost: 0, slowestMs: 0, lastAcceptedAt: undefined },
    };
    this.sessions.set(ring.sid, session);
    this.deps.changed(this.sessions.size);
    const current = session;
    const subscribed = await this.deps.subscribe(inChannel, (event) => {
      this.receive(current, event);
    });
    if (this.sessions.get(ring.sid) !== current) {
      // Closed while the subscribe was pending, so close() could not leave the channel: leave it now (R17, R13).
      if (subscribed.ok) this.deps.unsubscribe(inChannel);
      return;
    }
    if (!subscribed.ok) {
      // Never tried again (R52): the tab starts a new session.
      this.count('subscribe-refused', 'ring', ring.cal, { key: `ring ${sessionTag(ring.sid)}` });
      this.close(current, 'closed');
      return;
    }
    current.subscribed = true;
    const event = JSON.stringify(hello.event);
    current.hello = event;
    lane.enqueue(HELLO_KIND, event);
    this.timer(current, 'open', OPEN_WAIT_MS, () => {
      this.close(current, 'no-open');
    });
  }

  private cancel(session: Session, name: string): void {
    session.timers.get(name)?.();
    session.timers.delete(name);
  }

  /**
   * AppSync answered for these events of the session's: its `hello` is published again, the same bytes, once
   * HELLO_AGAIN_MS pass with nothing of its tab's come (live-resilience R16), and a frame its page named meanwhile at once.
   * Nothing is sent twice while its first copy waits for an answer, which took AppSync up to 6 s on Beta (2026-12-11).
   */
  private settled(session: Session, events: readonly string[]): void {
    if (this.sessions.get(session.sid) !== session) return;
    session.kept.settle(events).forEach((n) => session.lane.enqueue(REPEAT_KIND, session.kept.again(n)));
    if (!events.includes(session.hello) || session.frames > 0 || session.helloRepeats >= HELLO_REPEATS) return;
    this.timer(session, 'hello', HELLO_AGAIN_MS, () => {
      session.helloRepeats += 1;
      const { cal, helloRepeats: repeat } = session;
      const sinceRingMs = this.deps.clock.elapsed() - session.startedAt;
      this.deps.logger.info('cloud.hello_repeated', { cal, session: sessionTag(session.sid), repeat, sinceRingMs });
      session.lane.enqueue(HELLO_KIND, session.hello);
    });
  }

  private timer(session: Session, name: string, ms: number, run: () => void): void {
    session.timers.get(name)?.();
    session.timers.set(
      name,
      this.deps.clock.schedule(() => {
        session.timers.delete(name);
        if (this.sessions.get(session.sid) === session) run();
      }, ms),
    );
  }

  private stopped(session: Session, code: RefusalCode | 'queue_full'): void {
    this.deps.logger.warn('cloud.session_publish_stopped', {
      cal: session.cal,
      session: sessionTag(session.sid),
      code,
    });
    if (code === 'capped') {
      this.close(session, 'publish-capped');
      this.deps.publishCapped();
      return;
    }
    this.close(session, 'publish-refused');
  }

  /**
   * How AppSync answered one publish of the session's: counted for its close; its `hello`'s acceptance logged, and
   * every refusal, with whether its frames are lost. An answer that names fewer events than were sent is `partial`:
   * nothing sends the others again.
   */
  private published(session: Session, report: PublishReport): void {
    const { told, cal } = session;
    const tag = sessionTag(session.sid);
    const { kinds, accepted, attempt, ms } = report;
    const now = this.deps.clock.elapsed();
    const partial = report.code === null && accepted < kinds.length;
    told.unanswered -= 1;
    told.slowestMs = Math.max(told.slowestMs, ms);
    told.accepted += accepted;
    if (accepted > 0) told.lastAcceptedAt = now;
    if (report.code === null) told.requests += 1;
    else told.refused += 1;
    if (partial || report.dropped) told.lost += kinds.length - accepted;
    if (partial || report.code !== null) {
      const code = report.code ?? 'partial';
      const dropped = partial || report.dropped;
      this.deps.logger.warn('cloud.publish_failed', { cal, session: tag, kinds, accepted, code, attempt, ms, dropped });
      return;
    }
    if (kinds.includes(HELLO_KIND.kind)) {
      const sinceRingMs = now - session.startedAt;
      this.deps.logger.info('cloud.hello_published', { cal, session: tag, attempt, ms, sinceRingMs });
    }
  }

  /** One event on a session's `in` (R12, R20). */
  private receive(session: Session, event: unknown): void {
    if (this.sessions.get(session.sid) !== session) {
      this.cameAfterClose(session, event);
      return;
    }
    const envelope = readEnvelope(event);
    if (envelope === undefined) {
      this.count('bad-frame', null, session.cal, { session });
      return;
    }
    const at = { session, n: envelope.counter };
    if (session.window.check(envelope.counter) !== 'fresh') {
      this.count('replayed', null, session.cal, at);
      return;
    }
    const plain = openEnvelope(session.keys.tabToHost, session.inChannel, envelope);
    if (plain === undefined) {
      this.count('auth-failed', null, session.cal, at);
      session.authFailures += 1;
      if (session.authFailures >= AUTH_FAILURES_TO_END) this.close(session, 'auth-failures');
      return;
    }
    if (session.byeAt !== undefined && envelope.counter > session.byeAt) {
      // The page seals nothing after its bye: one above it is not acted on.
      this.count('after-bye', null, session.cal, at);
      return;
    }
    const read = readTabFrame(plain, session.purpose);
    // One sent before the open is accepted is not acted on, so its counter stays free: its page sends the same bytes
    // again when its open was lost and came second (live-resilience R17, R20), and that copy is the one acted on.
    const early = !session.opened && read.ok && read.kind.kind !== 'open' && read.kind.kind !== 'bye';
    if (!early) session.window.accept(envelope.counter);
    session.lastFrameAt = this.deps.clock.elapsed();
    session.frames += 1;
    // Sealed under the session's key: this page has the hello, whatever becomes of its frame.
    this.cancel(session, 'hello');
    if (!read.ok) {
      this.refused(session, read.why, envelope.counter);
      return;
    }
    if (!read.kind.roles?.includes(session.role)) {
      this.count('role-may-not-send', read.kind.kind, session.cal, at);
      return;
    }
    if (early) {
      // Before the open is accepted nothing else is acted on, so nothing else is held (review L2).
      this.count('before-open', read.kind.kind, session.cal, at);
      return;
    }
    // A request still waiting for its turn when its cancel arrives is never made: the page no longer wants it.
    if (read.frame.kind === 'api_cancel') this.withdraw(session, read.frame.id, envelope.counter);
    // Over its kind's rate it waits its turn, never dropped: past the seal and the window it is authentic (R20).
    session.hold.take(read.kind, {
      frame: read.frame,
      n: envelope.counter,
      ...(read.frame.kind === 'api_req' ? { plain } : {}),
    });
    this.byeSettled(session);
  }

  /**
   * A `bye` (the page's last word) is acted on once every frame sealed below it has come and been handed on, or
   * BYE_SETTLE_MS after it came: AppSync promises no order, so one the page sent before it may come after it.
   */
  private bye(session: Session, n: number): void {
    if (session.byeAt !== undefined) {
      // A second bye while the first waits, lower than it (one higher was dropped after-bye): the page's own pre-sealed
      // one. The first's wait and counter stand (the review of relay-bye, M1).
      this.count('bad-frame', 'bye', session.cal, { session, n });
      return;
    }
    const missing = session.window.missingBelow(n);
    if (missing.length === 0 && session.hold.size === 0) {
      this.close(session, 'bye');
      return;
    }
    session.byeAt = n;
    this.deps.logger.info('cloud.bye_waiting', {
      cal: session.cal,
      session: sessionTag(session.sid),
      n,
      missing,
      waitMs: BYE_SETTLE_MS,
    });
    this.timer(session, 'bye', BYE_SETTLE_MS, () => {
      this.close(session, 'bye');
    });
  }

  /** The session's `bye` is waiting and nothing below it is missing or held any more: it is acted on now. */
  private byeSettled(session: Session): void {
    if (session.byeAt === undefined || this.sessions.get(session.sid) !== session) return;
    if (session.hold.size === 0 && session.window.missingBelow(session.byeAt).length === 0) this.close(session, 'bye');
  }

  /**
   * An event on the `in` of a session already closed, which AppSync brought late: logged with its counter, which travels
   * in the clear, and its kind once it opens under the session's key and reads as a frame (else null, never the page's
   * own word), never its contents; the first AFTER_CLOSE_LINES for a session, the rest counted `after-close`.
   */
  private cameAfterClose(session: Session, event: unknown): void {
    session.afterClose += 1;
    if (session.afterClose > AFTER_CLOSE_LINES) {
      this.count('after-close', null, session.cal, { session });
      return;
    }
    const envelope = readEnvelope(event);
    const plain =
      envelope === undefined ? undefined : openEnvelope(session.keys.tabToHost, session.inChannel, envelope);
    const read = plain === undefined ? undefined : readTabFrame(plain, session.purpose);
    this.deps.logger.info('cloud.frame_after_close', {
      cal: session.cal,
      session: sessionTag(session.sid),
      kind: read?.ok === true ? read.kind.kind : null,
      n: envelope === undefined ? null : envelope.counter,
      reason: session.closedFor ?? null,
      closedAgoMs: session.closedAt === undefined ? null : this.deps.clock.elapsed() - session.closedAt,
    });
  }

  /**
   * A frame the reader refused: counted every time, and logged with its reason at most once a second for the session, with
   * `skipped`, how many were refused since the last line (0 when none), so a page that sends them in a flood fills no log
   * (the review of T3, M2). The kind is never logged: it is the page's own word. This bounds the lines of check 4 alone;
   * the other drops (`count`) still log one line each.
   */
  private refused(session: Session, why: TabFrameProblem, n: number): void {
    this.counts.set('bad-frame', (this.counts.get('bad-frame') ?? 0) + 1);
    const now = this.deps.clock.elapsed();
    if (session.refusedLoggedAt !== undefined && now - session.refusedLoggedAt < REFUSED_LOG_EVERY_MS) {
      session.refusedSkipped += 1;
      return;
    }
    const skipped = session.refusedSkipped;
    session.refusedLoggedAt = now;
    session.refusedSkipped = 0;
    this.deps.logger.warn('cloud.frame_dropped', {
      reason: 'bad-frame',
      kind: null,
      cal: session.cal,
      session: sessionTag(session.sid),
      n,
      why,
      skipped,
    });
  }

  /**
   * An `api_cancel` named `id` came with counter `cancel`: each `api_req` of that id still waiting for its turn, sent
   * before the cancel, is taken out of the hold and logged stale. One sent after it (a counter above the cancel's, which
   * AppSync may bring first) is another call of the same id and stays. The cancel itself goes on, for a request already
   * handed on is the sink's to end.
   */
  private withdraw(session: Session, id: string, cancel: number): void {
    session.hold
      .drop(({ frame, n }) => frame.kind === 'api_req' && frame.request.id === id && n < cancel)
      .forEach(({ n }) => {
        this.stale(session, 'api_req', n, cancel);
      });
  }

  /** A request logged stale: its kind and two counters, which travel in the clear, and the caller's id and the session's tag. */
  private stale(session: Session, kind: TabFrame['kind'], n: number, newest: number): void {
    this.deps.logger.info('cloud.frame_stale', { cal: session.cal, session: sessionTag(session.sid), kind, n, newest });
  }

  /**
   * AppSync promises no order, so a cancel can come before the request it ends, which would then run with nobody waiting
   * for it: whether this is such a request. It is logged and not acted on; the page waits for no answer to it.
   */
  private cancelledFirst(session: Session, frame: TabFrame, n: number): boolean {
    const named = cancellable(frame);
    if (named === undefined) return false;
    const { cancelled } = session;
    if (named.cancel) {
      cancelled.set(named.key, n);
      // Any request older than the window's width is refused as too old, so no older cancel is needed.
      for (const [key, at] of cancelled) if (at <= n - REPLAY_WINDOW) cancelled.delete(key);
      return false;
    }
    const newest = cancelled.get(named.key);
    if (newest === undefined || newest < n) return false;
    this.stale(session, frame.kind, n, newest);
    return true;
  }

  private act(session: Session, frame: TabFrame, n: number): void {
    if (frame.kind === 'bye') {
      this.bye(session, n);
      return;
    }
    if (frame.kind !== 'open' && frame.kind !== 'heartbeat') {
      this.actUntokened(session, frame, n);
      return;
    }
    if (frame.kind === 'open' && session.opened) {
      this.count('bad-frame', frame.kind, session.cal, { session, n });
      return;
    }
    if (frame.kind === 'heartbeat' && !session.opened) {
      this.count('before-open', frame.kind, session.cal, { session, n });
      return;
    }
    const exp = this.acceptToken(session, frame.kind, frame.token, n);
    if (exp === undefined) return;
    if (session.purpose === 'console') this.deps.channels?.heard(session.sid);
    if (frame.kind === 'heartbeat') {
      this.answerHeartbeat(session, n, exp);
      return;
    }
    this.markOpened(session, frame.replaces);
    this.cancel(session, 'open');
    if (frame.replaces !== undefined) this.replace(session, frame.replaces);
    if (session.purpose === 'inference') {
      this.openInference(session);
      return;
    }
    this.send(session, {
      kind: 'caps',
      caps: { telemetry: this.deps.telemetry(), ...this.deps.caps() },
    });
    this.openTelemetry(session);
    this.deps.channels?.opened({
      sid: session.sid,
      cal: session.cal,
      role: session.role,
      send: (sent) => this.sessions.get(session.sid) === session && this.send(session, sent),
      waiting: (kind) => session.lane.waiting(kind),
      reads: () => session.reads,
    });
  }

  /**
   * The kinds that carry no token. An `app_req` and an `up_s3` have a branch of their own, here with the
   * channel relay's kinds, so they never reach the token check, where only `open` and `heartbeat` go
   * (docs/plans/archive/applications.md, build notes).
   */
  private actUntokened(
    session: Session,
    frame: Exclude<TabFrame, { readonly kind: 'open' | 'heartbeat' | 'bye' }>,
    n: number,
  ): void {
    if (
      frame.kind === 'ch_action' ||
      frame.kind === 'ch_ack' ||
      frame.kind === 'file_req' ||
      frame.kind === 'app_req' ||
      frame.kind === 'up_s3'
    ) {
      if (!session.opened) {
        this.count('before-open', frame.kind, session.cal, { session, n });
        return;
      }
      const { channels } = this.deps;
      if (channels === undefined) {
        this.count('no-channels', frame.kind, session.cal, { session, n });
        return;
      }
      channels.heard(session.sid);
      channels.frame(session.sid, frame, n);
      return;
    }
    if (frame.kind === 'api_req' || frame.kind === 'api_cancel') {
      this.actApi(session, frame, n);
      return;
    }
    if (frame.kind === 'inf_req' || frame.kind === 'inf_part' || frame.kind === 'inf_cancel') {
      this.actInference(session, frame, n);
      return;
    }
    if (frame.kind === 'reads') {
      this.actReads(session, frame.sample);
      return;
    }
    if (frame.kind === 'again') {
      this.actAgain(session, frame);
      return;
    }
    this.actTrace(session, frame);
  }

  /**
   * An application's API call or its cancel (the Part 2 list S1), of its exact form and its role checked, at its turn in
   * the session's hold: handed to the sink with the session as it is. Counted and dropped with no sink.
   */
  private actApi(
    session: Session,
    frame: Extract<TabFrame, { readonly kind: 'api_req' | 'api_cancel' }>,
    n: number,
  ): void {
    if (!session.opened) {
      this.count('before-open', frame.kind, session.cal, { session, n });
      return;
    }
    const { api } = this.deps;
    if (api === undefined) {
      this.count('no-api', frame.kind, session.cal, { session, n });
      return;
    }
    this.deps.channels?.heard(session.sid);
    if (frame.kind === 'api_cancel') api.cancel(session.sid, frame.id);
    else api.request({ sid: session.sid, role: session.role, cal: session.cal }, frame.request);
  }

  /**
   * The page says frames of this session's never came (live-resilience R18): those still kept are published again as
   * they were, the ones it names first and then those after the last it has, at most five for one asking. A counter
   * never sealed or no longer kept is refused and logged; nothing here closes the session.
   */
  private actAgain(session: Session, frame: Extract<TabFrame, { readonly kind: 'again' }>): void {
    const { cal, kept } = session;
    const { missing, after } = frame;
    const tag = sessionTag(session.sid);
    const named = missing.map((n) => [n, kept.name(n)] as const);
    const of = (state: 'now' | 'waiting' | 'refused'): number[] =>
      named.filter(([, each]) => each === state).map(([n]) => n);
    const refused = of('refused');
    if (refused.length > 0) {
      const { oldest, newest } = kept.span;
      this.deps.logger.warn('cloud.repeat_refused', { cal, session: tag, refused, oldest, newest });
    }
    const now = of('now');
    const later = after === null ? [] : kept.after(after).filter((n) => !now.includes(n));
    const repeated = [...now, ...later].slice(0, AGAIN_MOST);
    repeated.forEach((n) => session.lane.enqueue(REPEAT_KIND, kept.again(n)));
    const waiting = of('waiting');
    this.deps.logger.info('cloud.frames_repeated', { cal, session: tag, missing, after, repeated, waiting });
  }

  /**
   * The page's own account of its steps: logged whole but for any session id it names, written as its tag, and acted on
   * in nothing (upload-10mb-failure instrumentation).
   */
  private actTrace(session: Session, frame: Extract<TabFrame, { readonly kind: 'trace' }>): void {
    this.deps.logger.info('cloud.page_trace', {
      cal: session.cal,
      session: sessionTag(session.sid),
      about: frame.about,
      lines: frame.lines.map(withoutIds),
      ageMs: this.deps.clock.elapsed() - session.startedAt,
    });
  }

  /**
   * An accepted heartbeat: answered, and the answer logged with whether the lane took it, its counter, its proof's `exp`
   * and the `exp` the session is now held to, so a proof that did not move the session's end is seen.
   */
  private answerHeartbeat(session: Session, n: number, exp: number): void {
    const queued = this.send(session, { kind: 'heartbeat_ack' });
    this.deps.logger.info('cloud.heartbeat_answered', {
      cal: session.cal,
      session: sessionTag(session.sid),
      n,
      exp,
      holdsTo: session.holdsTo,
      queued,
      ageMs: this.deps.clock.elapsed() - session.startedAt,
    });
  }

  /** The `open` accepted: the session marked open, and logged with the session it replaces, if any. */
  private markOpened(session: Session, replaces: string | undefined): void {
    session.opened = true;
    session.openedAt = this.deps.clock.elapsed();
    this.deps.logger.info('cloud.session_opened', {
      cal: session.cal,
      session: sessionTag(session.sid),
      role: session.role,
      purpose: session.purpose,
      replaces: replaces === undefined ? null : sessionTag(replaces),
      ringToOpenMs: session.openedAt - session.startedAt,
    });
  }

  /**
   * A page's `reads` (cloud-relay.md, Telemetry), acted on only once its open was accepted (the check where it was
   * read); the newest word stands.
   */
  private actReads(session: Session, sample: readonly string[]): void {
    const before = session.reads;
    session.reads = readsOf(sample, session.role);
    // R23: a session that stops naming `programs` or `pressure` loses what it kept of them, so its frames are let go.
    if (
      (before.has('programs') && !session.reads.has('programs')) ||
      (before.has('pressure') && !session.reads.has('pressure'))
    )
      session.kept.letGo(READING_FRAMES);
    // Fleet-readings R8: how long the page took, which FIRST_FRAME_WAIT_MS is to cover (A29).
    const afterOpenMs = since(this.deps.clock.elapsed(), session.openedAt);
    this.deps.logger.info('cloud.session_reads', {
      sample: [...sample],
      cal: session.cal,
      session: sessionTag(session.sid),
      afterOpenMs,
    });
    if (session.purpose !== 'console' || !this.deps.telemetry()) return;
    if (!session.framed) {
      this.firstFrame(session);
      return;
    }
    // R10: the recent minutes, where the page names them after its first frame. R8's one exception (review M1): a name
    // that adds to the frame is sent at once, one more frame of the same window, at most once.
    if (session.reads.has('recent')) this.whenDone(this.sendRecent(session));
    const added = [...session.reads].some((name) => NAMES_AGAIN.includes(name) && !before.has(name));
    if (added && !session.againSent) {
      session.againSent = true;
      this.whenDone(this.sendAgain(session));
    }
  }

  /** Read only in an inference session (CC6's R36); acted on only once its `open` was accepted with inference on. */
  private actInference(session: Session, frame: InferenceTabFrame, n: number): void {
    if (session.hooked) this.deps.inference?.frame(session.sid, frame);
    else this.count(session.opened ? 'bad-frame' : 'before-open', frame.kind, session.cal, { session, n });
  }

  /** CC6's R36, R38: an inference session's `inf_state`, then the hook told, or the session closed while off. */
  private openInference(session: Session): void {
    // Only the owner's sessions may use the server's models (the plan's Out of scope): an operator's reads as off.
    const state = session.role === 'owner' ? (this.deps.inference?.state() ?? INFERENCE_OFF) : INFERENCE_OFF;
    this.send(session, { kind: 'inf_state', on: state.on, models: state.models, max: state.max });
    if (!state.on || this.deps.inference === undefined) {
      this.timer(session, 'inference-off', INFERENCE_OFF_CLOSE_MS, () => {
        this.close(session, 'inference-off');
      });
      return;
    }
    session.hooked = true;
    this.deps.inference.opened({
      sid: session.sid,
      cal: session.cal,
      send: (sent) => this.sessions.get(session.sid) === session && this.send(session, sent),
    });
  }

  /** `asha --cloud inference off` (CC6's R38): every inference session closed, the console's left open. */
  closeInference(): void {
    [...this.sessions.values()]
      .filter((each) => each.purpose === 'inference')
      .forEach((each) => {
        this.close(each, 'inference-off');
      });
  }

  /**
   * R19: a proof for this session, unexpired; the session is held to the latest `exp` of those accepted and to the next
   * heartbeat. Its `exp`, or undefined when it was refused, which is counted and logged with the `exp` it claims and the
   * one the session is held to, never the proof.
   */
  private acceptToken(session: Session, kind: string, token: string, n: number): number | undefined {
    const own = this.deps.own();
    const checked = checkTabToken(
      token,
      own.keys,
      { ...own, sid: session.sid, cal: session.cal },
      this.deps.clock.now(),
    );
    if ('problem' in checked) {
      this.count('bad-token', kind, session.cal, { session, n });
      this.tokenRefused(session, kind, n, checked.problem, token);
      return undefined;
    }
    session.acceptedAt = this.deps.clock.elapsed();
    if (session.holdsTo === undefined || checked.exp > session.holdsTo) {
      session.holdsTo = checked.exp;
      this.timer(session, 'token', Math.max(0, checked.exp * MS_PER_SECOND - this.deps.clock.now()), () => {
        this.close(session, 'token-expired');
      });
    }
    this.timer(session, 'heartbeat', HEARTBEAT_SILENCE_MS, () => {
      this.close(session, 'heartbeat-silence');
    });
    return checked.exp;
  }

  /**
   * A refused proof logged with the `exp` it claims (read unchecked, for the log alone: it never moves the session's end),
   * the `exp` the session is held to and the time since one was accepted, never the proof; at most a line a second for
   * the session, with `skipped`, how many were refused since the last line (the review of relay-log, M4).
   */
  private tokenRefused(session: Session, kind: string, n: number, problem: string, token: string): void {
    const now = this.deps.clock.elapsed();
    if (session.tokenRefusedLoggedAt !== undefined && now - session.tokenRefusedLoggedAt < REFUSED_LOG_EVERY_MS) {
      session.tokenRefusedSkipped += 1;
      return;
    }
    const skipped = session.tokenRefusedSkipped;
    session.tokenRefusedLoggedAt = now;
    session.tokenRefusedSkipped = 0;
    const acceptedAgoMs = session.acceptedAt === undefined ? null : now - session.acceptedAt;
    this.deps.logger.warn('cloud.token_refused', {
      cal: session.cal,
      session: sessionTag(session.sid),
      kind,
      n,
      problem,
      exp: claimedExp(token),
      holdsTo: session.holdsTo ?? null,
      acceptedAgoMs,
      skipped,
    });
  }

  /**
   * `open` names the session it takes the place of: closed when it is open and the same caller's (R19). "Open" is the
   * lead's reading (web ba7c7b1, CC2 R19): its `open` accepted, not closed and not expired; one still ringing is kept.
   */
  private replace(session: Session, sid: string): void {
    const replaced = this.sessions.get(sid);
    if (replaced !== undefined && replaced !== session && replaced.opened && replaced.cal === session.cal)
      this.close(replaced, 'replaced', session);
  }

  /**
   * Fleet-readings R7, R8: a console session's `open` accepted. The sampler is told, its window closes are listened to,
   * and with telemetry on its first frame waits FIRST_FRAME_WAIT_MS for its page's `reads`.
   */
  private openTelemetry(session: Session): void {
    const { usage } = this.deps;
    usage?.opened(session.sid, session.role);
    if (usage !== undefined && this.unlisten === undefined) {
      const windows = usage.onWindow(() => {
        this.windowClosed();
      });
      const releases = usage.onRelease((cause) => {
        this.released(cause);
      });
      // What the kept frames are judged against from here on: the grant and the switch as they are now.
      this.keptGrant = usage.lastGrant();
      this.keptOn = this.deps.telemetry();
      this.unlisten = () => {
        windows();
        releases();
      };
    }
    if (!this.deps.telemetry()) return;
    this.timer(session, 'first', FIRST_FRAME_WAIT_MS, () => {
      this.firstFrame(session);
    });
  }

  /** A frame the writer refuses is a defect: logged, never an unhandled rejection, and the next window's still sent. */
  private whenDone(sending: Promise<void>): void {
    sending.catch((error: unknown) => {
      this.deps.logger.error('cloud.sample_send_failed', { error });
    });
  }

  /** R8: the session's first frame, at the first of its `reads`, its wait and a window's close; once. */
  private firstFrame(session: Session): void {
    if (session.framed || !this.deps.telemetry()) return;
    session.framed = true;
    this.cancel(session, 'first');
    this.whenDone(this.sendFirst(session));
  }

  private async sendFirst(session: Session): Promise<void> {
    const readout = await this.readout(session);
    const { take, base } = await this.shared(session, readout.held);
    if (this.sessions.get(session.sid) !== session || base === undefined || !this.deps.telemetry()) return;
    // A window's close sent its frame meanwhile: this one, read earlier, would follow it with an older window.
    if (session.last !== undefined) return;
    const now = this.fresh(readout);
    this.sendRecentWith(session, now, base);
    this.sendTelemetry(session, base, take, now, this.deps.usage?.lastMemory());
  }

  /**
   * R23: every kept `telemetry` and `recent` frame of every session is let go at a grant change (a grant read that
   * differs from the one the kept frames were judged under), at telemetry turned off, and at the state leaving pressured,
   * so an `again` naming one republishes nothing.
   */
  private released(cause: ReleaseCause): void {
    const grant = this.deps.usage?.lastGrant() ?? null;
    const on = this.deps.telemetry();
    const changed = cause === 'recovered' || !sameGrant(grant, this.keptGrant) || (this.keptOn && !on);
    this.keptGrant = grant;
    this.keptOn = on;
    if (changed) for (const each of this.sessions.values()) each.kept.letGo(READING_FRAMES);
  }

  /**
   * R7: the newest read of the base sample where this session may share it (any under text 5; under text 3 or 4 only one
   * begun at or after its `open`), begun at most one window before its open and read whole; else a fresh one, which
   * later first frames may share in turn. No session's frame carries a base sample older than the windows it is sent.
   */
  private async shared(session: Session, held: boolean): Promise<{ take: Take; base: Sample | undefined }> {
    const { latest } = this;
    const opened = session.openedAt;
    if (opened === undefined) throw new Error('a console session was sent a frame before its open');
    const shareHeld = held && session.role === 'owner';
    if (
      latest !== undefined &&
      opened - latest.begunAt <= WINDOW_MS &&
      mayShareTake(shareHeld, latest.begunAt, opened)
    ) {
      const base = await latest.sample;
      if (base !== undefined) return { take: latest, base };
    }
    const take = this.take();
    return { take, base: await take.sample };
  }

  private take(): Take {
    this.takes += 1;
    const take: Take = { id: this.takes, begunAt: this.deps.clock.elapsed(), sample: this.deps.sample() };
    this.latest = take;
    return take;
  }

  /** R8: a window closed. With telemetry on, every open console session is sent its frame, from one read for all. */
  private windowClosed(): void {
    if (!this.deps.telemetry()) return;
    const due = [...this.sessions.values()].filter((each) => each.purpose === 'console' && each.opened);
    if (due.length === 0) return;
    due.forEach((each) => {
      each.framed = true;
      this.cancel(each, 'first');
    });
    this.whenDone(this.sendWindow(due, this.take()));
  }

  private async sendWindow(due: readonly Session[], take: Take): Promise<void> {
    const [base, readouts] = await Promise.all([
      take.sample,
      Promise.all(due.map(async (session) => ({ session, readout: await this.readout(session) }))),
    ]);
    if (base === undefined || !this.deps.telemetry()) return;
    // One memory reading for the window, taken only where an eligible session needs it (R19, R22).
    const memory = await this.deps.usage?.memory(wantedBy(readouts));
    // The reading took time: telemetry may have been turned off meanwhile, and then nothing is sent or kept.
    if (!this.deps.telemetry()) return;
    // Those of one observation together, so each is given the one `at` (R9).
    const ordered = [...readouts].sort((a, b) => (a.readout.point?.start ?? -1) - (b.readout.point?.start ?? -1));
    for (const { session, readout } of ordered) {
      if (this.sessions.get(session.sid) !== session) continue;
      // The memory reading took time and a later window's frame went meanwhile: this older one would follow it, with a
      // fresh `at` (R8, R9).
      if ((session.last?.takeId ?? 0) > take.id) continue;
      // Each session alone: one whose frame the writer refuses is logged, and the others are still sent theirs.
      try {
        const now = this.fresh(readout);
        if (session.last === undefined) this.sendRecentWith(session, now, base);
        this.sendTelemetry(session, base, take, now, memory);
      } catch (error) {
        this.deps.logger.error('cloud.sample_send_failed', { error, session: sessionTag(session.sid) });
      }
    }
  }

  /**
   * R5, R6: the grant read again just before the send. Where it changed while the base sample was read, the figures and
   * the point read under the earlier one are not sent.
   */
  private fresh(readout: Readout): Readout {
    const { usage } = this.deps;
    if (usage === undefined) return readout;
    const grant = usage.lastGrant();
    if (sameGrant(grant, readout.grant)) return readout;
    return { reading: NO_USAGE, point: undefined, grant, report: grant?.report === true, held: grant?.held === true };
  }

  /** R6, R7: the grant read again, then what this session's frame may carry; nothing with no usage hook. */
  private async readout(session: Session): Promise<Readout> {
    const { usage } = this.deps;
    if (usage === undefined) return { reading: NO_USAGE, point: undefined, grant: null, report: false, held: false };
    const reading = await usage.reading(session.sid);
    const grant = usage.lastGrant();
    const point = reading.start === undefined ? undefined : usage.recent().find((each) => each.start === reading.start);
    return { reading, point, grant, report: grant?.report === true, held: grant?.held === true };
  }

  /**
   * R7, D-0004 (a): under text 5 only the owner is sent what was read before its open; an operator's session and every
   * session under text 3 or 4 are sent only what was read at or after its `open` was accepted, so a memory view read
   * before it is not passed to its frame.
   */
  private visible(session: Session, held: boolean, memory: MemoryView | undefined): MemoryView | undefined {
    if (memory === undefined) return undefined;
    if (held && session.role === 'owner') return memory;
    const opened = session.openedAt;
    if (opened === undefined || memory.readAt < opened) return undefined;
    // A hold whose only warning was read before the open is history the session was not there for: the reading is fresh,
    // the summary of who held the memory under it is not sent. A warning read after the open, and the hold after it, are
    // its own (N3).
    if (memory.pressure.state === 'pressured' && (memory.warnedAt ?? 0) < opened)
      return { pressure: memory.pressure, readAt: memory.readAt };
    return memory;
  }

  /** The names that shape a session's frame: `window` only where a sampler has windows to say. */
  private shaping(session: Session): Reads {
    if (this.deps.usage !== undefined) return session.reads;
    return new Set([...session.reads].filter((name) => name !== 'window'));
  }

  /**
   * R7, R9: one `telemetry` frame of the window `readout` names (keyed by its start), or of the take where it names
   * none; never two of one window to one session (R8).
   */
  private sendTelemetry(
    session: Session,
    base: Sample,
    take: Take,
    readout: Readout,
    memory: MemoryView | undefined,
  ): void {
    const { point, reading } = readout;
    const key = point === undefined ? `take ${String(take.id)}` : `window ${String(point.start)}`;
    if (session.last?.key === key) return;
    const at = this.observations.at(key, point?.at ?? this.deps.clock.now());
    session.last = { key, takeId: take.id, at, base, start: reading.start, point };
    this.send(session, {
      kind: 'telemetry',
      sample: this.sampleOf(session, base, reading, point, at, readout, memory),
    });
  }

  private sampleOf(
    session: Session,
    base: Sample,
    reading: UsageReading,
    point: Point | undefined,
    at: number,
    readout: Readout,
    memory: MemoryView | undefined,
  ): Sample {
    const seen = this.visible(session, readout.held, memory);
    return sessionSample({
      role: session.role,
      reads: this.shaping(session),
      base,
      reading,
      ...(point === undefined ? {} : { point }),
      at,
      now: this.deps.clock.now(),
      nextCloseIn: this.deps.usage?.nextCloseIn() ?? 0,
      ...(seen === undefined ? {} : { memory: seen }),
      report: readout.report,
      held: readout.held,
    });
  }

  /**
   * R8's one exception: the last frame's window again, with the same `at`, as the page's newest `reads` shapes it. Its
   * figures only where the grant read now still gives them (R6).
   */
  private async sendAgain(session: Session): Promise<void> {
    const { last } = session;
    if (last === undefined) return;
    const readout = await this.readout(session);
    if (this.sessions.get(session.sid) !== session || !this.deps.telemetry()) return;
    // A window's close sent a newer frame meanwhile: the last one's window is no longer the session's to send again.
    if (session.last !== last) return;
    const same = readout.reading.start === last.start;
    const reading = same ? readout.reading : NO_USAGE;
    const point = same ? last.point : undefined;
    const sample = this.sampleOf(session, last.base, reading, point, last.at, readout, this.deps.usage?.lastMemory());
    this.send(session, { kind: 'telemetry', sample });
  }

  /** R10: a page that names `recent` after its first frame is sent them when that `reads` is acted on. */
  private async sendRecent(session: Session): Promise<void> {
    const last = session.last;
    if (session.recentSent || last === undefined) return;
    const readout = await this.readout(session);
    if (this.sessions.get(session.sid) !== session || !this.deps.telemetry()) return;
    this.sendRecentWith(session, readout, last.base);
  }

  /**
   * R10: one `recent` frame, at most once a session, to an owner's page that named `recent` while its grant holds
   * `report` and `held` and the newest kept point is at most POINT_FRESH_MS old; `base` gives `memTotal` where no point
   * read memory. Its role is held to by the names its role may have (session-telemetry.ts).
   */
  private sendRecentWith(session: Session, readout: Readout, base: Sample): void {
    const { usage } = this.deps;
    if (usage === undefined || session.recentSent || !session.reads.has('recent')) return;
    if (!readout.report || !readout.held) return;
    const points = usage.recent();
    const newest = points.at(-1);
    if (newest === undefined || this.deps.clock.elapsed() - newest.end > POINT_FRESH_MS) return;
    session.recentSent = true;
    const key = `window ${String(newest.start)}`;
    const at = session.last?.key === key ? session.last.at : this.observations.at(key, newest.at);
    const memTotal = points.findLast((each) => each.memTotal !== undefined)?.memTotal ?? base.memTotal;
    const recent: RecentFrame = {
      at,
      age: Math.min(AGE_MOST, Math.max(0, this.deps.clock.now() - at)),
      memTotal,
      // performance.now has a fractional origin, so two whole 15 s boundaries can differ fractionally in floating point;
      // the wire contract takes whole milliseconds.
      points: points.map((each) => [
        Math.round(newest.end - each.end),
        each.cpuPercent ?? null,
        each.gpuPercent ?? null,
        each.memUsed !== undefined && each.memUsed <= memTotal ? each.memUsed : null,
      ]),
    };
    this.send(session, { kind: 'recent', recent });
  }

  private send(session: Session, frame: HostFrame): boolean {
    const n = session.counter;
    const event = seal(session.keys.hostToTab, n, session.outChannel, writeHostFrame(frame));
    session.counter += 1;
    // An inference session's connector asks for nothing again, so nothing of it is kept.
    if (session.purpose === 'console') {
      if (frame.kind === 'ch_list' && 'body' in frame && frame.body['mode'] === 'off') session.kept.channelsOff();
      session.kept.keep(n, frame.kind, event);
    }
    const queued = session.lane.enqueue(hostKind(frame.kind), event);
    const logged = loggedFields(frame);
    if (logged !== undefined) {
      const tag = sessionTag(session.sid);
      this.deps.logger.info('cloud.frame_sent', { session: tag, n, kind: frame.kind, queued, frame: logged });
    }
    return queued;
  }

  /**
   * An `end` (R25): every session, one caller's or one session, closed at once; a `cal`'s is marked (CC5's R44). False
   * when it repeats a `jti` and was dropped (R38), true when it was acted on.
   */
  end(end: End): boolean {
    if (this.seen(this.seenJti, end.jti)) {
      this.count('repeated-jti', 'end', end.scp === 'cal' ? end.cal : null, { key: 'end' });
      return false;
    }
    if (end.scp === 'cal') {
      const iat = noticeIat(end);
      this.marks.set(end.cal, iat * MS_PER_SECOND);
      this.ended(end.cal, iat);
    }
    const named = [...this.sessions.values()].filter(
      (each) =>
        end.scp === 'all' || (end.scp === 'cal' && each.cal === end.cal) || (end.scp === 'sid' && each.sid === end.sid),
    );
    named.forEach((each) => {
      this.close(each, 'end');
    });
    return true;
  }

  /** Every session closed: `live off`, a capped host, an unbound one, the daemon's stop. */
  closeAll(reason: CloseReason): void {
    this.stopping ||= reason === 'stopping';
    [...this.sessions.values()].forEach((each) => {
      this.close(each, reason);
    });
  }

  /**
   * CC5's R54: the one `host_bye` of a session the host closes itself, sealed with the session's next counter under
   * its host-to-tab key for its `out` path, on a lane of its own (the session's is gone, with what waited in it). Never
   * for a session whose `open` was not accepted (R12), nor for an inference session, whose set has no such kind.
   */
  private sayBye(session: Session, reason: CloseReason): void {
    const why = BYE_FOR[reason];
    if (why === null || !session.opened || session.purpose !== 'console') return;
    const event = seal(
      session.keys.hostToTab,
      session.counter,
      session.outChannel,
      writeHostFrame({ kind: 'host_bye', why }),
    );
    session.counter += 1;
    let said: () => void = () => undefined;
    const bye = new Promise<void>((resolve) => {
      said = resolve;
    });
    this.byes.add(bye);
    void bye.then(() => this.byes.delete(bye));
    const lane = this.deps.lane({
      channel: session.outChannel,
      token: this.deps.hostToken,
      settled: said,
      stop: (code) => {
        said();
        this.deps.logger.warn('cloud.host_bye_unsent', { code, why });
        // As for a session's own publishing (R49): a `capped` refusal makes the relay ask the mint once.
        if (code === 'capped') this.deps.publishCapped();
      },
    });
    lane.enqueue(hostKind('host_bye'), event);
    this.deps.clock.schedule(() => {
      lane.remove();
      said();
    }, BYE_LANE_MS);
  }

  /** Resolves once AppSync has answered for every `host_bye` on its way, or BYES_WAIT_MS on: for a daemon that stops. */
  byesSaid(): Promise<void> {
    if (this.byes.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const cancel = this.deps.clock.schedule(resolve, BYES_WAIT_MS);
      void Promise.all(this.byes).then(() => {
        cancel();
        resolve();
      });
    });
  }

  /** Tells one hook of a session's close; a throw is logged with the hook's name and is no other hook's loss. */
  private tell(session: Session, hook: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      const said = error instanceof Error ? error.message : 'something that is not an error was thrown';
      this.deps.logger.error('cloud.close_hook_failed', {
        hook,
        cal: session.cal,
        session: sessionTag(session.sid),
        error: said,
      });
    }
  }

  /** Closes `session` for `reason`; `by` is the session that replaced it, for a close `replaced`. */
  private close(session: Session, reason: CloseReason, by?: Session): void {
    if (this.sessions.get(session.sid) !== session) return;
    // The API's sink first, while the session still holds its place: its keys end before any other session can be let
    // into it (R131). Its close stops the session's calls and sends nothing.
    if (!session.hooked && session.opened && session.purpose === 'console')
      this.tell(session, 'api', () => this.deps.api?.closed(session.sid, apiCloseReason(reason)));
    this.sessions.delete(session.sid);
    session.closedFor = reason;
    session.closedAt = this.deps.clock.elapsed();
    session.timers.forEach((cancel) => {
      cancel();
    });
    session.timers.clear();
    session.hold.stop();
    session.lane.remove();
    session.kept.clear();
    if (session.subscribed)
      this.deps.unsubscribe(session.inChannel, (event) => {
        this.cameAfterClose(session, event);
      });
    // Each hook alone: one that throws is logged, and the others are told, the page told bye and the count changed.
    if (session.hooked) this.tell(session, 'inference', () => this.deps.inference?.closed(session.sid));
    else if (session.opened && session.purpose === 'console')
      this.tell(session, 'channels', () => this.deps.channels?.closed(session.sid));
    if (session.opened && session.purpose === 'console') {
      this.tell(session, 'usage', () => this.deps.usage?.closed(session.sid));
      this.stopListening();
    }
    const now = this.deps.clock.elapsed();
    const openMs = since(now, session.openedAt);
    const lastFrameAgoMs = since(now, session.lastFrameAt);
    const byLastFrameAgoMs = by === undefined ? null : since(now, by.lastFrameAt);
    const { told } = session;
    const lastAcceptedAgoMs = since(now, told.lastAcceptedAt);
    this.deps.logger.info('cloud.session_published', {
      cal: session.cal,
      session: sessionTag(session.sid),
      sealed: session.counter,
      requests: told.requests,
      accepted: told.accepted,
      refused: told.refused,
      lost: told.lost,
      unanswered: told.unanswered,
      slowestMs: told.slowestMs,
      lastAcceptedAgoMs,
    });
    this.deps.logger.info('cloud.session_closed', {
      reason,
      open: this.sessions.size,
      cal: session.cal,
      session: sessionTag(session.sid),
      ageMs: now - session.startedAt,
      openMs,
      lastFrameAgoMs,
      frames: session.frames,
      bySession: by === undefined ? null : sessionTag(by.sid),
      byAgeMs: by === undefined ? null : now - by.startedAt,
      byLastFrameAgoMs,
    });
    this.deps.changed(this.sessions.size);
    // Last, with the session's own lane, subscription and state already gone: a fault here leaves nothing of it open.
    this.sayBye(session, reason);
  }

  /** The window closes are let go once no console session is open (a new connection's sessions listen anew). */
  private stopListening(): void {
    if ([...this.sessions.values()].some((each) => each.purpose === 'console' && each.opened)) return;
    this.unlisten?.();
    this.unlisten = undefined;
    this.keptGrant = null;
    this.keptOn = false;
  }
}
