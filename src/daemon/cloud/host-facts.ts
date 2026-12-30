// What a bound server tells its account about its machine (docs/plans/archive/host-facts.md), in three parts.
//
// `ASHA_HOME/cloud/host-facts.json` (R8, R11, R13): what this binding's owner was shown at `asha --login`, by number.
// `notice` is the hardware notice's number (R7, HARDWARE_NOTICE_NUMBER), stored by the `--login` that printed it, or
// by `asha --cloud hardware on` once its owner agreed to the same notice, and `null` once `hardware off` or an answer of
// no (FM-E01-S01-T01, FM-E01-S01-T02); `usageText` is the agreement text whose words name CPU use and GPU use
// (AGREEMENT_NUMBER: 3 since 2026-12-02, and 4 since 2026-12-16, which names them too; 3 to 6 are read as agreed, 6 at
// text 5's scope, FM-E06-S01-T07), stored
// when the login turned telemetry on, and `null` otherwise. Written by `--login` and `asha --cloud hardware`, removed
// by `--logout`, read by the daemon at each check-in and each sample, so a change takes effect with no restart; it
// names the host id it was set for, as relay.json does, so an earlier binding's is read as none.
//
// The hardware description (R1 to R4): model, chip, CPU and GPU core counts, total memory, the size of the disk that
// holds ASHA_HOME and the macOS version, each from one named source, each checked, and each left out and logged when
// it cannot be read: never a default. A fact that could not be read is read again at a later check-in, and one that was
// read is kept (FM-E01-S02-T01). `system_profiler` is run only with `-detailLevel mini`, which prints no serial
// number, hardware UUID or provisioning UDID, and only two of its fields are taken; no command's output reaches a log
// line or an error. A check-in carries the object only for a binding whose `notice` is the current number (R5), so
// nothing is read for an unbound server or one bound before the notice (R21).

import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import { writePrivateFile } from '../private-file/index.js';
import { CommandTimedOut, type CommandRunner } from '../process/index.js';
import { boundedRun, READ_TIMEOUT_MS, ReadFailed } from '../resources/reader.js';
import { agreementAccepted, storedAgreement, type StoredAgreement } from './agreement-number.js';
import type { ChannelFiles } from './channel-settings.js';
import { objectOf, shown } from './fields.js';
import { GPU_ARGS, IOREG } from './host-usage.js';
import { RelayFileCorrupt } from './relay-settings.js';
import type { RelayClock } from './relay-socket.js';

const DIR_MODE = 0o700;
const JSON_INDENT = 2;
const HOUR_MS = 3_600_000;
const KEYS = 'hostId,notice,usageText';
const KEYS_OFFERED = 'hostId,notice,offered,usageText';

/** The binding's numbered texts, as `--login` stored them (R8). */
export interface HostFacts {
  readonly hostId: string;
  /** The hardware notice's number (R7, R9), or null where it was not shown. */
  readonly notice: number | null;
  /** The agreement text naming CPU use and GPU use that telemetry was turned on under (R11), or null. */
  readonly usageText: StoredAgreement | null;
  /**
   * The text `asha --login` offered this binding's owner to renew to (FM-E02-S01-T02, D-0008 (a): "asks once and never
   * repeats after an answer"): present once the offer was answered, yes or no, so no later login asks; absent
   * (and the key not written) until then. A new binding has its own file, so it is asked once.
   */
  readonly offered?: number;
}

function textNumber(value: unknown): value is number | null {
  return value === null || (Number.isInteger(value) && (value as number) >= 1);
}

function factsOf(file: string, text: string): HostFacts {
  const fields = objectOf(text);
  const { hostId, notice, usageText, offered } = fields ?? {};
  const keys = fields === undefined ? '' : Object.keys(fields).sort(byCodeUnit).join(',');
  if (
    fields === undefined ||
    (keys !== KEYS && keys !== KEYS_OFFERED) ||
    (keys === KEYS_OFFERED && (typeof offered !== 'number' || !textNumber(offered))) ||
    typeof hostId !== 'string' ||
    shown(hostId) === undefined ||
    !textNumber(notice) ||
    !textNumber(usageText)
  )
    throw new RelayFileCorrupt(file);
  return {
    hostId,
    notice,
    usageText: usageText === null ? null : storedAgreement(usageText),
    ...(typeof offered === 'number' ? { offered } : {}),
  };
}

/** host-facts.json under `ASHA_HOME/cloud`. */
export class HostFactsFile {
  constructor(private readonly dir: string) {}

  private get file(): string {
    return join(this.dir, 'host-facts.json');
  }

  /** What was stored for this binding, or undefined: none stored, or stored for another. A corrupt file throws. */
  async stored(hostId: string): Promise<HostFacts | undefined> {
    let text: string | undefined;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const stored = text === undefined ? undefined : factsOf(this.file, text);
    return stored?.hostId === hostId ? stored : undefined;
  }

  async write(facts: HostFacts): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    const ordered: HostFacts = {
      hostId: facts.hostId,
      notice: facts.notice,
      usageText: facts.usageText,
      ...(facts.offered === undefined ? {} : { offered: facts.offered }),
    };
    await writePrivateFile(this.file, `${JSON.stringify(ordered, null, JSON_INDENT)}\n`);
  }

  /**
   * FM-E01-S01-T01, FM-E01-S01-T02: stores whether this binding's owner agreed to the hardware notice: its number, or
   * `null`. The usage text stored for this binding is kept, `null` where none is stored (or the file is another's). A
   * corrupt file throws and is not overwritten.
   */
  async recordNotice(hostId: string, agreed: boolean): Promise<void> {
    const stored = await this.stored(hostId);
    await this.write({
      hostId,
      notice: agreed ? HARDWARE_NOTICE_NUMBER : null,
      usageText: stored?.usageText ?? null,
      ...(stored?.offered === undefined ? {} : { offered: stored.offered }),
    });
  }

  /**
   * FM-E02-S01-T02, D-0008 (a): records that `asha --login` offered this binding the renewal to `text` and the owner
   * answered, so no later login asks. Every other field is kept. Throws where no record is stored for this binding (none,
   * or another binding's): the offer is asked after the hardware question, which records one at any answer, so a
   * missing record is not a state to go on from (PRINCIPLES §9). A corrupt file throws and is not overwritten.
   */
  async recordOffer(hostId: string, text: number): Promise<void> {
    const stored = await this.stored(hostId);
    if (stored === undefined)
      throw new Error('host-facts.json holds no record for this binding to record the offer in');
    await this.write({ ...stored, offered: text });
  }

  async remove(): Promise<void> {
    await rm(this.file, { force: true });
  }
}

/**
 * R13: whether this binding agreed to the text naming CPU use and GPU use. Where `channels.json` holds this binding's
 * channels, it alone decides (R8 as amended 2026-12-02): its agreement to the current text, with the channels `on` or
 * `watch`, is the consent, since that text names CPU use and GPU use, and turning the channels off or an older text
 * withdraws it whatever `host-facts.json` says. Elsewhere (a telemetry-only binding) `host-facts.json`'s `usageText`
 * decides. A corrupt file reads as no, logged as `cloud.host_facts_corrupt` at most once an hour; its text never
 * reaches the log.
 */
export class UsageAgreement {
  private loggedAt: number | undefined;

  constructor(
    private readonly files: Pick<HostFactsFile, 'stored'>,
    private readonly channels: Pick<ChannelFiles, 'stored'>,
    private readonly logger: Logger,
    private readonly clock: Pick<RelayClock, 'elapsed'>,
  ) {}

  async agreed(hostId: string): Promise<boolean> {
    return agreementAccepted(await this.text(hostId));
  }

  /**
   * {@link UsageAgreement.text} where a corrupt file throws {@link RelayFileCorrupt} instead of reading as none: the
   * settings' `usage` source (FM-E04-S01-T01, R14) tells a page the figure could not be read.
   */
  async strictText(hostId: string): Promise<StoredAgreement | null> {
    const channels = await this.channels.stored(hostId);
    if (channels !== undefined) return channels.mode === 'off' ? null : (channels.agreement?.number ?? null);
    return (await this.files.stored(hostId))?.usageText ?? null;
  }

  /**
   * The stored text this binding's agreement is in force as (fleet-readings R5, R7): `channels.json`'s where it holds
   * this binding's channels and they are not `off` (off withdraws it), else `host-facts.json`'s `usageText`; `null`
   * where there is none or the file is corrupt (logged as for {@link UsageAgreement.agreed}).
   */
  async text(hostId: string): Promise<StoredAgreement | null> {
    try {
      return await this.strictText(hostId);
    } catch (error) {
      if (!(error instanceof RelayFileCorrupt)) throw error;
      const now = this.clock.elapsed();
      if (this.loggedAt === undefined || now - this.loggedAt >= HOUR_MS) {
        this.loggedAt = now;
        this.logger.error('cloud.host_facts_corrupt', { error });
      }
      return null;
    }
  }
}

/**
 * R7: what every `asha --login` prints before it asks the cloud for a code. Its words change only with
 * HARDWARE_NOTICE_NUMBER (R9; a unit test pins its sha256).
 */
export const HARDWARE_NOTICE = [
  'While this server is bound, it tells your SimplyAutonomous.AI account what machine it is:',
  'its model, chip, CPU and GPU core counts, total memory, disk size and macOS version. The',
  "account keeps them on this server's record until you unbind it (asha --logout). Its serial",
  'number, hardware UUID, user names and network addresses are never sent.',
].join('\n');
/** R9: the notice's number, stored with a binding whose `--login` printed it. */
export const HARDWARE_NOTICE_NUMBER = 1;

/** R1: the machine as a check-in describes it; a field that could not be read is absent. */
export interface HostHardware {
  /** `machine_name` of `system_profiler`, as "Mac Studio". */
  readonly model?: string;
  /** `chip_type` of `system_profiler`, as "Apple M3 Ultra". */
  readonly chip?: string;
  /** Logical cores, `os.cpus().length`. */
  readonly cpuCores?: number;
  /** `gpu-core-count` of the one IOAccelerator entry. */
  readonly gpuCores?: number;
  /** `os.totalmem()`, bytes. */
  readonly memoryBytes?: number;
  /** The total size of the file system that holds ASHA_HOME, bytes (the owner, 2026-12-03). */
  readonly diskBytes?: number;
  /** `sw_vers`'s product name and version, as "macOS 27.2.1". */
  readonly os?: string;
}

type Fact = keyof HostHardware;
type FactReason = 'exit' | 'timeout' | 'parse' | 'accelerators' | 'invalid' | 'platform' | 'read';

/** R3: a text of 1 to 64 UTF-16 code units, a core count to 1,024, memory to 2^50 bytes, a disk to 2^53 - 1. */
const TEXT_MAX = 64;
const CORES_MAX = 1_024;
const MEMORY_MAX = 2 ** 50;
const DISK_MAX = Number.MAX_SAFE_INTEGER;
/** The last C0 control character, DEL, and the last C1 control character. */
const C0_LAST = 0x1f;
const DEL = 0x7f;
const C1_LAST = 0x9f;

/** Both ship with macOS at these paths; the daemon names each whole. */
const SYSTEM_PROFILER = '/usr/sbin/system_profiler';
const SW_VERS = '/usr/bin/sw_vers';
/** R2: `mini` leaves out the serial number, the hardware UUID and the provisioning UDID. */
const PROFILER_ARGS: readonly string[] = ['-json', '-detailLevel', 'mini', 'SPHardwareDataType'];

/**
 * An entry of `ioreg`'s tree starts at a line beginning `+-o `. Matches `+-o AGXAcceleratorG16X  <class …>`; rejects
 * `    | +-o child` and `"model" = "+-o"`.
 * https://regex101.com/?regex=%5E%5C%2B-o%20&flags=gm&testString=%2B-o%20AGXAcceleratorG16X%20%20%3Cclass%3E
 */
const ENTRY = /^\+-o /gm;
/** The entry's GPU core count, on its own line once trimmed: `"gpu-core-count" = 80`. */
const GPU_CORES_HEAD = '"gpu-core-count" = ';
/**
 * A whole number, as `ioreg` writes one. Matches `80` and `0`; rejects `1.5`, `-1`, `"80"` and `080`.
 * https://regex101.com/?regex=%5E(%3F%3A0%7C%5B1-9%5D%5Cd*)%24&testString=80
 */
const WHOLE = /^(?:0|[1-9]\d*)$/;

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= C0_LAST || (code >= DEL && code <= C1_LAST)) return true;
  }
  return false;
}

function textOk(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= TEXT_MAX && !hasControl(value);
}

function countOk(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

/** A fact that could not be read: which reason, and never the value or the command's output. */
class FactUnread extends Error {
  constructor(readonly reason: FactReason) {
    super(`a hardware fact could not be read: ${reason}`);
    this.name = 'FactUnread';
  }
}

export interface HostFactsReaderProps {
  readonly runner: CommandRunner;
  /** `process.platform`: only `darwin` runs a command. */
  readonly platform: NodeJS.Platform;
  /** `os.cpus().length`. */
  readonly cpus: () => number;
  /** `os.totalmem()`. */
  readonly totalmem: () => number;
  /** The total size, in bytes, of the file system that holds ASHA_HOME (`statfs`: blocks times block size). */
  readonly diskBytes: () => Promise<number>;
  readonly logger: Logger;
  /** The monotonic clock the hourly bound on a repeated failure's log line is counted on. */
  readonly clock: Pick<RelayClock, 'elapsed'>;
}

/** The seven facts, in the order the object holds them. */
const FACTS: readonly Fact[] = ['model', 'chip', 'cpuCores', 'gpuCores', 'memoryBytes', 'diskBytes', 'os'];
/** The four that come from the Mac's own programs: another platform does not attempt them (R4). */
const MAC_FACTS: readonly Fact[] = ['model', 'chip', 'gpuCores', 'os'];

/** What has been read of the machine: each fact once, as it was read. */
type Known = { -readonly [K in Fact]?: HostHardware[K] };

/**
 * R1 to R4, R21 as amended by FM-E01-S02-T01: the machine's description, one fact at a time. Each command runs with
 * no shell, bounded at 5,000 ms. A fact read stays for the daemon's life and is never read again; a fact that cannot be
 * read is absent from the object and read again at the next call, which is the next check-in that may carry it: a
 * `system_profiler` that timed out at boot no longer keeps the card empty until the daemon restarts. A command whose
 * facts were all read is not run again. A fact's failure is logged as `cloud.host_fact_unread` with its name and
 * reason, and a repeated failure of the same fact at most once an hour (the first at once); the four facts another
 * platform cannot read are logged once, at the first call, and not tried. With none read the answer is undefined.
 */
export class HostFactsReader {
  private reading: Promise<HostHardware | undefined> | undefined;
  private readonly known: Known = {};
  /** When each fact's failure was last logged, on the clock's own scale. */
  private readonly loggedAt = new Map<Fact, number>();
  private skippedLogged = false;

  constructor(private readonly props: HostFactsReaderProps) {}

  read(): Promise<HostHardware | undefined> {
    if (this.missing().length === 0) return Promise.resolve(this.hardware());
    this.reading ??= this.attempt();
    return this.reading;
  }

  /** The facts this platform can read that have not been read. */
  private missing(): Fact[] {
    const mac = this.props.platform === 'darwin';
    return FACTS.filter((fact) => this.known[fact] === undefined && (mac || !MAC_FACTS.includes(fact)));
  }

  /** The object of what has been read, in the order of FACTS, or undefined when nothing has. */
  private hardware(): HostHardware | undefined {
    const read = FACTS.flatMap((fact) => (this.known[fact] === undefined ? [] : [[fact, this.known[fact]] as const]));
    return read.length === 0 ? undefined : Object.fromEntries(read);
  }

  /** One pass over the facts not yet read; a call that arrives meanwhile has this pass's answer. */
  private async attempt(): Promise<HostHardware | undefined> {
    try {
      await this.readMissing();
    } finally {
      this.reading = undefined;
    }
    return this.hardware();
  }

  private async readMissing(): Promise<void> {
    const missing = this.missing();
    const wants = (...facts: Fact[]): boolean => facts.some((fact) => missing.includes(fact));
    if (this.props.platform !== 'darwin') this.skipMac();
    const reads: Promise<void>[] = [];
    if (wants('model', 'chip')) reads.push(this.profile(missing));
    if (wants('gpuCores')) reads.push(this.keep('gpuCores', () => this.gpuCores()));
    if (wants('os')) reads.push(this.keep('os', () => this.os()));
    if (wants('diskBytes')) reads.push(this.keep('diskBytes', async () => this.count(await this.disk(), DISK_MAX)));
    await Promise.all(reads);
    if (wants('cpuCores')) await this.keep('cpuCores', () => this.count(this.props.cpus(), CORES_MAX));
    if (wants('memoryBytes')) await this.keep('memoryBytes', () => this.count(this.props.totalmem(), MEMORY_MAX));
  }

  /** R4: on another platform the Mac's facts are not attempted; each is logged once, at warn. */
  private skipMac(): void {
    if (this.skippedLogged) return;
    this.skippedLogged = true;
    for (const fact of MAC_FACTS) this.props.logger.warn('cloud.host_fact_unread', { fact, reason: 'platform' });
  }

  /** One fact kept once read; unread, its reason is logged (at most once an hour), and it is tried again next time. */
  private async keep<K extends Fact>(fact: K, read: () => HostHardware[K] | Promise<HostHardware[K]>): Promise<void> {
    try {
      this.known[fact] = await read();
    } catch (error) {
      this.unread(fact, error instanceof FactUnread ? error.reason : 'read');
    }
  }

  /** The log line of an unread fact: the first at once, a repeat of the same fact only an hour after the last. */
  private unread(fact: Fact, reason: FactReason): void {
    const now = this.props.clock.elapsed();
    const last = this.loggedAt.get(fact);
    if (last !== undefined && now - last < HOUR_MS) return;
    this.loggedAt.set(fact, now);
    this.props.logger.error('cloud.host_fact_unread', {
      fact,
      reason,
      error: new Error(`the host's ${fact} could not be read: ${reason}`),
    });
  }

  private count(value: number, max: number): number {
    if (!countOk(value, max)) throw new FactUnread('invalid');
    return value;
  }

  /** The file system's size within 5,000 ms: a home on a volume that does not answer must not hold a check-in. */
  private async disk(): Promise<number> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new FactUnread('timeout'));
      }, READ_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.props.diskBytes(), bound]);
    } catch (error) {
      // The file system's own error may name a path: only the reason is kept.
      throw error instanceof FactUnread ? error : new FactUnread('read');
    } finally {
      clearTimeout(timer);
    }
  }

  /** A command's standard output; a non-zero exit, a throw or the bound is FactUnread. Stderr is never read. */
  private async run(command: string, args: readonly string[]): Promise<string> {
    let result;
    try {
      result = await boundedRun(this.props.runner, command, args, READ_TIMEOUT_MS);
    } catch (error) {
      // boundedRun's own bound has no cause; the runner's is CommandTimedOut. Anything else could not start or run.
      const timedOut =
        error instanceof ReadFailed && (error.cause === undefined || error.cause instanceof CommandTimedOut);
      throw new FactUnread(timedOut ? 'timeout' : 'exit');
    }
    if (result.code !== 0) throw new FactUnread('exit');
    return result.stdout;
  }

  /**
   * R1, R2: `machine_name` and `chip_type` of one `system_profiler` run, and no other field of it. Only the facts of
   * `missing` are taken from it and logged: one already read is neither replaced nor reported again.
   */
  private async profile(missing: readonly Fact[]): Promise<void> {
    let fields: { readonly machine_name?: unknown; readonly chip_type?: unknown };
    try {
      const stdout = await this.run(SYSTEM_PROFILER, PROFILER_ARGS);
      let first: unknown;
      try {
        const parsed = JSON.parse(stdout) as { readonly SPHardwareDataType?: unknown } | null;
        first = Array.isArray(parsed?.SPHardwareDataType) ? (parsed.SPHardwareDataType as unknown[])[0] : undefined;
      } catch {
        // JSON.parse's message quotes the text: only the reason is kept.
        throw new FactUnread('parse');
      }
      if (typeof first !== 'object' || first === null) throw new FactUnread('parse');
      fields = first;
    } catch (error) {
      const reason = error instanceof FactUnread ? error.reason : 'read';
      for (const fact of ['model', 'chip'] as const) if (missing.includes(fact)) this.unread(fact, reason);
      return;
    }
    const text = (fact: 'model' | 'chip', value: unknown): void => {
      if (!missing.includes(fact)) return;
      if (textOk(value)) this.known[fact] = value;
      else this.unread(fact, value === undefined ? 'parse' : 'invalid');
    };
    text('model', fields.machine_name);
    text('chip', fields.chip_type);
  }

  /** R1: `gpu-core-count` of the one IOAccelerator entry. */
  private async gpuCores(): Promise<number> {
    const stdout = await this.run(IOREG, GPU_ARGS);
    if ((stdout.match(ENTRY) ?? []).length !== 1) throw new FactUnread('accelerators');
    // Whatever follows the key is taken, so a value that is not a whole number is seen and refused.
    const raw = stdout
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith(GPU_CORES_HEAD))
      ?.slice(GPU_CORES_HEAD.length)
      .trim();
    if (raw === undefined) throw new FactUnread('parse');
    if (!WHOLE.test(raw)) throw new FactUnread('invalid');
    return this.count(Number(raw), CORES_MAX);
  }

  /** R1: `sw_vers -productName`, one space, `sw_vers -productVersion`, each trimmed. */
  private async os(): Promise<string> {
    const [name, version] = await Promise.all([
      this.run(SW_VERS, ['-productName']),
      this.run(SW_VERS, ['-productVersion']),
    ]);
    const os = `${name.trim()} ${version.trim()}`;
    if (name.trim() === '' || version.trim() === '' || !textOk(os)) throw new FactUnread('invalid');
    return os;
  }
}

/**
 * R5, R8, R21: the hardware a check-in of this binding may carry: the reader's object where `host-facts.json` holds
 * the current notice number for this host, and undefined otherwise, with nothing read. A corrupt file reads as none
 * and is logged as `cloud.host_facts_corrupt`, and a file that cannot be read at all as `cloud.host_fact_unread`
 * (`fact: 'all'`, `reason: 'notice'`), each at most once an hour: neither stops the check-in.
 */
export class CheckinHardware {
  private loggedAt: number | undefined;

  constructor(
    private readonly files: Pick<HostFactsFile, 'stored'>,
    private readonly reader: Pick<HostFactsReader, 'read'>,
    private readonly logger: Logger,
    private readonly clock: Pick<RelayClock, 'elapsed'>,
  ) {}

  async of(hostId: string): Promise<HostHardware | undefined> {
    let notice: number | null | undefined;
    try {
      notice = (await this.files.stored(hostId))?.notice;
    } catch (error) {
      // Whatever kept the file from being read, the check-in goes without the hardware: an optional field never
      // stops it (R6's purpose). A corrupt file under its own event, any other failure as a fact unread.
      const now = this.clock.elapsed();
      if (this.loggedAt === undefined || now - this.loggedAt >= HOUR_MS) {
        this.loggedAt = now;
        if (error instanceof RelayFileCorrupt) this.logger.error('cloud.host_facts_corrupt', { error });
        else this.logger.error('cloud.host_fact_unread', { fact: 'all', reason: 'notice', error });
      }
      return undefined;
    }
    return notice === HARDWARE_NOTICE_NUMBER ? this.reader.read() : undefined;
  }
}
