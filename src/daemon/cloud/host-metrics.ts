// The live session's telemetry sample (Cloud Connect 2, the web plan's "Telemetry", R28, R29): named `host-metrics`
// because `src/daemon/telemetry/` is the portal's agent telemetry. A sample holds exactly CPU load (the one-minute load
// average), memory used and total, disk free under `ASHA_HOME`, the number of running agents and the loaded models, each
// by its catalogue id, and each of those again with its name, kind, peak and pack (`loaded`, R28 as amended 2026-12-06),
// and the model servers on the machine this daemon does not own (`others`, R28 as amended 2026-12-07, other-models.ts),
// and never a file name, a path, a user name or an agent's name. On macOS memory comes from the
// harness's own reader (`src/daemon/resources/reader.ts`, `vm_stat`: wired, anonymous and compressed pages as used); on
// any other platform from Node's `os.totalmem()` and `os.freemem()`; the `caps` frame says which. A sample is taken
// only inside an open session, is bounded at 5 s, delays no agent work (nothing awaits it but the session's own timer),
// and one that fails is skipped and logged once per failure kind per hour.

import type { Logger } from '../log.js';
import type { CommandRunner } from '../process/index.js';
import { BYTES_PER_GIB, measuredFreeGiB, SystemMemoryReader, type PagesReader } from '../resources/reader.js';
import { loadedListOk, wireLoaded, type LoadedChange, type LoadedModel } from './loaded-models.js';
import { othersListOk, type OtherModel } from './other-models.js';
import { sampleFits, TELEMETRY_BYTES, type Sample } from './relay-frames.js';
import type { RelayClock } from './relay-socket.js';

/** R29: a sample is bounded at 5 s. */
export const SAMPLE_TIMEOUT_MS = 5_000;
const HOUR_MS = 3_600_000;

/** Memory as the sample reports it, in bytes. */
export interface MemoryFigures {
  readonly usedBytes: number;
  readonly totalBytes: number;
}

/** What a sample is read from: each source injected, so a test replaces any of them. */
export interface MetricSources {
  /** `vm_stat` on macOS, `os` elsewhere (the `caps` frame's `memory`). */
  readonly memorySource: 'vm_stat' | 'os';
  readonly memory: () => Promise<MemoryFigures>;
  /** `os.loadavg()[0]`. */
  readonly cpuLoad: () => number;
  /** Bytes free on the file system that holds `ASHA_HOME`. */
  readonly diskFree: () => Promise<number>;
  /** The agents running now. */
  readonly agents: () => number;
  /** Every model loaded now (`loadedModels`): the chat models llama.cpp serves and each pack's pipeline. */
  readonly models: () => readonly LoadedModel[];
  /**
   * The model servers on this machine that this daemon does not own (`OtherModels.read`): bounded on its own and never
   * rejecting, so it never fails a sample.
   */
  readonly others: () => Promise<readonly OtherModel[]>;
}

/**
 * macOS memory from the harness's reader: what is used is the total less the reader's one definition of free memory
 * (`measuredFreeGiB`: wired, anonymous and compressed pages are what is used; host-facts R19).
 */
export function readerMemory(reader: PagesReader): () => Promise<MemoryFigures> {
  return async () => {
    const reading = await reader.readPages();
    return {
      usedBytes: Math.round((reading.totalGiB - measuredFreeGiB(reading)) * BYTES_PER_GIB),
      totalBytes: Math.round(reading.totalGiB * BYTES_PER_GIB),
    };
  };
}

/** Memory from Node's `os`, for every platform but macOS. */
export function osMemory(os: { totalmem(): number; freemem(): number }): () => Promise<MemoryFigures> {
  return () => Promise.resolve({ usedBytes: os.totalmem() - os.freemem(), totalBytes: os.totalmem() });
}

/** What {@link machineMemory} reads the machine with: each injected, so a test replaces any of them. */
export interface MachineMemoryProps {
  /** `process.platform`: `darwin` reads `vm_stat`, every other platform Node's `os`. */
  readonly platform: NodeJS.Platform;
  readonly runner: CommandRunner;
  readonly os: { readonly totalmem: () => number; readonly freemem: () => number };
  /** The monotonic clock, in ms (`performance.now`). */
  readonly now: () => number;
  readonly logger: Logger;
}

/**
 * The one definition of this machine's memory (R28): what the live session's sample sends, and what `asha --cloud
 * status` prints, so the server card's Memory dial on the website and the command agree (A16). On macOS the harness's reader, bounded at
 * 5 s a command and logging a failure; elsewhere Node's `os`. `source` is the `caps` frame's `memory`.
 */
export function machineMemory(props: MachineMemoryProps): {
  readonly source: MetricSources['memorySource'];
  readonly read: () => Promise<MemoryFigures>;
} {
  if (props.platform !== 'darwin') return { source: 'os', read: osMemory(props.os) };
  return {
    source: 'vm_stat',
    read: readerMemory(
      new SystemMemoryReader({
        runner: props.runner,
        hwMemsizeBytes: props.os.totalmem,
        now: props.now,
        logger: props.logger,
      }),
    ),
  };
}

class SampleTimeout extends Error {
  constructor() {
    super(`the sample took longer than ${String(SAMPLE_TIMEOUT_MS)} ms`);
    this.name = 'SampleTimeout';
  }
}

/** A finite number from 0, or a failure: every field of a sample holds a number (R28). */
function count(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`the sample's ${name} is not a number from 0`);
  return value;
}

/** The sampler: `take` returns a sample, or undefined when one could not be taken in 5 s. */
export class HostMetrics {
  /** When each failure kind was last logged. */
  private readonly logged = new Map<string, number>();
  /** Each change made to `loaded` that has been logged (`changed`). */
  private readonly said = new Set<string>();

  constructor(
    private readonly sources: MetricSources,
    private readonly clock: RelayClock,
    private readonly logger: Logger,
  ) {}

  async take(): Promise<Sample | undefined> {
    let cancel: (() => void) | undefined;
    const timeout = new Promise<never>((_, reject) => {
      cancel = this.clock.schedule(() => {
        reject(new SampleTimeout());
      }, SAMPLE_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.read(), timeout]);
    } catch (error) {
      this.failed(error);
      return undefined;
    } finally {
      cancel?.();
    }
  }

  private async read(): Promise<Sample> {
    const [memory, diskFree, others] = await Promise.all([
      this.sources.memory(),
      this.sources.diskFree(),
      this.sources.others(),
    ]);
    // An entry the wire rules refuse costs that entry, never the sample (review M1 of 00b42c194).
    const { loaded, changes } = wireLoaded(this.sources.models());
    changes.forEach((change) => {
      this.changed(change);
    });
    if (!loadedListOk(loaded)) throw new Error('the loaded models are not of their form');
    // The other programs' servers never cost the sample: a list the wire would refuse is sent empty, logged.
    const sent = othersListOk(others) ? others : this.refusedOthers();
    const sample: Sample = {
      cpuLoad: count('cpuLoad', this.sources.cpuLoad()),
      memUsed: count('memUsed', memory.usedBytes),
      memTotal: count('memTotal', memory.totalBytes),
      diskFree: count('diskFree', diskFree),
      agents: count('agents', this.sources.agents()),
      models: loaded.map((model) => model.id),
      loaded: [...loaded],
      others: [...sent],
    };
    return this.fitted(this.othersFitted(sample, sent.length), loaded.length);
  }

  /**
   * `sample` with its last `others` entries left out, each logged once, until it fits its frame with the widest usage
   * figures; another program's server goes before any model this daemon holds.
   */
  private othersFitted(sample: Sample, kept: number): Sample {
    const others = sample.others ?? [];
    const fits = { ...sample, others: others.slice(0, kept) };
    if (kept === 0 || sampleFits(fits)) return fits;
    const last = others[kept - 1];
    if (last !== undefined) {
      const why = `the sample would be over its ${String(TELEMETRY_BYTES)} bytes`;
      const key = JSON.stringify({ other: last, why });
      if (!this.said.has(key)) {
        this.said.add(key);
        this.logger.warn('cloud.others_dropped', { program: last.program, name: last.name, why });
      }
    }
    return this.othersFitted(sample, kept - 1);
  }

  /**
   * `sample` with its last `loaded` entries left out, each logged, until it fits its frame with the widest usage figures
   * (review L1 of 00b42c194); `models` still names every one. Eight `models` ids alone are well under the frame.
   */
  private fitted(sample: Sample, kept: number): Sample {
    const loaded = sample.loaded ?? [];
    const fits = { ...sample, loaded: loaded.slice(0, kept) };
    if (sampleFits(fits)) return fits;
    if (kept === 0) throw new Error(`the sample is over its ${String(TELEMETRY_BYTES)} bytes with no loaded model`);
    const last = loaded[kept - 1];
    if (last !== undefined)
      this.changed({ id: last.id, dropped: `the sample would be over its ${String(TELEMETRY_BYTES)} bytes` });
    return this.fitted(sample, kept - 1);
  }

  /** No other programs' servers, logged once a daemon: the scan gave a list the wire would refuse. */
  private refusedOthers(): readonly OtherModel[] {
    const key = 'others refused';
    if (!this.said.has(key)) {
      this.said.add(key);
      this.logger.error('cloud.others_dropped', {
        error: new Error('the other model servers are not of their form, so none is sent'),
      });
    }
    return [];
  }

  /** A change {@link wireLoaded} or the frame's size made to `loaded`: logged once a daemon for each entry and change. */
  private changed(change: LoadedChange): void {
    const key = JSON.stringify(change);
    if (this.said.has(key)) return;
    this.said.add(key);
    if ('dropped' in change) this.logger.warn('cloud.loaded_dropped', { id: change.id, why: change.dropped });
    else this.logger.warn('cloud.loaded_renamed', { id: change.id, ...change.renamed });
  }

  /** Logged once per failure kind (its error's name) per hour (R29). */
  private failed(error: unknown): void {
    const kind = error instanceof Error ? error.name : typeof error;
    const now = this.clock.now();
    const last = this.logged.get(kind);
    if (last !== undefined && now - last < HOUR_MS) return;
    this.logged.set(kind, now);
    this.logger.error('cloud.sample_failed', { kind, error });
  }
}
