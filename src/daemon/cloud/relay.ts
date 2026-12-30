// The host's relay (Cloud Connect 2, the web plan's "The host's states", "Renewal", "How a session starts"; R15, R17,
// R21, R25, R40, R42, R49): the doorbell, its one connection to AppSync, the relay token, and the sessions on it.
//
// - Bound with live on (the default, D-0020 (a)), the host asks the mint for a relay token, connects, and subscribes to
//   its own doorbell, `/bell/<acct>/<hst>`: one connection, one subscription, while no session is open (R17).
// - A lost connection, a refused one and a mint that cannot answer are retried after delays that double from 1 s to
//   5 minutes, with jitter; the connection is made again before AppSync's 24 hours are up. Neither changes the state.
// - The relay token is asked for when connecting, when a ring finds it within 60 s of expiry, every 240 s (or 80% of a
//   shorter life) while a session is open, and to read `grants` again for a ring R16 says to check, at most once in
//   10 s; never while standing by (R42).
// - 404 from the mint: the stage's relay is off (R40); the host holds no doorbell, reports `off` and asks again at each
//   check-in. 429 `capped`: its sessions are closed, its state kept, and nothing asked before `until` (R49). 401
//   `unbound` or `expired`: every session and the connection closed, and the relay stops (R25).
// - `live off` (read from the stored switch within 2 s) closes the doorbell and every session at once and checks in;
//   `live on` opens it and checks in (R21).
// - An open session is the daemon's work, the doorbell alone is not: the lifetime's `begin` is held while any session is
//   open and released when the last closes (R17).

import { randomBytes } from 'node:crypto';

import type { Logger } from '../log.js';
import type { BoundHost } from './binding.js';
import { HostSigner } from './client.js';
import { MS_PER_SECOND } from './fields.js';
import type { ApiSink } from './api-frames.js';
import type { Grant, RelayGrant, RelayTokenAnswer, RequestRelayToken } from './relay-api.js';
import { newHostSessionKey } from './relay-crypto.js';
import type { UsageLifecycle } from './host-usage.js';
import type { Sample } from './relay-frames.js';
import { checkNotice, type Own, type RelayKeys } from './relay-notice.js';
import {
  HostSessions,
  type ChannelHook,
  type DropReason,
  type InferenceHook,
  type UsageHook,
} from './relay-sessions.js';
import type { RelayFiles, RelaySettings, RelayStatus, SharedPerson } from './relay-settings.js';
import { sharedUserOf } from './channel-content.js';
import {
  PublishScheduler,
  RelayConnection,
  type OpenSocket,
  type RefusalCode,
  type RelayClock,
} from './relay-socket.js';
import { reported, transition, type HostEvent, type HostState } from './relay-state.js';

/** R17: reconnect delays double from 1 s to 5 minutes, with jitter. */
export const FIRST_RECONNECT_MS = 1_000;
export const MAX_RECONNECT_MS = 300_000;
/** A connection is made again this long after it opened: before AppSync's 24 hours. */
export const RECONNECT_BEFORE_MS = 82_800_000;
/** R42: a ring finding the token this close to its expiry renews it first. */
const RENEW_WITHIN_MS = 60_000;
/** A dropped notice's reason is logged at most once in this long; the rest are counted, and said in the next line. */
const NOTICE_LOG_EVERY_MS = 60_000;
/** R42: the renewal while a session is open, and at most 80% of a shorter life. */
export const SESSION_RENEW_MS = 240_000;
const RENEW_SHARE = 0.8;
/** R42 and CC5's R45: a renewal for `grants` at most once in 10 s (the sessions judge the list's 60 s). */
const GRANTS_RENEW_FLOOR_MS = 10_000;
/** R21: the stored switch is read this often, so `live off` closes everything within 5 s. */
export const SETTINGS_POLL_MS = 2_000;
const DOUBLING = 2;
const JITTER_SHARE = 0.25;

export interface RelayDeps {
  readonly clock: RelayClock;
  readonly logger: Logger;
  /** The binding as it is now: the host token a check-in renewed is read again before each request. */
  readonly readHost: () => Promise<BoundHost | undefined>;
  readonly files: Pick<RelayFiles, 'settings' | 'writeStatus'>;
  readonly requestToken: RequestRelayToken;
  readonly open: OpenSocket;
  /** A number in [0, 1). */
  readonly random: () => number;
  /** A check-in at once (the host's states). */
  readonly checkinNow: () => void;
  /** The daemon's lifetime: work held while a session is open (R17). */
  readonly begin: () => () => void;
  readonly caps: () => { readonly memory: 'vm_stat' | 'os'; readonly unified: boolean };
  readonly sample: () => Promise<Sample | undefined>;
  /** host-facts R13 to R18: the usage figures each console session's samples add. */
  readonly usage?: UsageHook & UsageLifecycle;
  /** Cloud Connect 3's channel relay, told of each session and handed its channel frames. */
  readonly channels?: ChannelHook;
  /** Cloud Connect 6's remote inference: its relay, and the switch at the machine it reads. */
  readonly inference?: RelayInference;
  /** The relay's calls in (docs/plans/chat.md, the Part 2 list S1): handed each console session's API calls and its close. */
  readonly api?: ApiSink;
}

/** What the relay needs of Cloud Connect 6's remote inference (the web plan cloud-connect-inference, R38, R41). */
export interface RelayInference {
  /** Handed every inference session and its frames (InferenceRelay). */
  readonly hook: InferenceHook;
  /** Reads the stored switch for this binding again: at the start, and with the relay's switches every 2 s. */
  readonly refresh: (hostId: string) => Promise<void>;
  /** Whether remote inference is on, as last read. */
  readonly on: () => boolean;
  /** The requests relayed since the daemon started, for `--cloud status` (R41). */
  readonly relayed: () => number;
}

/** The relay's grant as the sessions read it. */
type Held = Own & {
  readonly keys: RelayKeys;
  readonly grants: readonly Grant[];
  readonly ocal: string;
  readonly grantsAt: number;
};

/** The host's relay: `start` once with the binding, `stop` at the daemon's stop. */
export class Relay {
  private state: HostState = 'unbound';
  private host: BoundHost | undefined;
  private settings: RelaySettings | undefined;
  private grant: RelayGrant | undefined;
  /** The grants list as the mint last gave it, before any `end` took a caller out of the held one (T9, R136). */
  private minted: readonly Grant[] = [];
  /** When the last token answer arrived, by the monotonic clock (`elapsed`). */
  private tokenAt = 0;
  /** When the held grants list arrived, by the monotonic clock (CC5's R45). */
  private grantsAt = 0;
  private lastGrantsRenewal = Number.NEGATIVE_INFINITY;
  private connection: RelayConnection | undefined;
  private scheduler: PublishScheduler | undefined;
  private sessions: HostSessions | undefined;
  private relayOff = false;
  private capped: RelayStatus['capped'];
  private subscribedAt: string | undefined;
  private failures = 0;
  private stopped = false;
  private connecting = false;
  private release: (() => void) | undefined;
  private readonly timers = new Map<string, () => void>();
  private signer: HostSigner | undefined;
  /** The relayed count the last status carried: a change is written at the next settings poll (CC6's R41). */
  private relayedWritten = 0;
  /** The last status write begun: the next waits for it (one at a time, in order). */
  private statusWritten: Promise<void> = Promise.resolve();
  readonly drops = new Map<DropReason | 'notice', number>();
  /** Each reason a notice was dropped for: when it was last logged, and how many were dropped since. */
  private readonly noticeLogged = new Map<string, { readonly at: number; skipped: number }>();

  /** What the last check-in said, `undefined` until one has asked. */
  private lastReported: 'listening' | 'off' | undefined;

  constructor(private readonly deps: RelayDeps) {}

  /**
   * What a check-in reports (R22, R40): `off` while the stage's relay is off or live is off, else `listening`. It is
   * asked once for each check-in, and the answer is kept, so that `start` can tell a first check-in that went out
   * before the settings were read.
   */
  checkinState(): 'listening' | 'off' {
    this.lastReported = this.stateToReport();
    return this.lastReported;
  }

  private stateToReport(): 'listening' | 'off' {
    return this.relayOff ? 'off' : (reported(this.state) ?? 'off');
  }

  /** Whether the last relay token permits channels for this host's account (the web plan cloud-connect-live-channels, R25). */
  get channelsGranted(): boolean {
    return this.grant?.channels === true;
  }

  /** Whether the stage allows file storage for this host's account: the last relay token's `artifacts` (CC4 R2). */
  get artifactsGranted(): boolean {
    return this.grant?.artifacts === true;
  }

  /** The web plan direct-uploads.md R1: the last mint answer offered this account direct uploads. */
  get uploadsGranted(): boolean {
    return this.grant?.uploads === true;
  }

  /**
   * The stage's data bucket's host name, as the last mint answer named it: the one host a file's `PUT` may go to (CC4 R5,
   * debt D280). Undefined while no token is held, or when the mint named none.
   */
  get bucket(): string | undefined {
    return this.grant?.bucket;
  }

  /**
   * CC5's R14: the operators of the last grants list, the accounts this host is shared with, written into the status
   * only when there is one; none while no token is held.
   */
  private get sharedNow(): SharedPerson[] {
    return this.grant === undefined ? [] : sharedPeople(this.grant);
  }

  /** Whether telemetry is on at the machine, as `asha --cloud telemetry on|off` stored it (console-live-fields R11). */
  get telemetryOn(): boolean {
    return this.settings?.telemetry === true;
  }

  /** CC5's R27: whether sharing is on at the machine, for the check-in. */
  get sharingOn(): boolean {
    return this.settings?.sharing === true;
  }

  get grants(): readonly Grant[] {
    return this.grant?.grants ?? [];
  }

  /**
   * The grants list as the mint last gave it (T9, R136): an `end` of a caller takes them out of `grants` at once, and
   * not out of this, since an `end` also comes for a sign-out where the share stands; only the mint's next answer does.
   */
  get mintedGrants(): readonly Grant[] {
    return this.minted;
  }

  /** The number of sessions open now. */
  get openSessions(): number {
    return this.sessions?.size ?? 0;
  }

  /** At each check-in (R40): a stage whose relay was off is asked again. */
  atCheckin(): void {
    if (this.relayOff && this.state === 'standing_by' && !this.stopped) void this.connect();
  }

  /**
   * Starts with the binding read: live on opens the doorbell, live off holds none. The daemon's own first check-in is
   * built from the binding file alone and can go out before the settings are read here, reporting `off` for an hour
   * (seen on the studio, 2026-11-29): when it did, and the state read here differs, one more check-in is asked for;
   * when none has been built yet, the first one reports the state and none is asked for.
   */
  async start(): Promise<void> {
    const host = await this.deps.readHost();
    if (host === undefined || this.stopped) return;
    this.host = host;
    this.signer = new HostSigner(host.key.privateKey, () => this.deps.clock.now());
    this.settings = await this.deps.files.settings(host.binding.hostId);
    await this.deps.inference?.refresh(host.binding.hostId);
    // Fleet-readings R2: the daemon already started the one sampler; this start is the same sampler for a relay on its own.
    await this.deps.usage?.start();
    this.state = this.settings.live ? 'standing_by' : 'off';
    if (this.lastReported !== undefined && this.lastReported !== this.stateToReport()) this.deps.checkinNow();
    this.every('settings', SETTINGS_POLL_MS, () => this.poll());
    await this.writeStatus();
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.timers.forEach((cancel) => {
      cancel();
    });
    this.timers.clear();
    this.deps.usage?.stop();
    // Each open page is told, so it does not go on showing a server that has gone (the web plan live-resilience R25).
    this.closeAll('stopping');
    await this.sessions?.byesSaid();
    this.closeDoorbell();
    await this.writeStatus();
  }

  private every(name: string, ms: number, run: () => Promise<void>): void {
    this.later(name, ms, () => {
      void this.runThenRepeat(name, ms, run);
    });
  }

  private async runThenRepeat(name: string, ms: number, run: () => Promise<void>): Promise<void> {
    await run();
    if (!this.stopped) this.every(name, ms, run);
  }

  private later(name: string, ms: number, run: () => void): void {
    this.timers.get(name)?.();
    this.timers.set(
      name,
      this.deps.clock.schedule(() => {
        this.timers.delete(name);
        if (!this.stopped) run();
      }, ms),
    );
  }

  private cancel(name: string): void {
    this.timers.get(name)?.();
    this.timers.delete(name);
  }

  /** The stored switches, read again (R21): a change of `live` applied at once. */
  private async poll(): Promise<void> {
    const host = this.host;
    if (host === undefined) return;
    let settings: RelaySettings;
    try {
      settings = await this.deps.files.settings(host.binding.hostId);
    } catch (error) {
      this.deps.logger.error('cloud.relay_settings_unreadable', { error });
      return;
    }
    const before = this.settings;
    this.settings = settings;
    // CC5's R13: sharing turned off at the machine closes every shared session, with no request to the website; a
    // change either way is checked in at once (R27).
    if (!settings.sharing) this.sessions?.closeShared();
    if (before !== undefined && before.sharing !== settings.sharing) this.deps.checkinNow();
    await this.pollInference(host.binding.hostId);
    // Fleet-readings R5: the grant event, raised within this poll of a change of the switch, the binding or its agreement.
    await this.deps.usage?.grantChanged();
    if (before?.live === settings.live) return;
    this.apply(settings.live ? 'live_on' : 'live_off');
  }

  /**
   * CC6's R38, R41: the inference switch read again; turned off, every inference session is closed (within 5 s of the
   * command: the poll's 2 s and the close); a changed relayed count written into the status.
   */
  private async pollInference(hostId: string): Promise<void> {
    const inference = this.deps.inference;
    if (inference === undefined) return;
    const wasOn = inference.on();
    await inference.refresh(hostId);
    if (wasOn && !inference.on()) this.sessions?.closeInference();
    if (inference.relayed() !== this.relayedWritten) await this.writeStatus();
  }

  /** One event through the state table (R15), its actions done. */
  private apply(event: HostEvent): void {
    const next = transition(this.state, event);
    this.state = next.state;
    next.actions.forEach((action) => {
      if (action === 'open_doorbell') void this.connect();
      if (action === 'close_doorbell') this.closeDoorbell();
      if (action === 'close_sessions') this.closeAll('closed');
      if (action === 'checkin') this.deps.checkinNow();
    });
    void this.writeStatus();
  }

  private closeAll(reason: 'closed' | 'stopping'): void {
    this.sessions?.closeAll(reason);
  }

  private closeDoorbell(): void {
    this.cancel('reconnect');
    this.cancel('renew');
    this.connection?.close();
    this.connection = undefined;
    this.scheduler = undefined;
    this.sessions = undefined;
    this.subscribedAt = undefined;
    this.relayOff = false;
  }

  /**
   * Whether a doorbell connection is held now. A method, not a read of the field inline: after an `await`, the field
   * may have been cleared by `lost` or `closeDoorbell`, which the type checker's narrowing from before it cannot see.
   */
  private holdsDoorbell(): boolean {
    return this.connection !== undefined;
  }

  private wantsDoorbell(): boolean {
    return !this.stopped && (this.state === 'standing_by' || this.state === 'in_session');
  }

  /** Asks the mint for a token (R42), the binding's token read fresh; a clock skew corrected and asked once more. */
  private async token(): Promise<RelayTokenAnswer> {
    const host = await this.deps.readHost();
    const signer = this.signer;
    if (host === undefined || signer === undefined) return { kind: 'unbound', code: 'unbound' };
    this.host = host;
    const signal = new AbortController().signal;
    const ask = (): Promise<RelayTokenAnswer> =>
      this.deps.requestToken(host.binding.cloud, host.binding.hostId, signer, host.token, signal);
    const answer = await ask();
    if (answer.kind !== 'clock_skew') return answer;
    signer.correct(answer.serverTime);
    return ask();
  }

  /** A token answer applied: true when a grant is held. */
  private took(answer: RelayTokenAnswer, askedAt: number): boolean {
    if (answer.kind === 'ok') {
      this.grant = answer.grant;
      this.minted = answer.grant.grants;
      // Monotonic: R45's 60 s and the near-expiry renewal are durations (the security review's M2).
      this.tokenAt = this.deps.clock.elapsed();
      this.grantsAt = this.tokenAt;
      this.capped = undefined;
      this.relayOff = false;
      // CC5's R11 and R44: the sessions of a `cal` no longer listed close; a mark the answer clears goes.
      this.sessions?.renewed(askedAt);
      void this.writeStatus();
      return true;
    }
    if (answer.kind === 'off') {
      this.relayOff = true;
      this.closeAll('closed');
      this.deps.logger.info('cloud.relay_off', {});
    } else if (answer.kind === 'capped') this.cappedUntil(answer.scope, answer.until);
    else if (answer.kind === 'unbound') this.unbound(answer.code);
    else this.deps.logger.error('cloud.relay_token_failed', { error: new Error(describeAnswer(answer)) });
    return false;
  }

  /** R49: sessions closed, the state kept, nothing asked before `until`, and one token asked at it. */
  private cappedUntil(scope: 'server' | 'account' | 'caller', until: string): void {
    this.capped = { scope, until };
    this.closeAll('closed');
    this.deps.logger.warn('cloud.relay_capped', { scope, until });
    // A timer of its own: the 23-hour reconnect and a lost connection's retries go on, and ask for nothing until then.
    // At `until` the doorbell is made again whether or not it is still held, since `connect` does nothing for a held
    // one and the cap is cleared only by the token it asks for.
    this.later('capped', Math.max(0, Date.parse(until) - this.deps.clock.now()), () => {
      this.reconnect();
    });
  }

  /** R49: true while a cap's `until` is still ahead, so that nothing asks the mint for a token. */
  private cappedNow(): boolean {
    return this.capped !== undefined && Date.parse(this.capped.until) > this.deps.clock.now();
  }

  private unbound(code: 'unbound' | 'expired'): void {
    this.deps.logger.warn('cloud.relay_unbound', { reason: code });
    // T9 (R183): an unbound host holds no grant. The website's access reads `off` at its next tick, which ends every
    // session key, and the shared people the mint listed have left, whose held prompts go.
    this.grant = undefined;
    this.minted = [];
    this.apply('token_refused');
    this.stopped = true;
    this.timers.forEach((cancel) => {
      cancel();
    });
    this.timers.clear();
  }

  /** The doorbell: a token, the connection, the subscription; on any failure a retry after a growing delay. */
  private async connect(): Promise<void> {
    if (!this.wantsDoorbell() || this.connecting || this.connection?.isOpen === true || this.cappedNow()) return;
    this.connecting = true;
    try {
      const askedAt = this.deps.clock.now();
      const answer = await this.token();
      if (!this.took(answer, askedAt)) {
        // A second clock_skew after the correction is retried as a failure is: the doorbell is never left unasked.
        if (
          answer.kind === 'unavailable' ||
          answer.kind === 'unreachable' ||
          answer.kind === 'failed' ||
          answer.kind === 'clock_skew'
        )
          this.retry('mint');
        return;
      }
      await this.open();
    } finally {
      this.connecting = false;
      await this.writeStatus();
    }
  }

  private async open(): Promise<void> {
    const grant = this.grant;
    if (grant === undefined || !this.wantsDoorbell()) return;
    let connection: RelayConnection;
    try {
      connection = await RelayConnection.connect(
        {
          open: this.deps.open,
          clock: this.deps.clock,
          random: randomBytes,
          logger: this.deps.logger,
          role: 'doorbell',
        },
        grant.hosts,
        grant.token,
      );
    } catch (error) {
      this.deps.logger.warn('cloud.relay_connect_failed', {
        detail: error instanceof Error ? error.message : String(error),
      });
      this.retry('connect_failed');
      return;
    }
    if (!this.wantsDoorbell()) {
      connection.close();
      return;
    }
    this.connection = connection;
    this.scheduler = new PublishScheduler({
      clock: this.deps.clock,
      random: this.deps.random,
      publish: (channel, events, token) => connection.publish(channel, events, token),
    });
    this.sessions = this.newSessions(connection);
    connection.onLost(() => {
      this.lost();
    });
    const bell = `/bell/${grant.acct}/${grant.hst}`;
    const subscribed = await connection.subscribe(bell, grant.token, (event) => {
      void this.notice(event);
    });
    if (this.connection !== connection) {
      // Lost while subscribing (its loss logged, and its reconnect scheduled, by `lost`), or closed by `live off`, a
      // cap or a stop: nothing of the doorbell that replaced it to close. A doorbell still wanted with none held and no
      // reconnect scheduled (`live off` then `live on` while this subscribe waited, whose `connect` this one's held off)
      // is made again.
      this.deps.logger.info('cloud.doorbell_subscribe_ended', { outcome: subscribed.ok ? 'ok' : subscribed.code });
      if (!this.holdsDoorbell() && !this.timers.has('reconnect')) this.retry('subscribe_ended');
      return;
    }
    if (!subscribed.ok) {
      this.unsubscribed(subscribed.code);
      return;
    }
    this.failures = 0;
    this.subscribedAt = new Date(this.deps.clock.now()).toISOString();
    this.later('reconnect', RECONNECT_BEFORE_MS, () => {
      this.reconnect();
    });
  }

  /**
   * The doorbell subscribe failed on a connection still held: `no_answer` (AppSync said nothing within 10 s) is not a
   * refusal; any other code is AppSync's own answer. The doorbell is closed, then capped or made again.
   */
  private unsubscribed(code: RefusalCode): void {
    if (code === 'no_answer') this.deps.logger.warn('cloud.doorbell_unanswered', {});
    else this.deps.logger.warn('cloud.doorbell_refused', { code });
    this.closeDoorbell();
    if (code === 'capped') this.cappedUntil('server', nextUtcMidnight(this.deps.clock.now()));
    else this.retry(code === 'no_answer' ? 'unanswered' : 'refused');
  }

  private newSessions(connection: RelayConnection): HostSessions {
    const host = this.host;
    const scheduler = this.scheduler;
    if (host === undefined || scheduler === undefined) throw new Error('the relay made sessions before its connection');
    return new HostSessions({
      clock: this.deps.clock,
      logger: this.deps.logger,
      identity: host.key.privateKey,
      newKey: () => newHostSessionKey(),
      own: () => this.held(),
      hostToken: () => this.grant?.token ?? '',
      subscribe: (channel, onEvent) => connection.subscribe(channel, this.grant?.token ?? '', onEvent),
      unsubscribe: (channel, late) => {
        connection.unsubscribe(channel, late);
      },
      lane: (lane) => scheduler.add(lane),
      renewForGrants: () => this.renewForGrants(),
      sharing: () => this.settings?.sharing === true,
      publishCapped: () => {
        void this.renew();
      },
      telemetry: () => this.settings?.telemetry === true,
      caps: this.deps.caps,
      sample: this.deps.sample,
      changed: (count) => {
        this.sessionsChanged(count);
      },
      ...(this.deps.usage === undefined ? {} : { usage: this.deps.usage }),
      ...(this.deps.channels === undefined ? {} : { channels: this.deps.channels }),
      ...(this.deps.inference === undefined ? {} : { inference: this.deps.inference.hook }),
      ...(this.deps.api === undefined ? {} : { api: this.deps.api }),
    });
  }

  private held(): Held {
    const grant = this.grant;
    if (grant === undefined) throw new Error('the relay has no grant');
    return {
      stage: grant.stage,
      acct: grant.acct,
      hst: grant.hst,
      keys: grant.keys,
      grants: grant.grants,
      ocal: grant.ocal,
      grantsAt: this.grantsAt,
    };
  }

  /** A session opened or closed: the state, the renewal and the daemon's lifetime follow (R17, R42). */
  private sessionsChanged(count: number): void {
    if (count > 0 && this.state === 'standing_by') this.apply('ring');
    if (count > 0 && this.release === undefined) {
      this.release = this.deps.begin();
      this.scheduleRenewal();
    }
    if (count === 0) {
      this.release?.();
      this.release = undefined;
      this.cancel('renew');
      if (this.state === 'in_session') this.apply('sessions_closed');
    }
    void this.writeStatus();
  }

  private renewEveryMs(): number {
    const life = (this.grant?.lifetimeSeconds ?? 0) * MS_PER_SECOND;
    return Math.min(SESSION_RENEW_MS, life * RENEW_SHARE);
  }

  private scheduleRenewal(): void {
    this.later('renew', this.renewEveryMs(), () => {
      void this.renewThenRepeat();
    });
  }

  private async renewThenRepeat(): Promise<void> {
    await this.renew();
    if (this.openSessions > 0) this.scheduleRenewal();
  }

  /** One renewal (R42): true when a new grant is held. */
  private async renew(): Promise<boolean> {
    const askedAt = this.deps.clock.now();
    const answer = await this.token();
    return this.took(answer, askedAt);
  }

  /**
   * R16, R42 and CC5's R45: a renewal to read `grants` and `ocal` again, at most once in 10 s. The sessions decide
   * when one is needed (a list over 60 s old, a `cal` not in it, an owner's ring that is not `ocal`, a mark).
   */
  private async renewForGrants(): Promise<boolean> {
    const now = this.deps.clock.elapsed();
    if (now - this.lastGrantsRenewal < GRANTS_RENEW_FLOOR_MS) return false;
    this.lastGrantsRenewal = now;
    return this.renew();
  }

  private count(reason: DropReason | 'notice'): void {
    this.drops.set(reason, (this.drops.get(reason) ?? 0) + 1);
  }

  /**
   * A doorbell notice dropped: counted `notice`, and logged with why (the check's word, or `capped`), never the notice;
   * the first of each reason, then at most one a minute with `skipped`, those dropped since (the stage run
   * stg-mxsuaig2-0c3319: every drop the daemon only counted is also logged).
   */
  private noticeDropped(reason: string): void {
    this.count('notice');
    const now = this.deps.clock.elapsed();
    const last = this.noticeLogged.get(reason);
    if (last !== undefined && now - last.at < NOTICE_LOG_EVERY_MS) {
      last.skipped += 1;
      return;
    }
    this.noticeLogged.set(reason, { at: now, skipped: 0 });
    this.deps.logger.warn('cloud.notice_dropped', { reason, skipped: last?.skipped ?? 0 });
  }

  /** One event on the doorbell subscription (R38): a ring or an end, checked; anything else dropped and counted. */
  private async notice(event: unknown): Promise<void> {
    const grant = this.grant;
    const sessions = this.sessions;
    if (grant === undefined || sessions === undefined || !this.wantsDoorbell()) return;
    const notice = checkNotice(event, grant.keys, this.held(), this.deps.clock.now());
    if ('problem' in notice) {
      this.noticeDropped(notice.problem);
      return;
    }
    if (notice.knd === 'end') {
      // CC5's R54: the caller leaves the shared-with list at once, and the mint is asked whether the grant stands.
      if (sessions.end(notice) && notice.scp === 'cal' && this.unshare(notice.cal)) void this.confirmGrants();
      return;
    }
    if (this.capped !== undefined) {
      this.noticeDropped('capped');
      return;
    }
    if (this.deps.clock.elapsed() >= this.tokenAt + grant.lifetimeSeconds * MS_PER_SECOND - RENEW_WITHIN_MS) {
      if (!(await this.renew())) return;
    }
    await sessions.ring(notice);
  }

  /**
   * CC5's R9, R14 and R54: a caller an `end` that was acted on names leaves the held grants list at once, and the
   * status is written, so `asha --cloud status` stops listing a revoked person without waiting for a token answer. It
   * only ever takes a caller out: a later answer from the mint is the one thing that names them again (R44). True
   * when the list named the caller.
   */
  private unshare(cal: string): boolean {
    const grant = this.grant;
    if (grant === undefined || !grant.grants.some((each) => each.cal === cal)) return false;
    this.grant = { ...grant, grants: grant.grants.filter((each) => each.cal !== cal) };
    void this.writeStatus();
    return true;
  }

  /**
   * CC5's R54: after an `end` of one caller the list named, it is read again from the mint, since an `end` is also what an
   * account's recovery sends for a grant that stands, and the host cannot tell the two apart: without the answer the
   * status would leave out a person who can still open a session. It is one of R45's renewals, at most one in 10 s:
   * when the floor refuses it, it is asked once more when the floor has passed.
   */
  private async confirmGrants(): Promise<void> {
    const wait = this.lastGrantsRenewal + GRANTS_RENEW_FLOOR_MS - this.deps.clock.elapsed();
    if (wait <= 0) {
      await this.renewForGrants();
      return;
    }
    // Asked again, not renewed: a timer may fire a moment short of its time by the monotonic clock (Node's is libuv's
    // cached loop time), and the floor would then refuse it with nothing left to ask once more (T9, R136).
    this.later('confirm-grants', wait, () => {
      void this.confirmGrants();
    });
  }

  /**
   * The connection was lost (logged by it, `cloud.relay_connection_lost`): sessions end with it (their tabs start new
   * ones), and the doorbell is made again, its subscription with it.
   */
  private lost(): void {
    this.deps.logger.info('cloud.doorbell_lost', { sessions: this.openSessions });
    this.closeAll('closed');
    this.connection = undefined;
    this.sessions = undefined;
    this.scheduler = undefined;
    this.subscribedAt = undefined;
    this.retry('lost');
  }

  /** Before AppSync's 24 hours: a new connection and subscription, the old one closed. */
  private reconnect(): void {
    this.closeAll('closed');
    this.closeDoorbell();
    void this.connect();
  }

  /** R17: 1 s doubling to 5 minutes, with up to a quarter more at random; logged with what it follows. */
  private retry(after: 'mint' | 'connect_failed' | 'refused' | 'unanswered' | 'lost' | 'subscribe_ended'): void {
    if (!this.wantsDoorbell()) return;
    const base = Math.min(MAX_RECONNECT_MS, FIRST_RECONNECT_MS * DOUBLING ** this.failures);
    this.failures += 1;
    const delayMs = Math.round(base * (1 + JITTER_SHARE * this.deps.random()));
    this.deps.logger.info('cloud.relay_reconnect_scheduled', { after, delayMs, failures: this.failures });
    this.later('reconnect', delayMs, () => {
      void this.connect();
    });
  }

  /**
   * Writes the status, one write at a time and each built when its turn comes: two writes begun together (a session
   * closed by an `end`, and the caller that `end` takes out of the list) would otherwise each rename a file over the
   * other's, and the older picture could land last.
   */
  private writeStatus(): Promise<void> {
    this.statusWritten = this.statusWritten.then(() => this.writeStatusNow());
    return this.statusWritten;
  }

  /** One status write; a failure is logged here and never rejects, so the chain of writes goes on. */
  private async writeStatusNow(): Promise<void> {
    const host = this.host;
    if (host === undefined || this.state === 'unbound') return;
    const status: RelayStatus = {
      hostId: host.binding.hostId,
      at: new Date(this.deps.clock.now()).toISOString(),
      state: this.state,
      sessions: this.openSessions,
      ...(this.subscribedAt === undefined ? {} : { subscribedAt: this.subscribedAt }),
      ...(this.relayOff ? { relayOff: true } : {}),
      ...(this.capped === undefined ? {} : { capped: this.capped }),
      ...(this.sharedNow.length === 0 ? {} : { shared: this.sharedNow }),
      ...(this.deps.inference === undefined ? {} : { relayed: this.deps.inference.relayed() }),
    };
    this.relayedWritten = status.relayed ?? 0;
    try {
      await this.deps.files.writeStatus(status);
    } catch (error) {
      this.deps.logger.error('cloud.relay_status_failed', { error });
    }
  }
}

/** CC5's R14: the grants list's operators (never the owner's `ocal`; each `cal` checked by the parser), with the daemon user each posts as (R12). */
function sharedPeople(grant: RelayGrant): SharedPerson[] {
  return grant.grants
    .filter((each) => each.role === 'operator' && each.cal !== grant.ocal)
    .map((each) => ({ userName: each.userName, role: 'operator' as const, user: sharedUserOf(each.cal) }));
}

/** The next 00:00 UTC after `ms`, ISO 8601. */
function nextUtcMidnight(ms: number): string {
  const day = new Date(ms);
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1)).toISOString();
}

/** A failed answer in a line for the log: never a token or key. */
function describeAnswer(answer: RelayTokenAnswer): string {
  if (answer.kind === 'unavailable') return `the mint could not answer now: ${String(answer.status)}`;
  if (answer.kind === 'unreachable') return `cannot reach the mint: ${answer.detail}`;
  if (answer.kind === 'failed') return answer.detail;
  return answer.kind;
}
