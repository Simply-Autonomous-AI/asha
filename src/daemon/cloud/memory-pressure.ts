// The machine's memory pressure, as the kernel states it, and the state a console's low-memory mark follows (plan server,
// "Fleet Readings, Settings And Memory" R17 and R18; FM-E05-S01-T01). The kernel's own level
// (`kern.memorystatus_vm_pressure_level`) is the only input: the share of memory used says nothing of pressure (the Studio
// at level 1 with 435 of 512 GiB used, a development Mac at level 2 with 48% free; FM-E00-S02-T03, 2026-12-20).
//
// One reading is taken at each window's close, and each is one of: normal (1), warning (2), critical (4), or unavailable.
// The state follows the readings:
// - the first warning or critical reading makes it pressured, at once;
// - it stays pressured through the first normal reading and becomes normal at the second in a row (the recovery hold,
//   one window after the first: 15 to 30 s after the kernel's level returned to normal);
// - an unavailable reading makes it unknown, from either state, and forgets a recovery in progress; the reading after
//   it starts afresh (a normal one is normal, a warning or critical one pressured).
// Unknown is never read as normal or as pressured.

import type { Logger } from '../log.js';
import { CommandTimedOut, type CommandResult, type CommandRunner } from '../process/index.js';
import type { RelayClock } from './relay-socket.js';

/** `sysctl` ships with macOS at this path; the daemon names it whole. */
export const SYSCTL = '/usr/sbin/sysctl';
export const SYSCTL_ARGS: readonly string[] = ['-n', 'kern.memorystatus_vm_pressure_level'];
/** The reading is bounded at 5,000 ms (R17). */
export const PRESSURE_TIMEOUT_MS = 5_000;
const HOUR_MS = 3_600_000;

/** The kernel's level, by the word the wire sends. */
export type PressureLevel = 'normal' | 'warning' | 'critical';

/** Why a reading was unavailable; the only thing logged of it. */
export type PressureUnread = 'exit' | 'timeout' | 'output' | 'failed';

const LEVELS: Readonly<Record<string, PressureLevel>> = { '1': 'normal', '2': 'warning', '4': 'critical' };
/**
 * What `sysctl -n` prints for a level: its digit and the line's end. Matches `1`, `2\n` and `4`; rejects `3`, `0`, ``,
 * `2\n2` and `12`.
 * https://regex101.com/?flavor=javascript&regex=%5E%5B124%5D%5Cn%3F%24&testString=1%0A3%0A2%5Cn2
 */
const OUTPUT = /^[124]\n?$/;

/** The kernel's level for the text `sysctl -n` printed: `1` is normal, `2` warning, `4` critical; else undefined. */
function levelOf(output: string): PressureLevel | undefined {
  return OUTPUT.test(output) ? LEVELS[output.trim()] : undefined;
}

/** What one window's reading made of the state. `level` is the kernel's level at that reading. */
export type PressureState =
  { readonly state: 'unknown' } | { readonly state: 'normal' | 'pressured'; readonly level: PressureLevel };

export interface MemoryPressureProps {
  readonly runner: CommandRunner;
  /** Whether this host is macOS: `newRelay`'s own `mac`. On any other host nothing is run and the state is unknown. */
  readonly mac: boolean;
  readonly clock: Pick<RelayClock, 'elapsed'>;
  readonly logger: Logger;
}

/**
 * The pressure reader and its state. {@link MemoryPressure.read} is called once at each window's close, never twice at
 * once; it never rejects: a reading that could not be taken is the unknown state, logged as `cloud.pressure_unread`.
 */
export class MemoryPressure {
  private pressured = false;
  /** Whether a normal reading came after the last pressured one, the first of the two that end the pressure. */
  private recovering = false;
  private readonly logged = new Map<PressureUnread, number>();

  constructor(private readonly props: MemoryPressureProps) {}

  /** One reading now, and the state it leads to. */
  async read(): Promise<PressureState> {
    const reading = await this.level();
    if (reading === undefined) {
      this.pressured = false;
      this.recovering = false;
      return { state: 'unknown' };
    }
    if (reading !== 'normal') {
      this.pressured = true;
      this.recovering = false;
    } else if (this.pressured) {
      if (this.recovering) this.pressured = false;
      this.recovering = this.pressured;
    }
    return { state: this.pressured ? 'pressured' : 'normal', level: reading };
  }

  /** The kernel's level, or undefined for a reading that could not be taken (its reason logged). */
  private async level(): Promise<PressureLevel | undefined> {
    if (!this.props.mac) return undefined;
    let result: CommandResult;
    try {
      result = await this.props.runner.run(SYSCTL, SYSCTL_ARGS, { timeoutMs: PRESSURE_TIMEOUT_MS });
    } catch (error) {
      this.unread(error instanceof CommandTimedOut ? 'timeout' : 'failed');
      return undefined;
    }
    // The exit status alone: stderr may hold anything, and is never logged.
    const level = result.code === 0 ? levelOf(result.stdout) : undefined;
    if (level === undefined) this.unread(result.code === 0 ? 'output' : 'exit');
    return level;
  }

  /** The reason logged as `cloud.pressure_unread`, alone, at most once an hour for each. */
  private unread(reason: PressureUnread): void {
    const now = this.props.clock.elapsed();
    const last = this.logged.get(reason);
    if (last === undefined || now - last >= HOUR_MS) {
      this.logged.set(reason, now);
      this.props.logger.warn('cloud.pressure_unread', { reason });
    }
  }
}
