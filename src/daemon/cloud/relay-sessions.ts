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
// sample at once and every 15 s after (R28; the first at least 1 s after the `hello`, so the CPU share has a window: the
// owner's request of 2026-12-02 that the console's dials show at once, not 15 to 30 s after the page opens). A session closes on `bye`, 150 s after its last accepted heartbeat, at the expiry of the
// last token accepted in it, at the third frame that fails authentication, on an `end` that names it (R25), when its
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
  type UsageFigures,
} from './relay-frames.js';
import type { InferenceHostFrame, InferenceTabFrame } from './inference-frames.js';
import { RateHold } from './relay-hold.js';
import { checkTabToken, noticeIat, type Own, type RelayKeys, type Ring, type End } from './relay-notice.js';
import type { Lane, LaneHandle, Outcome, RefusalCode, RelayClock } from './relay-socket.js';
import type { Grant } from './relay-api.js';
import type { Role } from './channel-content.js';

/**
 * The kinds whose every frame a session is sent is logged `cloud.frame_sent` with its fields, so a test that drives
 * the website compares what the page shows with what the host sent (the web plan stage-e2e.md, R25). None of them
 * carries a key, a token or a file's content: `telemetry`'s figures, `ch_list`'s channels, `apps`' entries,
 * `app_job`'s counts and `switches`' settings.
 */
const LOGGED_FRAME_KINDS: ReadonlySet<string> = new Set(['telemetry', 'ch_list', 'apps', 'app_job', 'switches']);

/** A frame's plaintext fields but `k`, for a kind of {@link LOGGED_FRAME_KINDS}; undefined for every other kind. */
function loggedFields(frame: HostFrame): Readonly<Record<string, unknown>> | undefined {
  if (!LOGGED_FRAME_KINDS.has(frame.kind)) return undefined;
  if (frame.kind === 'telemetry') return { ...frame.sample };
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
/** A session with no accepted heartbeat this long is closed (R19). */
export const HEARTBEAT_SILENCE_MS = 150_000;
/** A sample this often while telemetry is on (Telemetry). */
export const SAMPLE_EVERY_MS = 15_000;
/**
 * A console session's first sample is sent when its `open` is accepted, but never sooner than this after its `hello`,
 * when its CPU baseline was taken (host-facts R15 as amended 2026-12-02): about 1 s of ticks for the first share.
 */
export const FIRST_SAMPLE_AFTER_HELLO_MS = 1_000;
/** A `host_bye`'s own lane is taken out this long after it was queued, sent or not (CC5's R54), as a `busy` hello's is. */
const BYE_LANE_MS = OPEN_WAIT_MS;
/** The third frame that fails authentication ends the session (R12). */
const AUTH_FAILURES_TO_END = 3;
const MINUTE_MS = 60_000;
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
  readonly unsubscribe: (channel: string) => void;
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
  /** host-facts R13 to R18: each console session's usage figures, added to its samples where there are any. */
  readonly usage?: UsageHook;
  /** The number of open sessions changed: the relay's state and the daemon's lifetime follow it (R17). */
  readonly changed: (count: number) => void;
  /** Cloud Connect 3's channel relay, where the daemon runs one: every session's opening, frames and closing. */
  readonly channels?: ChannelHook;
  /** Cloud Connect 6's remote inference, where the daemon runs one: every inference session (R36, R38). */
  readonly inference?: InferenceHook;
}

/** What the sessions tell the usage figures' reader (host-facts R13 to R18): each console session's life and samples. */
export interface UsageHook {
  /** A console session's `hello` was published: its window starts, before its `open` (R15, R18 as amended 2026-12-02). */
  held(sid: string): void;
  /** The figures for this session's sample now, never a rejection: an unread figure is absent. */
  take(sid: string): Promise<UsageFigures>;
  /** The session closed, whatever closed it, its `open` accepted or not. */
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
}

/** Cloud Connect 3's relay, told by the sessions (the web plan cloud-connect-live-channels.md R5, R6, R33, R35). */
export interface ChannelHook {
  /** A session's `open` was accepted: it may now be sent frames. */
  opened(session: ChannelSession): void;
  /** Any frame was accepted from the session's tab (R33's 30 seconds). */
  heard(sid: string): void;
  /**
   * A `ch_action`, `ch_ack`, `file_req`, or an application's `app_req` or `up_s3` (docs/plans/applications.md
   * R62, R80; the web plan direct-uploads.md R3), decrypted on the session's own `in`, of its exact form and its role
   * checked (R6), at its turn in the session's hold (R20 as amended 2026-12-06).
   */
  frame(
    sid: string,
    frame: Extract<TabFrame, { readonly kind: 'ch_action' | 'ch_ack' | 'file_req' | 'app_req' | 'up_s3' }>,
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
  | 'bad-token';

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
  | 'closed';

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
};

interface Session {
  readonly sid: string;
  readonly cal: string;
  readonly role: Role;
  readonly inChannel: string;
  readonly outChannel: string;
  readonly keys: DirectionKeys;
  readonly window: ReplayWindow;
  /** Authentic frames over their kind's rate, each acted on when its turn comes (R20 as amended 2026-12-06). */
  readonly hold: RateHold<TabFrame>;
  readonly lane: LaneHandle;
  readonly timers: Map<string, () => void>;
  counter: number;
  authFailures: number;
  opened: boolean;
  subscribed: boolean;
  /** `inference` when the ring carried the mint's `spur` (CC6's R34, R36), else `console`; never changed. */
  readonly purpose: SessionPurpose;
  /** Whether the inference hook was told of this session's opening, so must be told of its close. */
  hooked: boolean;
  /** When its `hello` was queued (the clock's `elapsed`), where the usage hook was told of it, so must be of its close. */
  heldAt: number | undefined;
  /**
   * Whether its page named `others` in a `reads` (cloud-relay.md, Telemetry): only then do its samples carry them, as
   * a website before that refuses a sample with a key it does not know whole.
   */
  readsOthers: boolean;
  /**
   * The session's step log (upload-10mb-failure instrumentation, 2026-12-09), by the clock's `elapsed`: its ring
   * accepted, its `open` accepted, and its last authentic frame from the tab; and the frames read. Logged at its close,
   * so a close says how old the session was and how long the page had been silent.
   */
  readonly startedAt: number;
  openedAt: number | undefined;
  lastFrameAt: number | undefined;
  frames: number;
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

/**
 * A sample as a session's page takes it (cloud-relay.md, Telemetry): `others` only where its page named them in a
 * `reads`; to any other page the sample a harness before `others` sent, which the website then read.
 */
function forPage(sample: Sample, readsOthers: boolean): Sample {
  if (readsOthers) return sample;
  const older: { -readonly [K in keyof Sample]: Sample[K] } = { ...sample };
  delete older.others;
  return older;
}

/** A host frame's registered kind: every kind `HostFrame` names is registered, so a missing one is a defect. */
function hostKind(name: HostFrame['kind']): FrameKind {
  const kind = kindOf(name);
  if (kind === undefined) throw new Error(`the frame kind ${name} is not registered`);
  return kind;
}

/** Every session the host holds, on the doorbell's connection. */
export class HostSessions {
  readonly counts = new Map<DropReason, number>();
  private readonly sessions = new Map<string, Session>();
  private readonly seenJti = new Map<string, number>();
  private readonly seenSid = new Map<string, number>();
  private readonly rings = new Map<string, number[]>();
  /** CC5's R44: each ended `cal` and the time of its end; and the `iat` of the last end acted on for each. */
  private readonly marks = new Map<string, number>();
  private readonly lastEnd = new Map<string, number>();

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
  private count(reason: DropReason, kind: string | null, cal: string | null): void {
    this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1);
    this.deps.logger.warn('cloud.frame_dropped', { reason, kind, cal });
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
      this.count(reason, 'ring', ring.cal);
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
    });
    const session: Session = {
      sid: ring.sid,
      cal: ring.cal,
      role: ring.srol,
      inChannel,
      outChannel,
      keys,
      window: new ReplayWindow(),
      hold: new RateHold<TabFrame>({
        now: () => this.deps.clock.now(),
        schedule: this.deps.clock.schedule,
        rates: new KindRates(RECEIVE_TOLERANCE),
        silenceMs: HEARTBEAT_SILENCE_MS,
        last: 'bye',
        // A request's pieces and its cancel name it: none may overtake a held `inf_req` (review M1).
        together: [['inf_req', 'inf_part', 'inf_cancel']],
        deliver: (frame) => {
          this.act(session, frame);
        },
        flooded: (kind, limit) => {
          this.deps.logger.warn('cloud.frames_flooded', { kind: kind.kind, limit, cal: ring.cal });
          this.close(session, 'flooded');
        },
        failed: (kind, error) => {
          this.deps.logger.error('cloud.frame_failed', { kind: kind.kind, cal: ring.cal, error });
          this.close(session, 'frame-failed');
        },
      }),
      lane,
      timers: new Map(),
      counter: 0,
      authFailures: 0,
      opened: false,
      readsOthers: false,
      subscribed: false,
      purpose: ring.spur ?? 'console',
      hooked: false,
      heldAt: undefined,
      startedAt: this.deps.clock.elapsed(),
      openedAt: undefined,
      lastFrameAt: undefined,
      frames: 0,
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
      this.count('subscribe-refused', 'ring', ring.cal);
      this.close(current, 'closed');
      return;
    }
    current.subscribed = true;
    lane.enqueue(HELLO_KIND, JSON.stringify(hello.event));
    if (current.purpose === 'console') {
      current.heldAt = this.deps.clock.elapsed();
      this.deps.usage?.held(current.sid);
    }
    this.timer(current, 'open', OPEN_WAIT_MS, () => {
      this.close(current, 'no-open');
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

  /** One event on a session's `in` (R12, R20). */
  private receive(session: Session, event: unknown): void {
    if (this.sessions.get(session.sid) !== session) return;
    const envelope = readEnvelope(event);
    if (envelope === undefined) {
      this.count('bad-frame', null, session.cal);
      return;
    }
    if (session.window.check(envelope.counter) !== 'fresh') {
      this.count('replayed', null, session.cal);
      return;
    }
    const plain = openEnvelope(session.keys.tabToHost, session.inChannel, envelope);
    if (plain === undefined) {
      this.count('auth-failed', null, session.cal);
      session.authFailures += 1;
      if (session.authFailures >= AUTH_FAILURES_TO_END) this.close(session, 'auth-failures');
      return;
    }
    session.window.accept(envelope.counter);
    session.lastFrameAt = this.deps.clock.elapsed();
    session.frames += 1;
    const read = readTabFrame(plain, session.purpose);
    if (!read.ok) {
      this.count('bad-frame', null, session.cal);
      return;
    }
    if (!read.kind.roles?.includes(session.role)) {
      this.count('role-may-not-send', read.kind.kind, session.cal);
      return;
    }
    if (!session.opened && read.kind.kind !== 'open' && read.kind.kind !== 'bye') {
      // Before the open is accepted nothing else is acted on, so nothing else is held (review L2).
      this.count('before-open', read.kind.kind, session.cal);
      return;
    }
    // Over its kind's rate it waits its turn, never dropped: past the seal and the window it is authentic (R20).
    session.hold.take(read.kind, read.frame);
  }

  private act(session: Session, frame: TabFrame): void {
    if (frame.kind === 'bye') {
      this.close(session, 'bye');
      return;
    }
    if (frame.kind !== 'open' && frame.kind !== 'heartbeat') {
      this.actUntokened(session, frame);
      return;
    }
    if (frame.kind === 'open' && session.opened) {
      this.count('bad-frame', frame.kind, session.cal);
      return;
    }
    if (frame.kind === 'heartbeat' && !session.opened) {
      this.count('before-open', frame.kind, session.cal);
      return;
    }
    if (!this.acceptToken(session, frame.kind, frame.token)) return;
    if (session.purpose === 'console') this.deps.channels?.heard(session.sid);
    if (frame.kind === 'heartbeat') {
      this.answerHeartbeat(session);
      return;
    }
    this.markOpened(session, frame.replaces);
    session.timers.get('open')?.();
    session.timers.delete('open');
    if (frame.replaces !== undefined) this.replace(session, frame.replaces);
    if (session.purpose === 'inference') {
      this.openInference(session);
      return;
    }
    this.send(session, {
      kind: 'caps',
      caps: { telemetry: this.deps.telemetry(), ...this.deps.caps() },
    });
    this.scheduleSample(session, this.firstSampleIn(session));
    this.deps.channels?.opened({
      sid: session.sid,
      cal: session.cal,
      role: session.role,
      send: (sent) => this.sessions.get(session.sid) === session && this.send(session, sent),
    });
  }

  /**
   * The kinds that carry no token. An `app_req` and an `up_s3` have a branch of their own, here with the
   * channel relay's kinds, so they never reach the token check, where only `open` and `heartbeat` go
   * (docs/plans/applications.md, build notes).
   */
  private actUntokened(
    session: Session,
    frame: Exclude<TabFrame, { readonly kind: 'open' | 'heartbeat' | 'bye' }>,
  ): void {
    if (
      frame.kind === 'ch_action' ||
      frame.kind === 'ch_ack' ||
      frame.kind === 'file_req' ||
      frame.kind === 'app_req' ||
      frame.kind === 'up_s3'
    ) {
      if (!session.opened) {
        this.count('before-open', frame.kind, session.cal);
        return;
      }
      this.deps.channels?.heard(session.sid);
      this.deps.channels?.frame(session.sid, frame);
      return;
    }
    if (frame.kind === 'inf_req' || frame.kind === 'inf_part' || frame.kind === 'inf_cancel') {
      this.actInference(session, frame);
      return;
    }
    if (frame.kind === 'reads') {
      this.actReads(session, frame.sample);
      return;
    }
    this.actTrace(session, frame);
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

  /** An accepted heartbeat: answered, and the answer logged with whether the lane took it. */
  private answerHeartbeat(session: Session): void {
    const queued = this.send(session, { kind: 'heartbeat_ack' });
    this.deps.logger.info('cloud.heartbeat_answered', {
      cal: session.cal,
      session: sessionTag(session.sid),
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
    const before = session.readsOthers;
    session.readsOthers = sample.includes('others');
    this.deps.logger.info('cloud.session_reads', { sample: [...sample], cal: session.cal });
    // A page that now reads others is sent them at once, not a sample later (review M1): the next sample is taken
    // now, or when the first is due if it has not gone yet; telemetry's burst of 3 holds it.
    if (!before && session.readsOthers) this.scheduleSample(session, this.firstSampleIn(session));
  }

  /** Read only in an inference session (CC6's R36); acted on only once its `open` was accepted with inference on. */
  private actInference(session: Session, frame: InferenceTabFrame): void {
    if (session.hooked) this.deps.inference?.frame(session.sid, frame);
    else this.count(session.opened ? 'bad-frame' : 'before-open', frame.kind, session.cal);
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

  /** R19: a token for this session, unexpired; the session is held to it and to the next heartbeat. */
  private acceptToken(session: Session, kind: string, token: string): boolean {
    const own = this.deps.own();
    const checked = checkTabToken(
      token,
      own.keys,
      { ...own, sid: session.sid, cal: session.cal },
      this.deps.clock.now(),
    );
    if ('problem' in checked) {
      this.count('bad-token', kind, session.cal);
      return false;
    }
    this.timer(session, 'token', Math.max(0, checked.exp * MS_PER_SECOND - this.deps.clock.now()), () => {
      this.close(session, 'token-expired');
    });
    this.timer(session, 'heartbeat', HEARTBEAT_SILENCE_MS, () => {
      this.close(session, 'heartbeat-silence');
    });
    return true;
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

  /** At once, unless the `hello` was less than FIRST_SAMPLE_AFTER_HELLO_MS ago: then at that mark. */
  private firstSampleIn(session: Session): number {
    if (session.heldAt === undefined) throw new Error('a console session was opened without its hello being queued');
    return Math.max(0, session.heldAt + FIRST_SAMPLE_AFTER_HELLO_MS - this.deps.clock.elapsed());
  }

  private scheduleSample(session: Session, ms = SAMPLE_EVERY_MS): void {
    if (!this.deps.telemetry()) return;
    this.timer(session, 'sample', ms, () => {
      // A sample the frame writer refuses is a defect: logged, never an unhandled rejection, and the next one taken.
      this.sampleOnce(session).catch((error: unknown) => {
        this.deps.logger.error('cloud.sample_send_failed', { error });
        if (this.sessions.get(session.sid) === session) this.scheduleSample(session);
      });
    });
  }

  private async sampleOnce(session: Session): Promise<void> {
    const [sample, usage] = await Promise.all([
      this.deps.sample(),
      this.deps.usage?.take(session.sid) ?? Promise.resolve({}),
    ]);
    if (this.sessions.get(session.sid) !== session) return;
    if (sample !== undefined && this.deps.telemetry())
      this.send(session, { kind: 'telemetry', sample: { ...forPage(sample, session.readsOthers), ...usage } });
    this.scheduleSample(session);
  }

  private send(session: Session, frame: HostFrame): boolean {
    const event = seal(session.keys.hostToTab, session.counter, session.outChannel, writeHostFrame(frame));
    session.counter += 1;
    const queued = session.lane.enqueue(hostKind(frame.kind), event);
    const logged = loggedFields(frame);
    if (logged !== undefined) this.deps.logger.info('cloud.frame_sent', { kind: frame.kind, queued, frame: logged });
    return queued;
  }

  /**
   * An `end` (R25): every session, one caller's or one session, closed at once; a `cal`'s is marked (CC5's R44). False
   * when it repeats a `jti` and was dropped (R38), true when it was acted on.
   */
  end(end: End): boolean {
    if (this.seen(this.seenJti, end.jti)) {
      this.count('repeated-jti', 'end', end.scp === 'cal' ? end.cal : null);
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
    const lane = this.deps.lane({
      channel: session.outChannel,
      token: this.deps.hostToken,
      stop: (code) => {
        this.deps.logger.warn('cloud.host_bye_unsent', { code, why });
        // As for a session's own publishing (R49): a `capped` refusal makes the relay ask the mint once.
        if (code === 'capped') this.deps.publishCapped();
      },
    });
    lane.enqueue(hostKind('host_bye'), event);
    this.deps.clock.schedule(() => {
      lane.remove();
    }, BYE_LANE_MS);
  }

  /** Closes `session` for `reason`; `by` is the session that replaced it, for a close `replaced`. */
  private close(session: Session, reason: CloseReason, by?: Session): void {
    if (this.sessions.get(session.sid) !== session) return;
    this.sessions.delete(session.sid);
    session.timers.forEach((cancel) => {
      cancel();
    });
    session.timers.clear();
    session.hold.stop();
    session.lane.remove();
    if (session.subscribed) this.deps.unsubscribe(session.inChannel);
    if (session.hooked) this.deps.inference?.closed(session.sid);
    else if (session.opened && session.purpose === 'console') this.deps.channels?.closed(session.sid);
    if (session.heldAt !== undefined) this.deps.usage?.closed(session.sid);
    const now = this.deps.clock.elapsed();
    const openMs = since(now, session.openedAt);
    const lastFrameAgoMs = since(now, session.lastFrameAt);
    const byLastFrameAgoMs = by === undefined ? null : since(now, by.lastFrameAt);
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
}
