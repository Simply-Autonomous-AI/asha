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
import type { Grant, RelayGrant, RelayTokenAnswer, RequestRelayToken } from './relay-api.js';
import { newHostSessionKey } from './relay-crypto.js';
import type { Sample } from './relay-frames.js';
import { checkNotice, type Own, type RelayKeys } from './relay-notice.js';
import { HostSessions, type ChannelHook, type DropReason } from './relay-sessions.js';
import type { RelayFiles, RelaySettings, RelayStatus } from './relay-settings.js';
import { PublishScheduler, RelayConnection, type OpenSocket, type RelayClock } from './relay-socket.js';
import { reported, transition, type HostEvent, type HostState } from './relay-state.js';

/** R17: reconnect delays double from 1 s to 5 minutes, with jitter. */
export const FIRST_RECONNECT_MS = 1_000;
export const MAX_RECONNECT_MS = 300_000;
/** A connection is made again this long after it opened: before AppSync's 24 hours. */
export const RECONNECT_BEFORE_MS = 82_800_000;
/** R42: a ring finding the token this close to its expiry renews it first. */
const RENEW_WITHIN_MS = 60_000;
/** R42: the renewal while a session is open, and at most 80% of a shorter life. */
export const SESSION_RENEW_MS = 240_000;
const RENEW_SHARE = 0.8;
/** R42: a renewal for `grants` at most once in 10 s, and only when the list is older than 60 s. */
const GRANTS_RENEW_FLOOR_MS = 10_000;
const GRANTS_FRESH_MS = 60_000;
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
  /** Cloud Connect 3's channel relay, told of each session and handed its channel frames. */
  readonly channels?: ChannelHook;
}

/** The relay's grant as the sessions read it. */
type Held = Own & { readonly keys: RelayKeys; readonly grants: readonly Grant[] };

/** The host's relay: `start` once with the binding, `stop` at the daemon's stop. */
export class Relay {
  private state: HostState = 'unbound';
  private host: BoundHost | undefined;
  private settings: RelaySettings | undefined;
  private grant: RelayGrant | undefined;
  private tokenAt = 0;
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
  readonly drops = new Map<DropReason | 'notice', number>();

  constructor(private readonly deps: RelayDeps) {}

  /** What a check-in reports (R22, R40): `off` while the stage's relay is off or live is off, else `listening`. */
  checkinState(): 'listening' | 'off' {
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

  /** The stage the last relay token is for, which names its bucket (CC4 R5); undefined while none is held. */
  get stage(): 'beta' | 'prod' | undefined {
    return this.grant?.stage;
  }

  /** The accounts this host is shared with, from the last relay token: none while no token is held. */
  get grants(): readonly Grant[] {
    return this.grant?.grants ?? [];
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
   * Starts with the binding read: live on opens the doorbell, live off holds none. The daemon's own first check-in
   * reports the state, so starting asks for no check-in of its own.
   */
  async start(): Promise<void> {
    const host = await this.deps.readHost();
    if (host === undefined || this.stopped) return;
    this.host = host;
    this.signer = new HostSigner(host.key.privateKey, () => this.deps.clock.now());
    this.settings = await this.deps.files.settings(host.binding.hostId);
    this.state = this.settings.live ? 'standing_by' : 'off';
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
    this.closeAll('closed');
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
    if (before?.live === settings.live) return;
    this.apply(settings.live ? 'live_on' : 'live_off');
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

  private closeAll(reason: 'closed'): void {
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
  private took(answer: RelayTokenAnswer): boolean {
    if (answer.kind === 'ok') {
      this.grant = answer.grant;
      this.tokenAt = this.deps.clock.now();
      this.grantsAt = this.tokenAt;
      this.capped = undefined;
      this.relayOff = false;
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

  /** R49: sessions closed, the state kept, nothing asked before `until`. */
  private cappedUntil(scope: 'server' | 'account' | 'caller', until: string): void {
    this.capped = { scope, until };
    this.closeAll('closed');
    this.deps.logger.warn('cloud.relay_capped', { scope, until });
    this.later('reconnect', Math.max(0, Date.parse(until) - this.deps.clock.now()), () => {
      void this.connect();
    });
  }

  private unbound(code: 'unbound' | 'expired'): void {
    this.deps.logger.warn('cloud.relay_unbound', { reason: code });
    this.apply('token_refused');
    this.stopped = true;
    this.timers.forEach((cancel) => {
      cancel();
    });
    this.timers.clear();
  }

  /** The doorbell: a token, the connection, the subscription; on any failure a retry after a growing delay. */
  private async connect(): Promise<void> {
    if (!this.wantsDoorbell() || this.connecting || this.connection?.isOpen === true) return;
    this.connecting = true;
    try {
      const answer = await this.token();
      if (!this.took(answer)) {
        if (answer.kind === 'unavailable' || answer.kind === 'unreachable' || answer.kind === 'failed') this.retry();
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
        { open: this.deps.open, clock: this.deps.clock, random: randomBytes },
        grant.hosts,
        grant.token,
      );
    } catch (error) {
      this.deps.logger.warn('cloud.relay_connect_failed', {
        detail: error instanceof Error ? error.message : String(error),
      });
      this.retry();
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
    if (!subscribed.ok) {
      this.deps.logger.warn('cloud.doorbell_refused', { code: subscribed.code });
      this.closeDoorbell();
      if (subscribed.code === 'capped') this.cappedUntil('server', nextUtcMidnight(this.deps.clock.now()));
      else this.retry();
      return;
    }
    this.failures = 0;
    this.subscribedAt = new Date(this.deps.clock.now()).toISOString();
    this.later('reconnect', RECONNECT_BEFORE_MS, () => {
      this.reconnect();
    });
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
      unsubscribe: (channel) => {
        connection.unsubscribe(channel);
      },
      lane: (lane) => scheduler.add(lane),
      renewForGrants: () => this.renewForGrants(),
      publishCapped: () => {
        void this.renew();
      },
      telemetry: () => this.settings?.telemetry === true,
      caps: this.deps.caps,
      sample: this.deps.sample,
      changed: (count) => {
        this.sessionsChanged(count);
      },
      ...(this.deps.channels === undefined ? {} : { channels: this.deps.channels }),
    });
  }

  private held(): Held {
    const grant = this.grant;
    if (grant === undefined) throw new Error('the relay has no grant');
    return { stage: grant.stage, acct: grant.acct, hst: grant.hst, keys: grant.keys, grants: grant.grants };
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
    const answer = await this.token();
    return this.took(answer);
  }

  /** R16, R42: a renewal to read `grants` again, at most once in 10 s and only when the list is over 60 s old. */
  private async renewForGrants(): Promise<boolean> {
    const now = this.deps.clock.now();
    if (now - this.grantsAt <= GRANTS_FRESH_MS || now - this.lastGrantsRenewal < GRANTS_RENEW_FLOOR_MS) return false;
    this.lastGrantsRenewal = now;
    return this.renew();
  }

  private count(reason: DropReason | 'notice'): void {
    this.drops.set(reason, (this.drops.get(reason) ?? 0) + 1);
  }

  /** One event on the doorbell subscription (R38): a ring or an end, checked; anything else dropped and counted. */
  private async notice(event: unknown): Promise<void> {
    const grant = this.grant;
    const sessions = this.sessions;
    if (grant === undefined || sessions === undefined || !this.wantsDoorbell()) return;
    const notice = checkNotice(event, grant.keys, this.held(), this.deps.clock.now());
    if ('problem' in notice) {
      this.count('notice');
      return;
    }
    if (notice.knd === 'end') {
      sessions.end(notice);
      return;
    }
    if (this.capped !== undefined) {
      this.count('notice');
      return;
    }
    if (this.deps.clock.now() >= this.tokenAt + grant.lifetimeSeconds * MS_PER_SECOND - RENEW_WITHIN_MS) {
      if (!(await this.renew())) return;
    }
    await sessions.ring(notice);
  }

  /** The connection was lost: sessions end with it (their tabs start new ones), and the doorbell is made again. */
  private lost(): void {
    this.closeAll('closed');
    this.connection = undefined;
    this.sessions = undefined;
    this.scheduler = undefined;
    this.subscribedAt = undefined;
    this.retry();
  }

  /** Before AppSync's 24 hours: a new connection and subscription, the old one closed. */
  private reconnect(): void {
    this.closeAll('closed');
    this.closeDoorbell();
    void this.connect();
  }

  /** R17: 1 s doubling to 5 minutes, with up to a quarter more at random. */
  private retry(): void {
    if (!this.wantsDoorbell()) return;
    const base = Math.min(MAX_RECONNECT_MS, FIRST_RECONNECT_MS * DOUBLING ** this.failures);
    this.failures += 1;
    this.later('reconnect', Math.round(base * (1 + JITTER_SHARE * this.deps.random())), () => {
      void this.connect();
    });
  }

  private async writeStatus(): Promise<void> {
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
    };
    try {
      await this.deps.files.writeStatus(status);
    } catch (error) {
      this.deps.logger.error('cloud.relay_status_failed', { error });
    }
  }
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
