// This host's own times of each ladder rung (docs/plans/archive/image-generation.md R26): the wall time, in ms from a call's
// tool_start to its result, of every call of a laddered command that ended ok, keyed by module, command and rung, the
// last RUNG_TIMES_KEPT per key, in one file, `ASHA_HOME/rung-timings.json`, written only by the daemon, one write at a
// time, each version in full to a run-unique temporary beside it and renamed over it (writePrivateFile, PRINCIPLES
// §13). A rung's host estimate is the median of its times. The manifest's `benchmarkSeconds` (the M3 Ultra studio's)
// are never read here: they compare rungs, and are never this host's estimate.
//
// Its fields are exactly {modules: {<module>: {<command>: {<rung>: [ms, …]}}}}, each list 1 to RUNG_TIMES_KEPT
// positive safe integers. A file that exists and cannot be read, or does not parse as that, is logged at error and
// never read as empty (PRINCIPLES §9, §11): no estimate is given and no time recorded over it — never a reset — until
// it is repaired or removed. Nothing here fails a launch or a call: every failure is logged, each where it is found.

import { readFile } from 'node:fs/promises';

import type { Logger } from '../log.js';

/** How many of a rung's latest times are kept (R26). */
export const RUNG_TIMES_KEPT = 5;

const MS_PER_SECOND = 1_000;
/** The two middle times an even count's median is the mean of. */
const PAIR = 2;

/** A rung's estimate on this host (R26): whole seconds, and how many times it is the median of. */
export interface HostTiming {
  readonly seconds: number;
  readonly runs: number;
}

export interface RungTimingsProps {
  readonly file: string;
  readonly logger: Logger;
  /** A whole version of the file, written to a run-unique temporary and renamed over it (writePrivateFile). */
  readonly write: (file: string, content: string) => Promise<void>;
}

/** The file's times, module → command → rung → ms, the latest last. Maps, so no key is ever an object's prototype. */
type Times = Map<string, Map<string, Map<string, readonly number[]>>>;

/**
 * A rung's host estimate (R26): the median of its times — the middle one of an odd count, the mean of the two middle
 * of an even — in whole seconds, rounded to the nearest and never below 1; undefined for none.
 */
export function hostEstimate(times: readonly number[]): number | undefined {
  if (times.length === 0) return undefined;
  const sorted = [...times].sort((a, b) => a - b);
  // The one or two middle times: the same index twice for an odd count.
  const low = sorted[Math.floor((sorted.length - 1) / PAIR)] as number;
  const high = sorted[Math.ceil((sorted.length - 1) / PAIR)] as number;
  const median = (low + high) / PAIR;
  return Math.max(1, Math.round(median / MS_PER_SECOND));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** One object level of the file as a Map of its own entries, each checked by `each`; undefined when any is not. */
function entries<T>(raw: unknown, each: (v: unknown) => T | undefined): Map<string, T> | undefined {
  if (!isObject(raw)) return undefined;
  const parsed = Object.entries(raw).map(([key, value]) => [key, each(value)] as const);
  return parsed.every(([, v]) => v !== undefined) ? new Map(parsed as (readonly [string, T])[]) : undefined;
}

/** rung-timings.json parsed exactly, or undefined when it is not the file's shape. */
function parseRungTimings(text: string): Times | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || Object.keys(raw).join() !== 'modules') return undefined;
  const list = (v: unknown): readonly number[] | undefined =>
    Array.isArray(v) && v.length >= 1 && v.length <= RUNG_TIMES_KEPT && v.every(isTime) ? v : undefined;
  return entries(raw['modules'], (module) => entries(module, (command) => entries(command, list)));
}

/** The file's text for `times`: Object.fromEntries defines each key as its own property, `__proto__` included. */
function serialized(times: Times): string {
  const object = <T, U>(map: ReadonlyMap<string, T>, each: (v: T) => U) =>
    Object.fromEntries([...map].map(([k, v]) => [k, each(v)]));
  return JSON.stringify({
    modules: object(times, (commands) => object(commands, (rungs) => object(rungs, (ms) => ms))),
  });
}

export class RungTimings {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly props: RungTimingsProps) {}

  /**
   * The host estimate of each of `command`'s rungs that has run ok here (R26), by rung value; empty for none — and,
   * logged at error `module.timings_unreadable`, when the file cannot be read or does not parse.
   */
  estimates(module: string, command: string): Promise<ReadonlyMap<string, HostTiming>> {
    return this.serial(async () => {
      const read = await this.read();
      if (!read.ok) {
        this.props.logger.error('module.timings_unreadable', { file: this.props.file, error: read.error });
        return new Map<string, HostTiming>();
      }
      const rungs = read.times.get(module)?.get(command) ?? new Map<string, readonly number[]>();
      return new Map(
        [...rungs].map(([rung, times]) => [rung, { seconds: hostEstimate(times) as number, runs: times.length }]),
      );
    });
  }

  /**
   * Records an ok call of `rung` that took `ms` (R26), keeping the key's last RUNG_TIMES_KEPT, one record at a time;
   * a file it cannot read or parse is left as it is, and that or a failed write logged at error
   * `module.timing_unrecorded` naming the rung. Throws only for an `ms` that is no positive safe integer, a defect of
   * its caller.
   */
  record(module: string, command: string, rung: string, ms: number): Promise<void> {
    if (!isTime(ms)) return Promise.reject(new Error(`record: ${String(ms)} ms is not a positive safe integer`));
    return this.serial(async () => {
      const fields = { module, command, pipeline: rung, file: this.props.file };
      const read = await this.read();
      if (!read.ok) {
        this.props.logger.error('module.timing_unrecorded', { ...fields, error: read.error });
        return;
      }
      const { times } = read;
      const commands = times.get(module) ?? new Map<string, Map<string, readonly number[]>>();
      const rungs = commands.get(command) ?? new Map<string, readonly number[]>();
      rungs.set(rung, [...(rungs.get(rung) ?? []), ms].slice(-RUNG_TIMES_KEPT));
      commands.set(command, rungs);
      times.set(module, commands);
      try {
        await this.props.write(this.props.file, serialized(times));
      } catch (error) {
        this.props.logger.error('module.timing_unrecorded', { ...fields, error });
      }
    });
  }

  /** The file's times: none when it is absent; else its parse, or why it has none. */
  private async read(): Promise<
    { readonly ok: true; readonly times: Times } | { readonly ok: false; readonly error: Error }
  > {
    let text: string;
    try {
      text = await readFile(this.props.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, times: new Map() };
      return { ok: false, error: error as Error };
    }
    const times = parseRungTimings(text);
    if (times === undefined)
      return {
        ok: false,
        error: new Error(
          `${this.props.file} does not parse as the rung timings' file: this host's times are not read or recorded until it is repaired or removed`,
        ),
      };
    return { ok: true, times };
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
