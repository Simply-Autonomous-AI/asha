// The harness's meter (docs/plans/archive/extension-modules.md R18b, R36): a metered module stays disabled until the user opts
// in with three caps — per conversation, per UTC day, per UTC month — none above its approved capUsd. The opt-in and
// the spend live in one file, `ASHA_HOME/metering.json`, written only with writePrivateFile, by the daemon (one write
// at a time) or by `--enable-module` holding daemon.lock when no daemon answers. Its fields are exactly
// {modules: {<id>: {caps: {conversation, day, month}, day: {date, usd}, month: {month, usd}}}}: no conversation, user
// or argument. Each conversation's spend is kept in memory only. Before each call its worst case is reserved, one
// reservation at a time, and refused `budget_exceeded` when it would pass a cap; after it, settled to the vendor's
// reported usage — or charged in full when the call failed (unknown_outcome, timeout or any other reason), or
// reported no usage or a bad one. A file that exists and does not parse makes every metered call
// `budget_meter_unavailable`, logged at error, never a reset.
// Every amount it takes and every total it keeps is a finite number of USD from 0 to MAX_USD, refused before anything
// changes otherwise, so the file never holds a value its own load refuses (the cleanup review R1-DESIGN-013). A
// module's reported usage is a module's answer: settleCall checks what its caller read of it (a provider's tokens, a
// tool's units) against that bound, the one rule for both.

import { readFile } from 'node:fs/promises';

import type { ModuleManifest } from '../../shared/modules.js';
import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import type { CallOutcome } from './host.js';

export interface Caps {
  readonly conversation: number;
  readonly day: number;
  readonly month: number;
}

interface ModuleSpend {
  caps: Caps;
  day: { date: string; usd: number };
  month: { month: string; usd: number };
}

/** Why an opt-in was refused (R36's 409 reasons). */
export type EnableRefusal = 'not_installed' | 'not_metered' | 'over_cap';

/** A reservation, settled once. */
export interface Reservation {
  readonly module: string;
  readonly conversation: string;
  readonly usd: number;
  readonly day: string;
  readonly month: string;
}

export type ReserveOutcome =
  | { readonly ok: true; readonly reservation: Reservation }
  | {
      readonly ok: false;
      readonly reason: 'budget_exceeded';
      readonly cap: 'conversation' | 'day' | 'month';
      readonly limit: number;
      readonly spent: number;
    }
  | { readonly ok: false; readonly reason: 'budget_meter_unavailable' }
  | { readonly ok: false; readonly reason: 'not_enabled' };

export interface MeterProps {
  readonly file: string;
  readonly logger: Logger;
  readonly now: () => Date;
  readonly write: (file: string, content: string) => Promise<void>;
}

const round = (usd: number): number => Math.round(usd * 1e9) / 1e9;

/**
 * The most USD the meter holds: it keeps each amount to the nano-dollar (`round`), which a double holds exactly up to
 * 2^53 − 1 nano-dollars, 9007199.25474099 USD. Past it an amount is no longer kept to the nano-dollar, and past about
 * 1.8e299 USD `round` makes it Infinity, which JSON writes as null and the meter's load refuses.
 */
const MAX_USD = Number.MAX_SAFE_INTEGER / 1e9;

/** An amount the meter holds: a finite number of USD from 0 to MAX_USD (NaN fails both comparisons). */
function isMeterUsd(v: unknown): v is number {
  return typeof v === 'number' && v >= 0 && v <= MAX_USD;
}

const NOT_HELD = `not an amount the meter holds, a finite number of USD from 0 to ${String(MAX_USD)}`;

/**
 * What a metered call reported, as its caller read it (R18b): a charge in USD, `what` naming the usage for the log; no
 * usage; one that is not a usage, `expected` saying what one is; or nothing to read, the call having failed.
 */
export type ReportedUsage =
  | { readonly kind: 'charge'; readonly usd: number; readonly what: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'bad'; readonly expected: string }
  | { readonly kind: 'failed' };

/** Whose call a metered call's module.failed line names (R35): an agent's, each field read by the log-privacy guard. */
export interface CallFields {
  readonly agent: string;
  readonly channel: string;
  readonly module: string;
  readonly tool: string;
}

/** A tool module's usage (R18b, R34): `{units}`, a finite number of at least 0 of its manifest's unit, × `unitUsd`. */
export function reportedUnits(outcome: CallOutcome, unitUsd: number): ReportedUsage {
  if (!outcome.ok) return { kind: 'failed' };
  if (outcome.usage === undefined) return { kind: 'none' };
  const usage: { readonly units?: unknown } | null = outcome.usage;
  const units = usage?.units;
  if (typeof units !== 'number' || !Number.isFinite(units) || units < 0)
    return { kind: 'bad', expected: '{units}, a finite number of at least 0' };
  return { kind: 'charge', usd: units * unitUsd, what: `${String(units)} units` };
}

/**
 * Settles a call (R18b): a metered one's reservation to its charge; or in full — logged `module.failed` with `fields`
 * (the call's agent, channel, module and tool) — when it reported no usage (`no_usage`), one that is not a usage, or
 * one costing more than the meter holds (`bad_usage`). A failed call is charged in full with no line of its own: its
 * failure is logged once, where it was found (R35). A bad usage of a call not metered is logged too: nothing counts it.
 */
export async function settleCall(
  props: { readonly meter: Pick<Meter, 'settle'>; readonly logger: Logger },
  reservation: Reservation | undefined,
  fields: CallFields,
  reported: ReportedUsage,
): Promise<void> {
  const failed = (reason: string, why: string) => {
    props.logger.error('module.failed', {
      agent: fields.agent,
      channel: fields.channel,
      module: fields.module,
      tool: fields.tool,
      reason,
      error: new Error(why),
    });
  };
  if (reservation === undefined) {
    if (reported.kind === 'bad') failed('bad_usage', `the call reported a usage that is not ${reported.expected}`);
    return;
  }
  const chargeFull = async (reason: string, why: string) => {
    failed(reason, `${why}: charged its whole reservation`);
    await props.meter.settle(reservation, 'full');
  };
  if (reported.kind === 'failed') await props.meter.settle(reservation, 'full');
  else if (reported.kind === 'none') await chargeFull('no_usage', 'the call reported no usage');
  else if (reported.kind === 'bad')
    await chargeFull('bad_usage', `the call reported a usage that is not ${reported.expected}`);
  else if (isMeterUsd(reported.usd)) await props.meter.settle(reservation, reported.usd);
  else
    await chargeFull(
      'bad_usage',
      `the call's usage of ${reported.what} costs ${String(reported.usd)} USD, more than the meter holds (${String(MAX_USD)} USD)`,
    );
}

/** The UTC day and month of an instant (R18b): `YYYY-MM-DD`, `YYYY-MM`. */
export function utcPeriod(at: Date): { readonly day: string; readonly month: string } {
  const iso = at.toISOString();
  return { day: iso.slice(0, 10), month: iso.slice(0, 7) };
}

/** metering.json parsed exactly, or undefined when it is not the meter's shape. */
export function parseMetering(text: string): Map<string, ModuleSpend> | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  const keys = (v: Record<string, unknown>, k: readonly string[]) =>
    Object.keys(v).sort(byCodeUnit).join() === [...k].sort(byCodeUnit).join();
  if (!isObj(raw) || !keys(raw, ['modules']) || !isObj(raw['modules'])) return undefined;
  const out = new Map<string, ModuleSpend>();
  for (const [id, entry] of Object.entries(raw['modules'])) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(id) || !isObj(entry) || !keys(entry, ['caps', 'day', 'month'])) return undefined;
    const { caps, day, month } = entry;
    if (
      !isObj(caps) ||
      !keys(caps, ['conversation', 'day', 'month']) ||
      !isMeterUsd(caps['conversation']) ||
      !isMeterUsd(caps['day']) ||
      !isMeterUsd(caps['month'])
    )
      return undefined;
    if (
      !isObj(day) ||
      !keys(day, ['date', 'usd']) ||
      typeof day['date'] !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(day['date']) ||
      !isMeterUsd(day['usd'])
    )
      return undefined;
    if (
      !isObj(month) ||
      !keys(month, ['month', 'usd']) ||
      typeof month['month'] !== 'string' ||
      !/^\d{4}-\d{2}$/.test(month['month']) ||
      !isMeterUsd(month['usd'])
    )
      return undefined;
    out.set(id, {
      caps: caps as unknown as Caps,
      day: { date: day['date'], usd: day['usd'] },
      month: { month: month['month'], usd: month['usd'] },
    });
  }
  return out;
}

/** Why an opt-in would be refused for this manifest and these caps; undefined when it is allowed (R18b, R36). */
export function enableRefusal(
  manifest: ModuleManifest | undefined,
  caps: Caps,
): { readonly reason: EnableRefusal; readonly detail: string } | undefined {
  if (manifest === undefined) return { reason: 'not_installed', detail: 'no such module is installed' };
  if (manifest.cost.model !== 'metered')
    return {
      reason: 'not_metered',
      detail: `module ${manifest.id}'s cost model is ${manifest.cost.model}: there is nothing to enable`,
    };
  const approved = manifest.cost.approved;
  if (approved === undefined)
    return { reason: 'over_cap', detail: `module ${manifest.id} has no approved cap (cost.approved) in its manifest` };
  const over = (['conversation', 'day', 'month'] as const).filter((k) => caps[k] > approved.capUsd);
  if (over.length > 0) {
    const overCaps = over.map((k) => `${k}=${String(caps[k])}`).join(', ');
    return {
      reason: 'over_cap',
      detail: `${overCaps} over module ${manifest.id}'s approved cap of ${String(approved.capUsd)} USD`,
    };
  }
  const past = (['conversation', 'day', 'month'] as const).filter((k) => caps[k] > MAX_USD);
  if (past.length > 0) {
    const pastCaps = past.map((k) => `${k}=${String(caps[k])}`).join(', ');
    return { reason: 'over_cap', detail: `${pastCaps} past the most the meter holds, ${String(MAX_USD)} USD` };
  }
  return undefined;
}

export class Meter {
  private spend = new Map<string, ModuleSpend>();
  private corrupt = false;
  private readonly conversations = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly props: MeterProps) {}

  /**
   * Reads metering.json: absent, no module enabled; unreadable as the meter's shape, every metered module refused (never
   * a reset), logged once naming `metered`, the installed metered modules it stops.
   */
  async load(metered: readonly string[]): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.props.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const parsed = parseMetering(text);
    if (parsed === undefined) {
      this.corrupt = true;
      this.props.logger.error('budget.meter_failed', {
        modules: metered,
        file: this.props.file,
        error: new Error(
          `${this.props.file} does not parse as the meter's file: every metered call is refused until it is repaired or removed`,
        ),
      });
      return;
    }
    this.spend = parsed;
  }

  /** A metered module's state for a launch (R18b): opted in, not, or the meter's file does not parse. */
  state(module: string): 'enabled' | 'disabled' | 'unavailable' {
    if (this.corrupt) return 'unavailable';
    return this.spend.has(module) ? 'enabled' : 'disabled';
  }

  /** A module's spend line for --status (R21), or undefined when it is not enabled. */
  status(
    module: string,
  ): { readonly day: number; readonly dayCap: number; readonly month: number; readonly monthCap: number } | undefined {
    const s = this.spend.get(module);
    if (s === undefined) return undefined;
    const { day, month } = utcPeriod(this.props.now());
    return {
      day: s.day.date === day ? s.day.usd : 0,
      dayCap: s.caps.day,
      month: s.month.month === month ? s.month.usd : 0,
      monthCap: s.caps.month,
    };
  }

  /** A module's three caps as enabled, or undefined when it is not (an application's setup page shows them). */
  caps(module: string): Caps | undefined {
    const s = this.spend.get(module);
    return s === undefined ? undefined : { ...s.caps };
  }

  /** Enables, or changes the caps of, a module (R18b), written at once; its spend is kept. A cap the meter does not hold throws. */
  enable(module: string, caps: Caps): Promise<void> {
    return this.serial(async () => {
      for (const k of ['conversation', 'day', 'month'] as const)
        if (!isMeterUsd(caps[k])) throw new Error(`enable: ${k}=${String(caps[k])} is ${NOT_HELD}`);
      if (this.corrupt)
        throw new Error(`${this.props.file} does not parse: repair or remove it before enabling a module`);
      const { day, month } = utcPeriod(this.props.now());
      const current = this.spend.get(module) ?? { caps, day: { date: day, usd: 0 }, month: { month, usd: 0 } };
      this.spend.set(module, { ...current, caps });
      await this.persist();
    });
  }

  /**
   * Reserves a call's worst case, one reservation at a time; refused before any vendor call when it would pass a cap —
   * as one past MAX_USD always does, every cap being at most that. An amount that is not a number of at least 0 throws.
   */
  reserve(module: string, conversation: string, usd: number): Promise<ReserveOutcome> {
    return this.serial(async (): Promise<ReserveOutcome> => {
      if (Number.isNaN(usd) || usd < 0)
        throw new Error(`reserve: ${String(usd)} USD is not a number of USD of at least 0`);
      if (this.corrupt) {
        this.props.logger.error('budget.meter_failed', {
          module,
          error: new Error(`${this.props.file} does not parse: the call is refused`),
        });
        return { ok: false, reason: 'budget_meter_unavailable' };
      }
      const s = this.spend.get(module);
      if (s === undefined) return { ok: false, reason: 'not_enabled' };
      const { day, month } = utcPeriod(this.props.now());
      if (s.day.date !== day) s.day = { date: day, usd: 0 };
      if (s.month.month !== month) s.month = { month, usd: 0 };
      const key = `${module}\0${conversation}`;
      const spentConversation = this.conversations.get(key) ?? 0;
      const checks = [
        ['conversation', spentConversation, s.caps.conversation],
        ['day', s.day.usd, s.caps.day],
        ['month', s.month.usd, s.caps.month],
      ] as const;
      for (const [cap, spent, limit] of checks) {
        if (round(spent + usd) > limit) {
          this.props.logger.warn('budget.exceeded', { module, cap, limit, spent, reservation: usd });
          return { ok: false, reason: 'budget_exceeded', cap, limit, spent };
        }
      }
      this.conversations.set(key, round(spentConversation + usd));
      s.day.usd = round(s.day.usd + usd);
      s.month.usd = round(s.month.usd + usd);
      await this.persist();
      return { ok: true, reservation: { module, conversation, usd, day, month } };
    });
  }

  /**
   * Settles a reservation to `usd` (the vendor-reported usage × the manifest's price), or keeps it whole (`full`). A
   * charge the meter does not hold throws before anything changes: the caller checks the vendor's report first. One
   * that would take a total past MAX_USD — which only the meter can see — keeps the reservation whole, logged
   * `budget.meter_failed`.
   */
  settle(reservation: Reservation, usd: number | 'full'): Promise<void> {
    return this.serial(async () => {
      if (usd !== 'full' && !isMeterUsd(usd)) throw new Error(`settle: ${String(usd)} USD is ${NOT_HELD}`);
      const charged = usd === 'full' ? reservation.usd : usd;
      const delta = round(charged - reservation.usd);
      if (delta === 0) return;
      const s = this.spend.get(reservation.module);
      // A module is never disabled once enabled: a reservation of one the meter does not hold is a defect.
      if (s === undefined) throw new Error(`settle: module ${reservation.module} holds no spend in the meter`);
      const key = `${reservation.module}\0${reservation.conversation}`;
      const conversationUsd = Math.max(0, round((this.conversations.get(key) ?? 0) + delta));
      const dayUsd = s.day.date === reservation.day ? Math.max(0, round(s.day.usd + delta)) : s.day.usd;
      const monthUsd = s.month.month === reservation.month ? Math.max(0, round(s.month.usd + delta)) : s.month.usd;
      if (![conversationUsd, dayUsd, monthUsd].every(isMeterUsd)) {
        this.props.logger.error('budget.meter_failed', {
          module: reservation.module,
          reserved: reservation.usd,
          charged,
          error: new Error(
            `charging ${String(charged)} USD would take module ${reservation.module}'s spend past ${String(MAX_USD)} USD, the most the meter holds: charged its reservation instead`,
          ),
        });
        return;
      }
      this.conversations.set(key, conversationUsd);
      s.day.usd = dayUsd;
      s.month.usd = monthUsd;
      // A vendor that reported more than was reserved has taken a period past its cap: recorded, never silent (B-25).
      const after = [
        ['conversation', conversationUsd, s.caps.conversation],
        ['day', s.day.usd, s.caps.day],
        ['month', s.month.usd, s.caps.month],
      ] as const;
      for (const [cap, spent, limit] of after) {
        if (delta > 0 && spent > limit)
          this.props.logger.warn('budget.overrun', {
            module: reservation.module,
            cap,
            limit,
            spent,
            reserved: reservation.usd,
            charged,
          });
      }
      await this.persist();
    });
  }

  private persist(): Promise<void> {
    const modules = Object.fromEntries(
      [...this.spend].map(([id, s]) => [
        id,
        {
          caps: { conversation: s.caps.conversation, day: s.caps.day, month: s.caps.month },
          day: { date: s.day.date, usd: s.day.usd },
          month: { month: s.month.month, usd: s.month.usd },
        },
      ]),
    );
    return this.props.write(this.props.file, `${JSON.stringify({ modules })}\n`);
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
