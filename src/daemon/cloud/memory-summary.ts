// Who holds the memory while the host is pressured (plan server, "Fleet Readings, Settings And Memory" R19, R21, R22;
// FM-E05-S01-T02, FM-E05-S01-T03): asha's own consumers by resident bytes, and the largest external programs by the short
// name of their executable. It shapes one `Scheduler.memoryParts` reading into the `ashaMem` and `programs` of a
// `telemetry` frame and decides nothing about who may be sent them (the relay's roles and the grant do, R20, R25).
//
// What it keeps off the wire, whatever a process calls itself: a name outside the contract's pattern (a path, an
// argument, anything over 16 characters or with a character outside the pattern), and the login user's short name, which
// an executable named after the account would carry. Their bytes are left out, never attributed to another name. It
// writes no log line and builds no error that holds a name.

import type { MemoryParts, MemoryPartsWanted, ProcessUse } from '../resources/scheduler.js';
import { PROGRAM_NAME, PROGRAMS_MOST, type Sample } from './relay-frames.js';

/** How many of the largest external processes are read further (R21): the rest are smaller than all of these. */
export const PROCESSES_READ = 4_096;

/** What a reading tells a frame: asha's consumers, and the programs, `[]` where there is none to name. */
export interface MemorySummary {
  /** One to three of `models`, `vm`, `server`; absent where no part could be read. */
  readonly ashaMem?: NonNullable<Sample['ashaMem']>;
  /** At most {@link PROGRAMS_MOST} `[name, bytes]`, largest first; absent where the external processes could not be read. */
  readonly programs?: NonNullable<Sample['programs']>;
}

/** Whether a summary is wanted now: the state, and whether an eligible owner or operator session named `pressure` is open (R19, R22). */
export interface SummaryWanted {
  readonly pressured: boolean;
  /** An owner's or an operator's session named `pressure`, or a programs-eligible owner needs the summary (R19, R22, R25). */
  readonly managedWanted: boolean;
  /** Whether any open session may be sent names (R25); false builds none and reads managed-only (R21, R22). */
  readonly programsWanted: boolean;
}

export interface MemorySummaryProps {
  /** `Scheduler.memoryParts`; managed-only unless `programs` is true (R19, R22). */
  readonly parts: (wanted: MemoryPartsWanted) => Promise<MemoryParts>;
  /** The login user's short name, which no program is sent as (R21). */
  readonly loginName: string;
}

/** The bytes of `uses`, each pid once (R19: two holders may name one process). */
function residentBytes(uses: readonly ProcessUse[]): number {
  return [...new Map(uses.map((u) => [u.pid, u.bytes])).values()].reduce((sum, bytes) => sum + bytes, 0);
}

/**
 * The reader of R19 and R21. {@link MemorySummaryReader.take} starts no `ps` unless the state is pressured and an
 * eligible owner or operator session wants the managed reading (R19, R22), so collection stops at the recovery.
 */
export class MemorySummaryReader {
  /** The login name, lower-cased, and its first 16 characters, which `ps`'s `ucomm` cuts an executable named after it to. */
  private readonly login: readonly string[];

  constructor(private readonly props: MemorySummaryProps) {
    if (props.loginName === '') throw new Error('the login user name is empty');
    const lower = props.loginName.toLowerCase();
    this.login = [lower, lower.slice(0, 16)];
  }

  /** One summary from one reading, or undefined, with no reading taken, where none is wanted. */
  async take(wanted: SummaryWanted): Promise<MemorySummary | undefined> {
    if (!wanted.pressured || !wanted.managedWanted) return undefined;
    const parts = await this.props.parts({ programs: wanted.programsWanted });
    const ashaMem = {
      ...(parts.models === undefined ? {} : { models: residentBytes(parts.models) }),
      ...(parts.vm === undefined ? {} : { vm: residentBytes(parts.vm) }),
      ...(parts.server === undefined ? {} : { server: residentBytes(parts.server) }),
    };
    const programs = !wanted.programsWanted || parts.others === undefined ? undefined : this.programs(parts.others);
    return {
      ...(Object.keys(ashaMem).length === 0 ? {} : { ashaMem }),
      ...(programs === undefined ? {} : { programs }),
    };
  }

  /**
   * The five largest programs (R21): the {@link PROCESSES_READ} largest processes, sorted before that cut so the largest
   * are never dropped, those with a name the contract allows, grouped by that name with their bytes summed.
   */
  private programs(others: NonNullable<MemoryParts['others']>): NonNullable<MemorySummary['programs']> {
    const read = [...others].sort((a, b) => b.bytes - a.bytes).slice(0, PROCESSES_READ);
    const grouped = new Map<string, number>();
    for (const { name, bytes } of read) {
      if (bytes <= 0 || !PROGRAM_NAME.test(name) || this.login.includes(name.toLowerCase())) continue;
      grouped.set(name, (grouped.get(name) ?? 0) + bytes);
    }
    return [...grouped.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, PROGRAMS_MOST);
  }
}
