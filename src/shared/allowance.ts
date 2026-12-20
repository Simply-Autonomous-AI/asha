// A team's allowance (docs/plans/archive/film-crew.md R32): what one unit of its work may post, write and return, declared in
// team.json, and the arithmetic by which a production sizes its channel from the units it still has to make. The
// daemon, the agent SDK, the CLI and the portal share the bounds' shape and its defaults, so no two of them can
// disagree about what a space holds. Nothing here refuses for free disk: a bytes figure is a ceiling, never a
// reservation.

import { MAX_ATTACHMENT_BYTES, SPACE_MAX_BYTES, SPACE_MAX_ENTRIES } from './files.js';
import { byCodeUnit } from './order.js';
import type { SpaceBounds } from './protocol.js';

/** A return is answered within this long of its start, before any allowance raises it (agent-files R12). */
export const RETURN_ANSWER_MS = 20_000;
/** The most records a channel's file table, and its returned files, keep before any allowance raises it (R6, R12a). */
export const RETURNED_MAX_RECORDS = 1_000;
/**
 * The copy rate through a space's holder, in bytes a second, that R32's return bound, R34's archive size and R23's
 * reels a part are computed from: the slowest the studio measured, in whole MB a second. The step-3 probe at
 * `24111ffb`, 2026-11-16 (evals/probes/film-crew-step3-2026-11-16/out/24111ffb/20261116T174636Z/results.json), copied
 * one file of 1,000,000,000 bytes out of the holder at 240.006, 247.257 and 240.608 MB/s in spaces of 1, 5 and 10 GB,
 * beside another project's training. Each figure made from it is a bound that must hold, so it is the slowest, rounded
 * down.
 */
export const HOLDER_COPY_BYTES_PER_S = 240_000_000;
/** The seconds of one docker call's 60 s a restore's archive, or a film part's copy, may take: half. */
const HALF_COPY_SECONDS = 30;
/**
 * `C` at a copy rate (R34): the most bytes of files one archive of a restore holds — what copies in half a docker
 * call's 60 s at that rate, and at most 1 GiB. Under 35,791,395 bytes a second the rate decides it.
 */
export function restoreArchiveBytes(bytesPerSecond: number): number {
  return Math.min(2 ** 30, bytesPerSecond * HALF_COPY_SECONDS);
}
/**
 * `C` at the studio's rate: 1 GiB, 30 s there carrying 7,200,000,000 bytes. A saved space is restored in archives
 * none larger, each under its own 60 s; the studio restored 1 GB archives in 3.7 to 4.0 s.
 */
export const RESTORE_ARCHIVE_BYTES = restoreArchiveBytes(HOLDER_COPY_BYTES_PER_S);
/** What a post with files adds to the daemon's own return bound before its sender gives up (R32). */
export const RETURN_MARGIN_MS = 10_000;
/** How long the daemon waits for a space's lock before it lists the space for `size` or `space` (R32). */
export const SPACE_USAGE_LOCK_WAIT_MS = 60_000;
/** The entries one page of a space's listing holds (R32b), and the bound on the docker call that lists a page. */
const SPACE_LIST_PAGE_ENTRIES = 10_000;
const SPACE_LIST_CALL_MS = 60_000;

/**
 * The longest the daemon takes to answer `size` or `space` for a space bounded at `entries` (R32): its wait for the
 * space's lock — a return, an upload or a write-back may hold it — then one docker call for each page of the listing.
 * The agent SDK waits this long and its usual request bound more, so the daemon's answer, a busy space included,
 * comes first.
 */
export function spaceUsageMs(entries: number): number {
  return SPACE_USAGE_LOCK_WAIT_MS + Math.max(1, Math.ceil(entries / SPACE_LIST_PAGE_ENTRIES)) * SPACE_LIST_CALL_MS;
}

/** A space's bounds with the daemon's own figure beside them: how many returned files, and file-table records, it keeps. */
export interface ChannelBounds extends SpaceBounds {
  readonly returned: number;
}

/** The bounds of a space no allowance has sized: 256,000,000 bytes, 1,000 entries, 1,000 returned, 25,000,000 a file, 20 s. */
export const DEFAULT_CHANNEL_BOUNDS: ChannelBounds = {
  bytes: SPACE_MAX_BYTES,
  entries: SPACE_MAX_ENTRIES,
  returned: RETURNED_MAX_RECORDS,
  fileBytes: MAX_ATTACHMENT_BYTES,
  returnMs: RETURN_ANSWER_MS,
};

/** {@link DEFAULT_CHANNEL_BOUNDS} as a container, the CLI and the portal see them. */
export const DEFAULT_SPACE_BOUNDS: SpaceBounds = spaceBoundsOf(DEFAULT_CHANNEL_BOUNDS);

/** The four fields of `bounds` an agent, the CLI and the portal are told, from the daemon's five. */
export function spaceBoundsOf(bounds: ChannelBounds): SpaceBounds {
  return { bytes: bounds.bytes, entries: bounds.entries, fileBytes: bounds.fileBytes, returnMs: bounds.returnMs };
}

/** What is wrong with `value` as the `bounds` a welcome, a `bounds` event or `space_ready` carries, or undefined. */
export function spaceBoundsProblem(value: unknown): string | undefined {
  const rule = 'bounds is {bytes, entries, fileBytes, returnMs}, each a whole number from 1';
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return rule;
  const o = value as Record<string, unknown>;
  const keys = ['bytes', 'entries', 'fileBytes', 'returnMs'];
  if (Object.keys(o).length !== keys.length) return rule;
  return keys.every((key) => wholeFrom(o[key], 1)) ? undefined : rule;
}

/** The daemon's bound on answering a return whose largest file is `fileBytes` (R32): the 20 s, and the copy at half the measured rate. */
export function returnMsFor(fileBytes: number): number {
  return RETURN_ANSWER_MS + Math.ceil((fileBytes / (HOLDER_COPY_BYTES_PER_S / 2)) * 1_000);
}

/** The four figures a unit of work, or a production's base, adds (R32). */
export interface AllowanceFigures {
  /** Agent posts in the production's conversation. */
  readonly posts: number;
  /** Bytes of regular files in the channel's space. */
  readonly bytes: number;
  /** Entries in the channel's space. */
  readonly entries: number;
  /** Returned files, and file-table records: one figure bounds each. */
  readonly returned: number;
}

/**
 * Whether an allowance sizes the channel's space: any bytes, entries, returned files or largest file its base or a unit
 * counts. One of posts alone (the image team's builds, release 0.2.11's gate, 2026-12-08) sizes only conversations, so
 * it neither puts the space under R32a's keep-every-file rule nor refuses a team that evicts (image-generation R40).
 */
export function sizesSpace(allowance: Allowance): boolean {
  return [allowance.base, ...Object.values(allowance.units)].some(
    (figures) =>
      figures.bytes > 0 ||
      figures.entries > 0 ||
      figures.returned > 0 ||
      ('fileBytes' in figures && figures.fileBytes !== undefined),
  );
}

/** One unit of a team's allowance: its four figures, and the largest file it returns when that can pass 25,000,000 bytes. */
interface AllowanceUnit extends AllowanceFigures {
  /** The largest file a unit of this kind returns; absent, R32's floor of 25,000,000 covers it. */
  readonly fileBytes?: number;
  /** `fileBytes` is for each unit counted (a film part of `count` reels): the largest file is `fileBytes × count`. */
  readonly fileBytesPerCount?: true;
}

/** A team's `allowance` (R32): what a production holds before any unit, and each kind of unit by name. */
export interface Allowance {
  readonly base: AllowanceFigures;
  readonly units: Readonly<Record<string, AllowanceUnit>>;
}

/** A unit's name in an allowance: a letter, then letters, digits, `_` or `-`, at most 32 characters. */
const UNIT_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
/** The most kinds of unit one allowance names. */
export const ALLOWANCE_MAX_UNITS = 64;
/**
 * The largest figure an allowance declares or a call counts: far past any production. One such figure is exact in a
 * double; a count times a unit's figure may pass it, so what a call sizes a channel to is checked again
 * ({@link sizedProblem}).
 */
const FIGURE_MAX = 1_000_000_000_000;
/** The longest delay a timer takes: past it Node fires after 1 ms, and `AbortSignal.timeout` throws past 2^32. */
const TIMER_MAX_MS = 2 ** 31 - 1;

const FIGURE_KEYS = ['posts', 'bytes', 'entries', 'returned'] as const;

function wholeFrom(value: unknown, least: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= least && value <= FIGURE_MAX;
}

/** What is wrong with one set of figures of an allowance, named by `where`, or undefined. */
function figuresProblem(where: string, raw: unknown, extra: readonly string[]): string | undefined {
  const allowed = [...FIGURE_KEYS, ...extra];
  const optional = extra.length === 0 ? '' : `, and optionally ${extra.join(', ')}`;
  const shape = `${where} must be an object {${FIGURE_KEYS.join(', ')}${optional}}`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return shape;
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).find((key) => !allowed.includes(key));
  if (unknown !== undefined) return `${where} has an unknown field ${unknown}`;
  for (const key of FIGURE_KEYS)
    if (!wholeFrom(o[key], 0))
      return `${where}.${key} must be a whole number from 0 to ${String(FIGURE_MAX)}, not ${JSON.stringify(o[key])}`;
  return undefined;
}

/** What is wrong with a unit's `fileBytes` and `fileBytesPerCount`, or undefined. */
function unitFileProblem(where: string, unit: Record<string, unknown>): string | undefined {
  const { fileBytes, fileBytesPerCount } = unit;
  if (fileBytes !== undefined && !wholeFrom(fileBytes, 1))
    return `${where}.fileBytes must be a whole number from 1 to ${String(FIGURE_MAX)}, not ${JSON.stringify(fileBytes)}`;
  if (fileBytesPerCount !== undefined && fileBytesPerCount !== true)
    return `${where}.fileBytesPerCount must be true when present, not ${JSON.stringify(fileBytesPerCount)}`;
  if (fileBytesPerCount === true && fileBytes === undefined)
    return `${where}.fileBytesPerCount needs ${where}.fileBytes`;
  return undefined;
}

/**
 * What is wrong with `raw` as a team's `allowance` (R32), or undefined: a closed object `{base, units}`, `base` the
 * four figures, `units` 1 to {@link ALLOWANCE_MAX_UNITS} named units of the four figures and, optionally, `fileBytes`
 * and `fileBytesPerCount: true`.
 */
export function allowanceProblem(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'allowance must be an object {base, units}';
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).find((key) => key !== 'base' && key !== 'units');
  if (unknown !== undefined) return `allowance has an unknown field ${unknown}`;
  const base = figuresProblem('allowance.base', o['base'], []);
  if (base !== undefined) return base;
  const units = o['units'];
  if (typeof units !== 'object' || units === null || Array.isArray(units))
    return 'allowance.units must be an object of named units';
  const names = Object.keys(units);
  if (names.length < 1 || names.length > ALLOWANCE_MAX_UNITS)
    return `allowance.units must name 1 to ${String(ALLOWANCE_MAX_UNITS)} units, not ${String(names.length)}`;
  for (const name of names) {
    if (!UNIT_NAME.test(name))
      return `allowance.units names ${JSON.stringify(name)}, which does not match ${String(UNIT_NAME)}`;
    const where = `allowance.units.${name}`;
    const unit = (units as Record<string, unknown>)[name];
    const problem =
      figuresProblem(where, unit, ['fileBytes', 'fileBytesPerCount']) ??
      unitFileProblem(where, unit as Record<string, unknown>);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/**
 * What is wrong with the `units` a `size` call carries (R32), naming the figure, or undefined: an object of counts,
 * each naming a unit of the allowance and each a non-negative whole number.
 */
export function unitCountsProblem(allowance: Allowance, units: unknown): string | undefined {
  if (typeof units !== 'object' || units === null || Array.isArray(units))
    return 'units must be an object {<unit>: <count>}';
  const known = Object.keys(allowance.units).sort(byCodeUnit);
  for (const [name, count] of Object.entries(units)) {
    if (!Object.hasOwn(allowance.units, name))
      return `units.${name} names no unit of the allowance (its units: ${known.join(', ')})`;
    if (!wholeFrom(count, 0))
      return `units.${name} must be a whole number from 0 to ${String(FIGURE_MAX)}, not ${JSON.stringify(count)}`;
  }
  return undefined;
}

/** The five figures one `size` call settles: the conversation's posts and the channel's four. */
export interface SizedFigures extends AllowanceFigures {
  readonly fileBytes: number;
}

/**
 * The figures after one `size` call (R32): each the larger of its current value and what is used or held now plus the
 * base plus every counted unit, so no call lowers one and a raise never falls below what is held. `fileBytes` is the
 * larger of its current value, 25,000,000 and the largest `fileBytes` of a unit counted — `fileBytes × count` for one
 * that declares `fileBytesPerCount`. `counts` has passed {@link unitCountsProblem}.
 */
export function sizedFigures(props: {
  readonly allowance: Allowance;
  readonly counts: Readonly<Record<string, number>>;
  /** What is used or held now: the conversation's posts so far, the space's listed bytes and entries, the records kept. */
  readonly held: AllowanceFigures;
  readonly current: SizedFigures;
}): SizedFigures {
  const { allowance, counts, held, current } = props;
  const counted = Object.entries(counts).map(([name, count]) => ({ unit: unitOf(allowance, name), count }));
  const figure = (key: (typeof FIGURE_KEYS)[number]): number =>
    Math.max(
      current[key],
      held[key] + allowance.base[key] + counted.reduce((sum, { unit, count }) => sum + count * unit[key], 0),
    );
  const largest = counted
    .filter(({ unit, count }) => count > 0 && unit.fileBytes !== undefined)
    .map(({ unit, count }) => (unit.fileBytes ?? 0) * (unit.fileBytesPerCount === true ? count : 1));
  return {
    posts: figure('posts'),
    bytes: figure('bytes'),
    entries: figure('entries'),
    returned: figure('returned'),
    fileBytes: Math.max(current.fileBytes, MAX_ATTACHMENT_BYTES, ...largest),
  };
}

/**
 * The most a `size` call leaves each figure at (R32): far past any production, and within what the daemon's waits and
 * an agent's check of its bounds hold. `entries` is what a listing can ever read, 1,000 pages of 10,000; `fileBytes`
 * what one tar entry holds, so the largest file a checkpoint can save (R34); the others FIGURE_MAX, the most
 * {@link spaceBoundsProblem} accepts. Every wait computed from figures within these is a valid timer delay.
 */
export const SIZED_MAX: SizedFigures = {
  posts: FIGURE_MAX,
  bytes: FIGURE_MAX,
  entries: 10_000_000,
  returned: FIGURE_MAX,
  fileBytes: 8 * 2 ** 30 - 1,
};

const SIZED_KEYS = ['posts', 'bytes', 'entries', 'returned', 'fileBytes'] as const;

/**
 * What is wrong with the figures a `size` call would leave (R32), naming the figure, or undefined: one past
 * {@link SIZED_MAX}. The daemon refuses such a call before it raises anything, so it never sends bounds an agent
 * refuses, nor computes a wait no timer takes.
 */
export function sizedProblem(figures: SizedFigures): string | undefined {
  const over = SIZED_KEYS.find((key) => figures[key] > SIZED_MAX[key]);
  if (over === undefined) return undefined;
  return `units would size the channel's ${over} to ${String(figures[over])}, past the most a channel is sized to, ${String(SIZED_MAX[over])}`;
}

/**
 * What is wrong with `value` as a channel's saved bounds (R34), or undefined: exactly the five figures, each a whole
 * number from 1, none past {@link SIZED_MAX}, and a `returnMs` a timer takes.
 */
export function channelBoundsProblem(value: unknown): string | undefined {
  const rule =
    'bounds must be {bytes, entries, returned, fileBytes, returnMs}, each a whole number from 1 within what a channel is sized to';
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return rule;
  const o = value as Record<string, unknown>;
  const most: Readonly<Record<string, number>> = {
    bytes: SIZED_MAX.bytes,
    entries: SIZED_MAX.entries,
    returned: SIZED_MAX.returned,
    fileBytes: SIZED_MAX.fileBytes,
    returnMs: TIMER_MAX_MS,
  };
  if (Object.keys(o).length !== Object.keys(most).length) return rule;
  return Object.entries(most).every(([key, max]) => wholeFrom(o[key], 1) && o[key] <= max) ? undefined : rule;
}

/** A unit a checked count names; a name that passed {@link unitCountsProblem} is always there. */
function unitOf(allowance: Allowance, name: string): AllowanceUnit {
  const unit = allowance.units[name];
  if (unit === undefined) throw new Error(`sizedFigures: ${name} is no unit of the allowance`);
  return unit;
}

/** `POST /agent/v1/channel/allowance` (R32): the conversation the caller holds a delivery in, and every unfinished unit's count. */
export interface SizeRequest {
  readonly conversation: string;
  readonly units: Readonly<Record<string, number>>;
}

/** Its 200: the figures as the call left them. */
export interface SizeResponse extends SizedFigures {
  readonly returnMs: number;
}

/** `GET /agent/v1/channel/space` (R32): what the listing of the channel's space finds, and colima's one data disk. */
export interface SpaceResponse {
  /** Bytes of the space's regular files. */
  readonly bytes: number;
  /** Its entries, of every kind. */
  readonly entries: number;
  /** Free bytes of colima's data disk, which every channel, image and container shares: a threshold when read, no more. */
  readonly free: number;
  /** That disk's size. */
  readonly volumeBytes: number;
}

/** The share of colima's disk a unit must leave free (R32). */
const SPARE_SHARE = 0.1;
const GB = 1_000_000_000;

/** Bytes as GB with one decimal, rounded up — or down, for a figure of what is there. */
function gb(bytes: number, round: 'up' | 'down'): string {
  const tenths = (bytes / GB) * 10;
  return ((round === 'up' ? Math.ceil(tenths) : Math.floor(tenths)) / 10).toFixed(1);
}

/**
 * R32's check before a unit: undefined when the unit's own worst bytes leave at least 10 % of colima's disk free; else
 * the post its lead makes before it stops `space_full`. A threshold at the moment `space` was read, never a
 * reservation: the disk is every channel's and every image's. What is needed is rounded up to a tenth of a GB and what
 * is free rounded down, so the post never asks for less than it takes.
 */
export function spaceFullPost(
  unit: { readonly id: string; readonly bytes: number },
  space: Pick<SpaceResponse, 'free' | 'volumeBytes'>,
): string | undefined {
  const spare = space.volumeBytes * SPARE_SHARE;
  const short = unit.bytes + spare - space.free;
  if (short <= 0) return undefined;
  return (
    `The next unit, ${unit.id}, needs up to ${gb(unit.bytes, 'up')} GB; colima's disk, which every channel and image ` +
    `shares, has ${gb(space.free, 'down')} GB free and keeps 10 % (${gb(spare, 'up')} GB) spare. Free ` +
    `${gb(short, 'up')} GB — for example stop a channel you no longer need (asha --stop channel=<that channel>), ` +
    'whose file space is then removed — then send continue.'
  );
}
