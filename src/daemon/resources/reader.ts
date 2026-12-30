// What the machine's memory reads now (docs/plans/archive/resource-scheduler.md R1, R3): one reading from `vm_stat` and `ps`,
// each run with no shell and bounded at 5,000 ms, and the processes of the running colima VMs, found by their disk
// files. `ps` is asked for the executable's base name (`ucomm`) and never for the process's own title or arguments,
// which a process sets itself and which can hold anything (the probe record, section 1).

import { join } from 'node:path';

import { limaInstance } from '../container-runtime/vm.js';
import type { Logger } from '../log.js';
import type { CommandResult, CommandRunner } from '../process/index.js';

/** The listing the running profiles are read from (asha-vm R10), as a failed reading names it (R1). */
export const COLIMA_LIST = 'colima list --json';
/** Every command the reader runs is bounded (R1, R3). */
export const READ_TIMEOUT_MS = 5_000;

/** KiB in a GiB: `ps` prints RSS in KiB. */
const KIB_PER_GIB = 1_048_576;
/** How much of a failed command's stderr a ReadFailed quotes. */
export const STDERR_QUOTED = 500;
/**
 * Bytes in a GiB, 2^30: the one gigabyte of the reported memory (docs/plans/archive/host-facts.md R19, R20), imported wherever
 * the cloud code or the CLI states memory in gigabytes.
 */
export const BYTES_PER_GIB = 1_073_741_824;

/** The `ps` arguments of R1: every process, no width limit, five columns, and never `comm`, `command` or `args`. */
export const PS_ARGS = ['-axww', '-o', 'pid=,ppid=,rss=,lstart=,ucomm='] as const;
/**
 * The managed-only `ps` arguments (fleet-readings R19, R22; FM-E05-S01-T02 A3): every process's identity and resident
 * bytes, with no name column at all — never `ucomm`, `comm`, `command` or `args`.
 */
export const PS_MANAGED_ARGS = ['-axww', '-o', 'pid=,ppid=,rss=,lstart='] as const;

/** A process's identity and resident bytes, without its name (fleet-readings R19, R22). */
export interface ManagedProcessSample {
  readonly pid: number;
  readonly ppid: number;
  readonly rssGiB: number;
  /** ps's lstart, verbatim: "Wed Nov 25 17:06:02 2026". */
  readonly startedAt: string;
}

export interface ProcessSample extends ManagedProcessSample {
  /** The executable's base name, at most 16 characters; may hold spaces. */
  readonly ucomm: string;
}

export interface MemoryReading {
  /** The monotonic clock's ms when the reading was taken. */
  readonly at: number;
  /** hw.memsize, in GiB. */
  readonly totalGiB: number;
  readonly pageBytes: number;
  readonly wiredGiB: number;
  readonly anonymousGiB: number;
  /** Pages occupied by the compressor. */
  readonly compressorGiB: number;
  readonly processes: readonly ProcessSample[];
}

/** A managed-only reading: {@link MemoryReading} whose `ps` asked for no name column. */
export interface ManagedMemoryReading {
  /** The monotonic clock's ms when the reading was taken. */
  readonly at: number;
  /** hw.memsize, in GiB. */
  readonly totalGiB: number;
  readonly pageBytes: number;
  readonly wiredGiB: number;
  readonly anonymousGiB: number;
  /** Pages occupied by the compressor. */
  readonly compressorGiB: number;
  readonly processes: readonly ManagedProcessSample[];
}

/**
 * R1's measured free memory: the machine's memory less what the kernel cannot give back — wired, anonymous and the
 * compressor's pages — so the file cache counts as free. The scheduler's reading and the probes' memory check
 * (evals/probes/model-ladder-2026-11-26/windows/available.mts) share this one definition.
 */
export function measuredFreeGiB(
  r: Pick<MemoryReading, 'totalGiB' | 'wiredGiB' | 'anonymousGiB' | 'compressorGiB'>,
): number {
  return r.totalGiB - r.wiredGiB - r.anonymousGiB - r.compressorGiB;
}

/** A reading that could not be taken (R1): the command, and why. */
export class ReadFailed extends Error {
  constructor(
    readonly command: string,
    detail: string,
    options?: { readonly cause: unknown },
  ) {
    super(`${command}: ${detail}`, options);
    this.name = 'ReadFailed';
  }
}

export interface MemoryReader {
  /** One full reading, names included; throws ReadFailed. Bounded at 5,000 ms. */
  read(): Promise<MemoryReading>;
  /** One managed-only reading, with no name column asked for (R19, R22); throws ReadFailed. Bounded at 5,000 ms. */
  readManaged(): Promise<ManagedMemoryReading>;
}

/** A reading of the pages alone: {@link MemoryReading} without the process list. */
export type PagesReading = Omit<MemoryReading, 'processes'>;

/** A reader that takes the pages without listing processes (`vm_stat` alone). */
export interface PagesReader {
  /** One reading of the pages; throws ReadFailed. Bounded at 5,000 ms. */
  readPages(): Promise<PagesReading>;
}

/** The page counts `vm_stat` prints, as R1 names them. */
export interface VmStatPages {
  readonly pageBytes: number;
  readonly free: number;
  readonly inactive: number;
  readonly speculative: number;
  readonly wired: number;
  readonly anonymous: number;
  readonly compressor: number;
}

/** The `vm_stat` lines R1 reads, by the label each is printed with. */
const VM_STAT_LABELS = {
  free: 'Pages free',
  inactive: 'Pages inactive',
  speculative: 'Pages speculative',
  wired: 'Pages wired down',
  anonymous: 'Anonymous pages',
  compressor: 'Pages occupied by compressor',
} as const;

// vm_stat's first line: matches "Mach Virtual Memory Statistics: (page size of 16384 bytes)", rejects "Pages free: 1.".
const VM_STAT_HEADER = /^Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)$/;
// A count line, its label quoted or not: matches "Pages wired down:   2895288." and '"Translation faults":  25.',
// rejects "Pages free: 12" (no full stop).
const VM_STAT_LINE = /^"?([^":]+)"?:\s+(\d+)\.$/;

/** `vm_stat`'s text as R1 reads it; throws an Error naming what does not parse. */
export function parseVmStat(text: string): VmStatPages {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  const header = VM_STAT_HEADER.exec(lines[0] ?? '');
  if (header === null) throw new Error(`its first line does not give the page size: ${JSON.stringify(lines[0] ?? '')}`);
  const counts = new Map<string, number>(
    lines.slice(1).map((line) => {
      const m = VM_STAT_LINE.exec(line.trim());
      if (m === null) throw new Error(`a line does not read as "<label>: <count>.": ${JSON.stringify(line)}`);
      return [m[1] ?? '', Number(m[2])];
    }),
  );
  const count = (label: string): number => {
    const n = counts.get(label);
    if (n === undefined) throw new Error(`it has no line "${label}"`);
    return n;
  };
  return {
    pageBytes: Number(header[1]),
    free: count(VM_STAT_LABELS.free),
    inactive: count(VM_STAT_LABELS.inactive),
    speculative: count(VM_STAT_LABELS.speculative),
    wired: count(VM_STAT_LABELS.wired),
    anonymous: count(VM_STAT_LABELS.anonymous),
    compressor: count(VM_STAT_LABELS.compressor),
  };
}

// pid, ppid and RSS in KiB, then the rest of the line: matches " 1936     1  59824 Sat Oct 31 17:53:18 2026     Siri AI",
// rejects "1936 1 Siri AI" (no RSS).
const PS_NUMBERS = /^\s*(\d+)\s+(\d+)\s+(\d+) +(\S.*)$/;
// The 24-character start time that rest begins with: matches "Sat Oct 31 17:53:18 2026" and "Thu Nov  5 09:01:02 2026",
// rejects "2026-10-31 17:53:18".
const PS_STARTED = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;
/** The length of ps's lstart (the probe record, section 1). */
const LSTART_LENGTH = 24;

/**
 * The column of a `ps` line that does not read, by name, never the line itself: `ps`'s fields are a process's own, and
 * an error that quotes them carries a program's name into the log (fleet-readings R24).
 */
function failedColumn(line: string, withName = true): string {
  let rest = line;
  for (const column of ['pid', 'ppid', 'rss']) {
    // One number and the spaces after it: matches " 1936   " and "59824 ", rejects "x1" and "".
    const number = /^\s*\d+(?:\s+|$)/.exec(rest);
    if (number === null) return column;
    rest = rest.slice(number[0].length);
  }
  if (!PS_STARTED.test(rest.slice(0, LSTART_LENGTH))) return 'lstart';
  return withName ? 'ucomm' : 'extra';
}

/** One line of `ps`: pid, ppid, RSS, the start time, and the rest of the line, the base name; `number` is its 1-based line. */
function psLine(line: string, number: number): ProcessSample {
  const m = PS_NUMBERS.exec(line);
  const rest = m?.[4] ?? '';
  const startedAt = rest.slice(0, LSTART_LENGTH);
  const ucomm = rest.slice(LSTART_LENGTH).trim();
  if (m === null || !PS_STARTED.test(startedAt) || ucomm === '')
    throw new Error(
      `line ${String(number)} does not read as pid, ppid, rss, lstart, ucomm: its ${failedColumn(line)} column`,
    );
  return { pid: Number(m[1]), ppid: Number(m[2]), rssGiB: Number(m[3]) / KIB_PER_GIB, startedAt, ucomm };
}

/** One managed-only `ps` line: pid, ppid, RSS and the start time, with no name column; `number` is its 1-based line. */
function managedLine(line: string, number: number): ManagedProcessSample {
  const m = PS_NUMBERS.exec(line);
  const rest = m?.[4] ?? '';
  const startedAt = rest.slice(0, LSTART_LENGTH);
  const extra = rest.slice(LSTART_LENGTH).trim();
  if (m === null || !PS_STARTED.test(startedAt) || extra !== '')
    throw new Error(
      `line ${String(number)} does not read as pid, ppid, rss, lstart: its ${failedColumn(line, false)} column`,
    );
  return { pid: Number(m[1]), ppid: Number(m[2]), rssGiB: Number(m[3]) / KIB_PER_GIB, startedAt };
}

/**
 * `ps -axww -o pid=,ppid=,rss=,lstart=,ucomm=`'s text; throws an Error naming the number of a line that does not parse
 * and its column, and never the line (R24).
 */
export function parsePs(text: string): ProcessSample[] {
  const processes = text.split('\n').flatMap((line, index) => (line.trim() === '' ? [] : [psLine(line, index + 1)]));
  if (processes.length === 0) throw new Error('it listed no process');
  return processes;
}

/**
 * `ps -axww -o pid=,ppid=,rss=,lstart=`'s text (R19, R22); throws an Error naming the number of a line that does not
 * parse and its column, and never the line (R24).
 */
export function parsePsManaged(text: string): ManagedProcessSample[] {
  const processes = text
    .split('\n')
    .flatMap((line, index) => (line.trim() === '' ? [] : [managedLine(line, index + 1)]));
  if (processes.length === 0) throw new Error('it listed no process');
  return processes;
}

/**
 * `runner.run(command, args)` within `ms`, whatever the runner does with its own bound; a non-zero exit, a throw or
 * the bound is ReadFailed naming the command line.
 */
export async function boundedRun(
  runner: CommandRunner,
  command: string,
  args: readonly string[],
  ms: number,
): Promise<CommandResult> {
  const line = [command, ...args].join(' ');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ReadFailed(line, `did not answer within ${String(ms)} ms`));
    }, ms);
  });
  try {
    return await Promise.race([
      runner.run(command, args, { timeoutMs: ms }).catch((error: unknown) => {
        throw new ReadFailed(line, error instanceof Error ? error.message : String(error), { cause: error });
      }),
      bound,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface SystemMemoryReaderProps {
  readonly runner: CommandRunner;
  /** hw.memsize, in bytes: `os.totalmem()` in production. */
  readonly hwMemsizeBytes: () => number;
  /** The monotonic clock, in ms. */
  readonly now: () => number;
  readonly logger: Logger;
}

/** R1's reader: `vm_stat` and `ps` together, each bounded at 5,000 ms; a failure of either is logged and thrown. */
export class SystemMemoryReader implements MemoryReader, PagesReader {
  constructor(private readonly props: SystemMemoryReaderProps) {}

  async read(): Promise<MemoryReading> {
    return this.together(PS_ARGS, parsePs);
  }

  /** R19, R22: the managed-only reading; no `ps` name column is asked for. */
  async readManaged(): Promise<ManagedMemoryReading> {
    return this.together(PS_MANAGED_ARGS, parsePsManaged);
  }

  /** `vm_stat` and `ps` together, each bounded at 5,000 ms; a failure of either is logged and thrown. */
  private async together<P>(
    psArgs: readonly string[],
    parse: (text: string) => P[],
  ): Promise<PagesReading & { readonly processes: readonly P[] }> {
    const [vmStat, ps] = await Promise.allSettled([
      this.command('vm_stat', [], parseVmStat),
      this.command('ps', psArgs, parse, false),
    ]);
    [vmStat, ps]
      .flatMap((settled) => (settled.status === 'rejected' ? [settled.reason as ReadFailed] : []))
      .forEach((failure) => {
        this.props.logger.error('resources.read_failed', { command: failure.command, error: failure });
      });
    if (vmStat.status === 'rejected') throw vmStat.reason;
    if (ps.status === 'rejected') throw ps.reason;
    return { ...this.reading(vmStat.value), processes: ps.value };
  }

  /**
   * The pages alone, from `vm_stat` and never `ps` (fleet-readings R3: the sampler starts no process listing); a failure
   * is logged as `read` logs it and thrown.
   */
  async readPages(): Promise<PagesReading> {
    try {
      return this.reading(await this.command('vm_stat', [], parseVmStat));
    } catch (error) {
      if (error instanceof ReadFailed)
        this.props.logger.error('resources.read_failed', { command: error.command, error });
      throw error;
    }
  }

  private reading(pages: VmStatPages): PagesReading {
    const gib = (count: number): number => (count * pages.pageBytes) / BYTES_PER_GIB;
    return {
      at: this.props.now(),
      totalGiB: this.props.hwMemsizeBytes() / BYTES_PER_GIB,
      pageBytes: pages.pageBytes,
      wiredGiB: gib(pages.wired),
      anonymousGiB: gib(pages.anonymous),
      compressorGiB: gib(pages.compressor),
    };
  }

  /**
   * One command, bounded, its exit checked and its text parsed; any failure ReadFailed naming the command. A failed
   * exit quotes the command's stderr only where `quoteStderr`: `ps`'s may hold a process's text (R24).
   */
  private async command<T>(
    command: string,
    args: readonly string[],
    parse: (text: string) => T,
    quoteStderr = true,
  ): Promise<T> {
    const line = [command, ...args].join(' ');
    const result = await boundedRun(this.props.runner, command, args, READ_TIMEOUT_MS);
    if (result.code !== 0)
      throw new ReadFailed(
        line,
        quoteStderr
          ? `exited ${String(result.code)}: ${result.stderr.trim().slice(0, STDERR_QUOTED)}`
          : `exited ${String(result.code)}`,
      );
    try {
      return parse(result.stdout);
    } catch (error) {
      throw new ReadFailed(line, (error as Error).message, { cause: error });
    }
  }
}

export interface VmProcesses {
  /** The pids of the running colima VMs' processes, found again when one it gave is not in `reading`. */
  pids(reading: ManagedMemoryReading): Promise<ReadonlySet<number>>;
  /** The pids of asha's own profile's VM alone, its containers included (fleet-readings R19). */
  ownPids(reading: ManagedMemoryReading): Promise<ReadonlySet<number>>;
}

export interface LsofVmProcessesProps {
  readonly runner: CommandRunner;
  /** colima's home folder: `<colima home>/_lima/<instance>/disk` is each VM's disk. */
  readonly colimaHome: string;
  /** asha's own profile, first, and every other profile colima's listing shows `Running`. */
  readonly runningProfiles: () => Promise<readonly string[]>;
  readonly logger: Logger;
}

/**
 * R3's finder: a VM's process is the one holding its disk file, `lsof -Fp -- <disk>`, bounded at 5,000 ms, never a
 * scan of processes and never `lsof` by pid. Run once, and again when a pid it gave is gone from a reading.
 */
export class LsofVmProcesses implements VmProcesses {
  /** Each running profile's pids, asha's own first; undefined before the first find. */
  private found: ReadonlyMap<string, ReadonlySet<number>> | undefined;

  constructor(private readonly props: LsofVmProcessesProps) {}

  async pids(reading: ManagedMemoryReading): Promise<ReadonlySet<number>> {
    const byProfile = await this.byProfile(reading);
    return new Set([...byProfile.values()].flatMap((pids) => [...pids]));
  }

  /** The pids of asha's own profile, the first one `runningProfiles` names; none when it names none. */
  async ownPids(reading: ManagedMemoryReading): Promise<ReadonlySet<number>> {
    const byProfile = await this.byProfile(reading);
    const own = byProfile.values().next();
    return own.done === true ? new Set() : own.value;
  }

  /** Each running profile's holders of its disk, asha's own first, found again when a pid it gave is gone from `reading`. */
  private async byProfile(reading: ManagedMemoryReading): Promise<ReadonlyMap<string, ReadonlySet<number>>> {
    const live = new Set(reading.processes.map((p) => p.pid));
    if (this.found !== undefined && [...this.found.values()].every((pids) => [...pids].every((pid) => live.has(pid))))
      return this.found;
    let profiles: readonly string[];
    try {
      profiles = await this.props.runningProfiles();
    } catch (error) {
      this.props.logger.error('resources.read_failed', { command: COLIMA_LIST, error });
      throw error;
    }
    const held = await Promise.all(
      profiles.map((profile) => this.holders(join(this.props.colimaHome, '_lima', limaInstance(profile), 'disk'))),
    );
    const found = new Map(profiles.map((profile, i): [string, ReadonlySet<number>] => [profile, new Set(held[i])]));
    this.found = found;
    return found;
  }

  /** The pids `lsof -Fp -- <file>` names: none when it exits 1 with nothing on either stream. */
  private async holders(file: string): Promise<number[]> {
    const args = ['-Fp', '--', file];
    try {
      const result = await boundedRun(this.props.runner, 'lsof', args, READ_TIMEOUT_MS);
      const quiet = result.stdout.trim() === '' && result.stderr.trim() === '';
      if (result.code === 1 && quiet) return [];
      if (result.code !== 0)
        throw new ReadFailed(
          ['lsof', ...args].join(' '),
          `exited ${String(result.code)}: ${result.stderr.trim().slice(0, STDERR_QUOTED)}`,
        );
      return (
        result.stdout
          .split('\n')
          // lsof's pid field: matches "p36796", rejects "f5" (a descriptor's field).
          .filter((line) => /^p\d+$/.test(line))
          .map((line) => Number(line.slice(1)))
      );
    } catch (error) {
      const failure = error as ReadFailed;
      this.props.logger.error('resources.read_failed', { command: failure.command, error: failure });
      throw failure;
    }
  }
}
