// The host's live sessions (Cloud Connect 2, the web plan's "How a session starts", "How it ends", "Abuse and limits";
// R12, R13, R16, R19, R20, R25, R28, R38, R41, R49, R52). A `ring` that passed R38 on the doorbell subscription comes
// here, and:
//
// - a repeated `jti` or `sid`, a seventh ring in a minute from one `cal`, and a ring whose role is not `owner` and
//   whose `cal` the last `grants` does not list (after one renewal to read it again) are dropped and counted, with no
//   key derived and nothing published (R16, R38);
// - with no slot (8 in all, 4 for one `cal`, the eighth for the owner) the host answers a `hello` signed `busy` (R16);
// - otherwise it subscribes once to the session's `in` (R52: a refusal, an error or no answer drops the session with
//   nothing published), makes a fresh ECDH key, derives the session's keys and publishes the signed `hello` on `out`.
//
// Nothing more is published until `open` decrypts and its token passes R19's checks; without it the session is dropped
// 15 s after the `hello` (R12). Then `caps`, a `heartbeat_ack` for each accepted heartbeat and, with telemetry on, a
// sample every 15 s (R28). A session closes on `bye`, 150 s after its last accepted heartbeat, at the expiry of the
// last token accepted in it, at the third frame that fails authentication, on an `end` that names it (R25), when its
// publishing is refused (`capped` asks the mint once, R49), and when `open` names it as `replaces` for the same `cal`.
// Keys live in this object only (R13).

import type { KeyObject } from 'node:crypto';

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
  kindOf,
  readTabFrame,
  writeHostFrame,
  type FrameKind,
  type HostFrame,
  type Sample,
  type TabFrame,
} from './relay-frames.js';
import { checkTabToken, type Own, type RelayKeys, type Ring, type End } from './relay-notice.js';
import type { Lane, LaneHandle, Outcome, RefusalCode, RelayClock } from './relay-socket.js';
import type { Grant } from './relay-api.js';
import type { Role } from './channel-content.js';

/** The most sessions a host holds, the most for one caller, and the most rings a minute it acts on from one (R16). */
export const MAX_SESSIONS = 8;
export const MAX_PER_CALLER = 4;
export const RINGS_PER_MINUTE = 6;
/** A session whose `open` has not decrypted this long after its `hello` is dropped (R12). */
export const OPEN_WAIT_MS = 15_000;
/** A session with no accepted heartbeat this long is closed (R19). */
export const HEARTBEAT_SILENCE_MS = 150_000;
/** A sample this often while telemetry is on (Telemetry). */
export const SAMPLE_EVERY_MS = 15_000;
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
  /** What the mint last said this host is, and the keys it trusts. */
  readonly own: () => Own & { readonly keys: RelayKeys; readonly grants: readonly Grant[] };
  /** The host's current relay token, which each publish carries. */
  readonly hostToken: () => string;
  /** Subscribes once with the host's current token (R52). */
  readonly subscribe: (channel: string, onEvent: (event: unknown) => void) => Promise<Outcome>;
  readonly unsubscribe: (channel: string) => void;
  /** A place in the connection's publish budget (R41). */
  readonly lane: (lane: Lane) => LaneHandle;
  /** Renews the host's relay token, to read `grants` again (R16, R42): false when no renewal could be made. */
  readonly renewForGrants: () => Promise<boolean>;
  /** A publish was refused `capped`: the relay asks the mint once (R49). */
  readonly publishCapped: () => void;
  readonly telemetry: () => boolean;
  readonly caps: () => { readonly memory: 'vm_stat' | 'os'; readonly unified: boolean };
  /** One sample, bounded at 5 s; undefined when it failed (R29). */
  readonly sample: () => Promise<Sample | undefined>;
  /** The number of open sessions changed: the relay's state and the daemon's lifetime follow it (R17). */
  readonly changed: (count: number) => void;
  /** Cloud Connect 3's channel relay, where the daemon runs one: every session's opening, frames and closing. */
  readonly channels?: ChannelHook;
}

/** An open session as Cloud Connect 3's relay sees it: who holds it, and a way to send it a frame. */
export interface ChannelSession {
  readonly sid: string;
  readonly cal: string;
  readonly role: Role;
  /** Seals and queues one frame; false when the session is closed or the frame's kind queue closed it. */
  send(frame: HostFrame): boolean;
}

/** Cloud Connect 3's relay, told by the sessions (the web plan cloud-connect-live-channels.md R5, R6, R33, R35). */
export interface ChannelHook {
  /** A session's `open` was accepted: it may now be sent frames. */
  opened(session: ChannelSession): void;
  /** Any frame was accepted from the session's tab (R33's 30 seconds). */
  heard(sid: string): void;
  /** A `ch_action` or `ch_ack`, decrypted on the session's own `in`, of its exact form, its role and rate checked (R6). */
  frame(sid: string, frame: Extract<TabFrame, { readonly kind: 'ch_action' | 'ch_ack' | 'file_req' }>): void;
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
  | 'subscribe-refused'
  | 'replayed'
  | 'auth-failed'
  | 'bad-frame'
  | 'over-rate'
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
  | 'closed';

interface Session {
  readonly sid: string;
  readonly cal: string;
  readonly role: 'owner';
  readonly inChannel: string;
  readonly outChannel: string;
  readonly keys: DirectionKeys;
  readonly window: ReplayWindow;
  readonly rates: KindRates;
  readonly lane: LaneHandle;
  readonly timers: Map<string, () => void>;
  counter: number;
  authFailures: number;
  opened: boolean;
  subscribed: boolean;
}

type OwnedRing = Ring & { readonly srol: 'owner' };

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

  constructor(private readonly deps: SessionsDeps) {}

  get size(): number {
    return this.sessions.size;
  }

  private count(reason: DropReason): void {
    this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1);
  }

  /** Forgets seen ids past their time; true when the id was seen already, and remembers it. */
  private seen(table: Map<string, number>, id: string): boolean {
    const now = this.deps.clock.now();
    [...table].filter(([, at]) => at <= now - SEEN_FOR_MS).forEach(([each]) => table.delete(each));
    if (table.has(id)) return true;
    table.set(id, now);
    return false;
  }

  /** At most six rings a minute acted on for one caller (R16). */
  private overRate(cal: string): boolean {
    const now = this.deps.clock.now();
    const recent = (this.rings.get(cal) ?? []).filter((at) => at > now - MINUTE_MS);
    const over = recent.length >= RINGS_PER_MINUTE;
    this.rings.set(cal, over ? recent : [...recent, now]);
    return over;
  }

  /** A `ring` that passed R38, from the doorbell subscription (R16). */
  async ring(ring: Ring): Promise<void> {
    if (this.seen(this.seenJti, ring.jti)) {
      this.count('repeated-jti');
      return;
    }
    if (this.seen(this.seenSid, ring.sid)) {
      this.count('repeated-sid');
      return;
    }
    if (this.overRate(ring.cal)) {
      this.count('ring-rate');
      return;
    }
    if (ring.srol !== 'owner') {
      await this.unownedRing(ring);
      return;
    }
    const owned: OwnedRing = { ...ring, srol: 'owner' };
    const perCaller = [...this.sessions.values()].filter((each) => each.cal === ring.cal).length;
    const full = this.sessions.size >= MAX_SESSIONS || perCaller >= MAX_PER_CALLER;
    if (full) {
      this.busy(owned);
      return;
    }
    await this.start(owned);
  }

  /**
   * A ring for a role other than `owner` (R16): acted on only when `grants` lists its `cal` with that role, read again
   * by one renewal when it does not. This project's transcript has a byte for `owner` alone (Cloud Connect 5 adds the
   * rest), so a listed one is dropped too, counted apart: nothing is derived or published for either.
   */
  private async unownedRing(ring: Ring): Promise<void> {
    const listed = (): boolean =>
      this.deps.own().grants.some((each) => each.cal === ring.cal && each.role === ring.srol);
    if (!listed() && (!(await this.deps.renewForGrants()) || !listed())) {
      this.count('role-not-granted');
      return;
    }
    this.count('role-unsupported');
  }

  private channels(sid: string): { readonly inChannel: string; readonly outChannel: string } {
    const { acct, hst } = this.deps.own();
    return { inChannel: `/in/${acct}/${hst}/${sid}`, outChannel: `/out/${acct}/${hst}/${sid}` };
  }

  /** No slot: a `hello` signed `busy`, on a lane of its own that leaves once it is sent. */
  private busy(ring: OwnedRing): void {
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

  private async start(ring: OwnedRing): Promise<void> {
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
      rates: new KindRates(),
      lane,
      timers: new Map(),
      counter: 0,
      authFailures: 0,
      opened: false,
      subscribed: false,
    };
    this.sessions.set(ring.sid, session);
    this.deps.changed(this.sessions.size);
    const current = session;
    const subscribed = await this.deps.subscribe(inChannel, (event) => {
      this.receive(current, event);
    });
    if (this.sessions.get(ring.sid) !== current) return;
    if (!subscribed.ok) {
      // Never tried again (R52): the tab starts a new session.
      this.count('subscribe-refused');
      this.close(current, 'closed');
      return;
    }
    current.subscribed = true;
    lane.enqueue(HELLO_KIND, JSON.stringify(hello.event));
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
      this.count('bad-frame');
      return;
    }
    if (session.window.check(envelope.counter) !== 'fresh') {
      this.count('replayed');
      return;
    }
    const plain = openEnvelope(session.keys.tabToHost, session.inChannel, envelope);
    if (plain === undefined) {
      this.count('auth-failed');
      session.authFailures += 1;
      if (session.authFailures >= AUTH_FAILURES_TO_END) this.close(session, 'auth-failures');
      return;
    }
    session.window.accept(envelope.counter);
    const read = readTabFrame(plain);
    if (!read.ok) {
      this.count('bad-frame');
      return;
    }
    if (!read.kind.roles?.includes(session.role)) {
      this.count('role-may-not-send');
      return;
    }
    if (!session.rates.admit(read.kind, this.deps.clock.now())) {
      this.count('over-rate');
      return;
    }
    this.act(session, read.frame);
  }

  private act(session: Session, frame: TabFrame): void {
    if (frame.kind === 'bye') {
      this.close(session, 'bye');
      return;
    }
    if (frame.kind === 'ch_action' || frame.kind === 'ch_ack' || frame.kind === 'file_req') {
      if (!session.opened) {
        this.count('before-open');
        return;
      }
      this.deps.channels?.heard(session.sid);
      this.deps.channels?.frame(session.sid, frame);
      return;
    }
    if (frame.kind === 'open' && session.opened) {
      this.count('bad-frame');
      return;
    }
    if (frame.kind === 'heartbeat' && !session.opened) {
      this.count('before-open');
      return;
    }
    if (!this.acceptToken(session, frame.token)) return;
    this.deps.channels?.heard(session.sid);
    if (frame.kind === 'heartbeat') {
      this.send(session, { kind: 'heartbeat_ack' });
      return;
    }
    session.opened = true;
    session.timers.get('open')?.();
    session.timers.delete('open');
    if (frame.replaces !== undefined) this.replace(session, frame.replaces);
    this.send(session, {
      kind: 'caps',
      caps: { telemetry: this.deps.telemetry(), ...this.deps.caps() },
    });
    this.scheduleSample(session);
    this.deps.channels?.opened({
      sid: session.sid,
      cal: session.cal,
      role: session.role,
      send: (sent) => this.sessions.get(session.sid) === session && this.send(session, sent),
    });
  }

  /** R19: a token for this session, unexpired; the session is held to it and to the next heartbeat. */
  private acceptToken(session: Session, token: string): boolean {
    const own = this.deps.own();
    const checked = checkTabToken(
      token,
      own.keys,
      { ...own, sid: session.sid, cal: session.cal },
      this.deps.clock.now(),
    );
    if ('problem' in checked) {
      this.count('bad-token');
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

  /** `open` names the session it takes the place of: closed when it is open and the same caller's (R19). */
  private replace(session: Session, sid: string): void {
    const replaced = this.sessions.get(sid);
    if (replaced !== undefined && replaced !== session && replaced.cal === session.cal)
      this.close(replaced, 'replaced');
  }

  private scheduleSample(session: Session): void {
    if (!this.deps.telemetry()) return;
    this.timer(session, 'sample', SAMPLE_EVERY_MS, () => {
      void this.sampleOnce(session);
    });
  }

  private async sampleOnce(session: Session): Promise<void> {
    const sample = await this.deps.sample();
    if (this.sessions.get(session.sid) !== session) return;
    if (sample !== undefined && this.deps.telemetry()) this.send(session, { kind: 'telemetry', sample });
    this.scheduleSample(session);
  }

  private send(session: Session, frame: HostFrame): boolean {
    const event = seal(session.keys.hostToTab, session.counter, session.outChannel, writeHostFrame(frame));
    session.counter += 1;
    return session.lane.enqueue(hostKind(frame.kind), event);
  }

  /** An `end` (R25): every session, one caller's or one session, closed at once. */
  end(end: End): void {
    const named = [...this.sessions.values()].filter(
      (each) =>
        end.scp === 'all' || (end.scp === 'cal' && each.cal === end.cal) || (end.scp === 'sid' && each.sid === end.sid),
    );
    named.forEach((each) => {
      this.close(each, 'end');
    });
  }

  /** Every session closed: `live off`, a capped host, an unbound one, the daemon's stop. */
  closeAll(reason: CloseReason): void {
    [...this.sessions.values()].forEach((each) => {
      this.close(each, reason);
    });
  }

  private close(session: Session, reason: CloseReason): void {
    if (this.sessions.get(session.sid) !== session) return;
    this.sessions.delete(session.sid);
    session.timers.forEach((cancel) => {
      cancel();
    });
    session.timers.clear();
    session.lane.remove();
    if (session.subscribed) this.deps.unsubscribe(session.inChannel);
    if (session.opened) this.deps.channels?.closed(session.sid);
    this.deps.logger.info('cloud.session_closed', { reason, open: this.sessions.size });
    this.deps.changed(this.sessions.size);
  }
}
