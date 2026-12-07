// The bound daemon's idle check-in (Cloud Connect 1, docs/plans/archive/cloud-connect-binding.md; the web plan's R20, R22,
// R24, R52, "The idle check-in"). One loop, never overlapping itself:
//
// - At the daemon's start, it reads the binding. None: it stops there — an unbound daemon makes no request to the cloud
//   at all (R21) — and arms nothing.
// - Bound: it checks in at once, then at the interval the cloud's last answer gave (3,600 or 14,400 s), with no random
//   delay (the owner, 2026-11-26). Before each check-in it reads the binding again, so `--login` and `--logout` take
//   effect on a running daemon without a daemon route; a binding gone stops the loop.
// - `clock_skew`: the offset is learnt and the check-in sent once more at once (R52); the schedule goes on either way.
// - `unbound` or `expired`: the loop stops, the binding's key and token are removed (nothing that could be replayed is
//   kept), and the daemon's log and `--cloud status` say to run `asha --login` (R24, R46; D-0010).
// - No answer, or an answer outside the contract: logged, then tried again after 60 s, doubling, never past the last
//   interval; after 24 hours without an answered check-in, every 4 hours (R20). Never a tight loop.
//
// Its timers never keep the process alive, and a check-in is not activity: the daemon's idle exit is unchanged.

import type { Logger } from '../log.js';
import type { Schedule } from '../refusal-log/index.js';
import type { BindingStore, BoundHost, CheckinStatus } from './binding.js';
import {
  ACTIVE_INTERVAL_S,
  HostSigner,
  IDLE_INTERVAL_S,
  skewMinutes,
  type CheckinAnswer,
  type CheckinReport,
  type CloudAnswer,
  type CloudClient,
  type CloudFailure,
} from './client.js';
import { MS_PER_SECOND } from './fields.js';
import type { HostHardware } from './host-facts.js';

/** "The machine was used" means within this long (R22), and an unanswered day moves to 4 hours (R20). */
export const DAY_MS = 86_400_000;
/** The first retry after a failed check-in; each next one doubles, up to the last interval. */
const FIRST_RETRY_MS = 60_000;
const HTTP_UNAUTHORIZED = 401;
const HTTP_BAD_REQUEST = 400;
/** Doublings past which the retry stops growing: far past any interval, so only the interval caps it. */
const MAX_DOUBLINGS = 30;
const DOUBLING = 2;

/** What `--cloud status` and the log say when the cloud no longer knows this host (the recovery table). */
export const NO_LONGER_BOUND = 'This server is no longer bound. Run asha --login to bind it again.';

export interface CheckinSchedulerProps {
  readonly store: Pick<BindingStore, 'read' | 'renew' | 'removeIf' | 'writeStatus' | 'readLastUse' | 'writeLastUse'>;
  readonly client: Pick<CloudClient, 'checkin'>;
  /** Its timers: `timerSchedule` in production, never keeping the process alive. */
  readonly schedule: Schedule;
  /** The wall clock, ms. */
  readonly now: () => number;
  readonly logger: Logger;
  /** The check-in's fixed fields (R22). */
  readonly report: { readonly version: string; readonly build: string; readonly platform: string };
  /** When the daemon started, ms: its uptime is counted from it. */
  readonly startedAt: number;
  /** The daemon's last-activity time, ms (its lifetime's accessor). */
  readonly lastActivity: () => number;
  /**
   * The host's state as a check-in reports it (Cloud Connect 2's R22): the relay's `listening` or `off`. Absent where
   * no relay runs, and then `idle`, as Cloud Connect 1 reports it.
   */
  readonly state?: () => CheckinReport['state'];
  /** Cloud Connect 5's R27: whether sharing is on at the machine, where the daemon runs a relay. */
  readonly sharing?: () => boolean;
  /**
   * The machine's description this binding's check-in may carry (docs/plans/archive/host-facts.md R5): undefined where the
   * binding was made before the hardware notice, or nothing could be read. Absent in a test that sends none.
   */
  readonly hardware?: (hostId: string) => Promise<HostHardware | undefined>;
  /** Called after each check-in: the relay asks the mint again there when the stage's relay was off (R40). */
  readonly afterCheckin?: () => void;
}

type Outcome = { readonly next: number } | 'stop';

/** The two refusals that end a binding (R24). */
const ENDING = ['unbound', 'expired'] as const;
type Ending = (typeof ENDING)[number];

function isEnding(code: string): code is Ending {
  return (ENDING as readonly string[]).includes(code);
}

/** What `--cloud status` says of a check-in that threw: never the error's message, which the log holds. */
const DEFECT_DETAIL = "the check-in stopped on an unexpected error; the daemon's log has it (cloud.checkin_failed)";

/** The daemon's check-in loop: `start` once, `stop` when the daemon stops. */
export class CheckinScheduler {
  private ended = false;
  private cancel: (() => void) | undefined;
  private running: Promise<void> | undefined;
  private readonly abort = new AbortController();
  /** The last interval the cloud gave, ms: the retries' ceiling. */
  private intervalMs = ACTIVE_INTERVAL_S * MS_PER_SECOND;
  /** When a check-in was last answered by the cloud (or the daemon started), ms. */
  private lastAnswered: number;
  /** Failed check-ins in a row. */
  private failures = 0;
  /** The clock offset a `clock_skew` taught, kept for every next check-in. */
  private offsetMs = 0;
  /** A binding was found: only a bound daemon keeps its last-use time (an unbound one writes nothing). */
  private bound = false;
  /** The binding the tick in progress read: the status of a tick that throws is written for it. */
  private host: BoundHost | undefined;
  /** A check-in was asked for at once while one was in flight: the next follows it at once. */
  private again = false;
  /** host-facts R6: the cloud refused a check-in that carried `hardware`; none is sent again by this daemon. */
  private hardwareRefused = false;

  constructor(private readonly props: CheckinSchedulerProps) {
    this.lastAnswered = props.startedAt;
  }

  /** The first check-in, at once when bound (R20). */
  start(): void {
    this.run();
  }

  /**
   * A check-in at once (Cloud Connect 2's host states: `live on`, `live off`): the waiting one brought forward, or one
   * more straight after the one in flight. Nothing on a stopped loop.
   */
  checkNow(): void {
    if (this.ended) return;
    if (this.cancel === undefined) {
      this.again = this.running !== undefined;
      if (this.running === undefined) this.run();
      return;
    }
    this.cancel();
    this.run();
  }

  /** Settles once the tick in progress, if any, has armed the next one (or stopped): for a caller that must wait. */
  idle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** Stops the loop: no further check-in, one in flight abandoned and awaited, the last-use time saved (R22). */
  async stop(): Promise<void> {
    this.ended = true;
    this.cancel?.();
    this.abort.abort(new Error('the daemon is stopping'));
    await this.running;
    if (!this.bound) return;
    try {
      await this.saveLastUse();
    } catch (error) {
      this.props.logger.error('cloud.last_use_failed', { error });
    }
  }

  private run(): void {
    this.cancel = undefined;
    this.running = this.turn();
  }

  /** One tick, then the next one armed: never two at once. */
  private async turn(): Promise<void> {
    let next: number | undefined;
    try {
      const outcome = await this.tick();
      next = outcome === 'stop' ? undefined : outcome.next;
    } catch (error) {
      // A tick's own steps log their failures; anything else is a defect: logged, counted as a failure so it backs
      // off, and recorded for --cloud status.
      next = this.failed();
      this.props.logger.error('cloud.checkin_failed', { error, retryInMs: next });
      if (this.host !== undefined) await this.status(this.host, { result: 'failed', detail: DEFECT_DETAIL }, next);
    }
    this.props.afterCheckin?.();
    const soon = this.again && next !== undefined ? 0 : next;
    this.again = false;
    if (soon !== undefined && !this.ended)
      this.cancel = this.props.schedule(() => {
        this.run();
      }, soon);
  }

  private async tick(): Promise<Outcome> {
    this.host = undefined;
    if (this.ended) return 'stop';
    let host: BoundHost | undefined;
    try {
      host = await this.props.store.read();
    } catch (error) {
      this.props.logger.error('cloud.binding_unreadable', { error });
      return { next: this.failed() };
    }
    // No binding: nothing to send, now or later (R21); a --logout on a running daemon ends its loop here.
    if (host === undefined) return 'stop';
    this.host = host;
    this.bound = true;
    const report = await this.report(host.binding.hostId);
    const signer = new HostSigner(host.key.privateKey, this.props.now);
    signer.offsetMs = this.offsetMs;
    let answer = await this.send(host, signer, report);
    if (answer.kind === 'clock_skew') {
      this.skewed(signer, answer.serverTime);
      answer = await this.send(host, signer, report);
    }
    // Stopped while the check-in was in flight (the stop aborts its signal): nothing more is written.
    if (this.abort.signal.aborted) return 'stop';
    if (answer.kind === 'clock_skew') {
      // A second clock_skew in a row: learnt, recorded, and tried again later.
      this.skewed(signer, answer.serverTime);
      this.lastAnswered = this.props.now();
      const next = this.failed();
      await this.status(host, { result: 'clock_skew', skewMinutes: skewMinutes(signer.offsetMs) }, next);
      return { next };
    }
    return answer.kind === 'ok' ? this.answered(host, answer.value) : this.refused(host, answer);
  }

  /**
   * One check-in. host-facts R6: a body that carried `hardware` and was answered 400 `invalid` met a cloud that does
   * not take the object yet; it is logged, sent again at once without it, and this daemon sends none until it restarts,
   * so a rollout done out of order never leaves the host reading as offline.
   */
  private async send(host: BoundHost, signer: HostSigner, report: CheckinReport): Promise<CloudAnswer<CheckinAnswer>> {
    const { hardware, ...plain } = report;
    const body = this.hardwareRefused ? plain : report;
    const answer = await this.checkin(host, signer, body);
    const refused =
      hardware !== undefined &&
      !this.hardwareRefused &&
      answer.kind === 'refused' &&
      answer.status === HTTP_BAD_REQUEST &&
      answer.code === 'invalid';
    if (!refused) return answer;
    this.hardwareRefused = true;
    this.props.logger.error('cloud.hardware_refused', {
      error: new Error('the cloud refused a check-in that carried the hardware description: 400 invalid'),
    });
    return this.checkin(host, signer, plain);
  }

  private checkin(host: BoundHost, signer: HostSigner, report: CheckinReport): Promise<CloudAnswer<CheckinAnswer>> {
    return this.props.client.checkin(host.binding.cloud, signer, host.token, report, this.abort.signal);
  }

  /** The check-in's body (R22): the saved last-use time and the daemon's own, whichever is later, within a day. */
  private async report(hostId: string): Promise<CheckinReport> {
    const lastUse = await this.saveLastUse();
    const now = this.props.now();
    const hardware = this.hardwareRefused ? undefined : await this.props.hardware?.(hostId);
    return {
      ...this.props.report,
      uptime: Math.max(0, Math.floor((now - this.props.startedAt) / MS_PER_SECOND)),
      state: this.props.state?.() ?? 'idle',
      usedInLast24h: now - lastUse < DAY_MS,
      ...(this.props.sharing === undefined ? {} : { sharing: this.props.sharing() }),
      ...(hardware === undefined ? {} : { hardware }),
    };
  }

  /** The later of the saved and the daemon's own last-activity time, saved; returned in ms. */
  private async saveLastUse(): Promise<number> {
    const saved = await this.props.store.readLastUse();
    const lastUse = Math.max(saved ?? 0, this.props.lastActivity());
    if (saved !== lastUse) await this.props.store.writeLastUse(lastUse);
    return lastUse;
  }

  private skewed(signer: HostSigner, serverTime: number): void {
    signer.correct(serverTime);
    this.offsetMs = signer.offsetMs;
    const minutes = skewMinutes(signer.offsetMs);
    this.props.logger.warn('cloud.clock_skew', {
      minutes,
      message: `This machine's clock is ${String(minutes)} minutes off. Set the clock and it will connect.`,
    });
  }

  private async answered(host: BoundHost, value: CheckinAnswer): Promise<Outcome> {
    this.lastAnswered = this.props.now();
    this.intervalMs = value.interval * MS_PER_SECOND;
    let renewed = false;
    if (value.renewal !== undefined)
      renewed = await this.props.store.renew(host.binding.hostId, value.renewal.token, value.renewal.expiresAt);
    // Only a check-in whose renewal, if any, was handled ends the backoff: one that throws there backs off further.
    this.failures = 0;
    this.props.logger.info('cloud.checkin', { interval: value.interval, renewed });
    await this.status(host, { result: 'ok' }, this.intervalMs);
    return { next: this.intervalMs };
  }

  private async refused(host: BoundHost, failure: Exclude<CloudFailure, { kind: 'clock_skew' }>): Promise<Outcome> {
    if (failure.kind === 'refused' && failure.status === HTTP_UNAUTHORIZED && isEnding(failure.code)) {
      const result = failure.code;
      // Nothing that could be replayed is kept: the key and token go with the binding (R24).
      await this.props.store.removeIf(host.binding.hostId);
      this.props.logger.warn('cloud.unbound', { reason: result, message: NO_LONGER_BOUND });
      await this.status(host, { result }, undefined);
      return 'stop';
    }
    if (failure.kind === 'refused' || failure.kind === 'unexpected') this.lastAnswered = this.props.now();
    const next = this.failed();
    const detail = describe(failure);
    this.props.logger.error('cloud.checkin_failed', { error: new Error(detail), retryInMs: next });
    await this.status(host, { result: 'failed', detail }, next);
    return { next };
  }

  /** Counts a failure: the delay before the next try. */
  private failed(): number {
    this.failures += 1;
    return this.retryMs();
  }

  /** 60 s doubling with each failure in a row, never past the last interval; 4 hours after a day unanswered (R20). */
  private retryMs(): number {
    if (this.props.now() - this.lastAnswered >= DAY_MS) return IDLE_INTERVAL_S * MS_PER_SECOND;
    const doublings = Math.min(Math.max(this.failures - 1, 0), MAX_DOUBLINGS);
    return Math.min(FIRST_RETRY_MS * DOUBLING ** doublings, this.intervalMs);
  }

  private async status(
    host: BoundHost,
    fields: Pick<CheckinStatus, 'result' | 'detail' | 'skewMinutes'>,
    nextMs: number | undefined,
  ): Promise<void> {
    const now = this.props.now();
    const status: CheckinStatus = {
      hostId: host.binding.hostId,
      at: new Date(now).toISOString(),
      ...fields,
      ...(nextMs === undefined ? {} : { nextAt: new Date(now + nextMs).toISOString() }),
    };
    try {
      await this.props.store.writeStatus(status);
    } catch (error) {
      this.props.logger.error('cloud.status_failed', { error });
    }
  }
}

/** A failure in a line for the log and `--cloud status`: never a token, key or body. */
export function describe(failure: CloudFailure): string {
  switch (failure.kind) {
    case 'refused':
      return `the cloud refused it: ${String(failure.status)} ${failure.code}`;
    case 'clock_skew':
      return "the cloud refused this machine's clock";
    case 'unreachable':
      return `cannot reach the SimplyAutonomous.AI cloud: ${failure.detail}`;
    case 'unavailable':
      return `the cloud could not answer now: ${String(failure.status)}`;
    case 'unexpected':
      return `the cloud answered outside its contract: ${String(failure.status)}, ${failure.detail}`;
  }
}
