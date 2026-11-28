// The live session's telemetry sample (Cloud Connect 2, the web plan's "Telemetry", R28, R29): named `host-metrics`
// because `src/daemon/telemetry/` is the portal's agent telemetry. A sample holds exactly CPU load (the one-minute load
// average), memory used and total, disk free under `ASHA_HOME`, the number of running agents and the loaded models, each
// by its catalogue id, and never a file name, a path, a user name or an agent's name. On macOS memory comes from the
// harness's own reader (`src/daemon/resources/reader.ts`, `vm_stat`: wired, anonymous and compressed pages as used); on
// any other platform from Node's `os.totalmem()` and `os.freemem()`; the `caps` frame says which. A sample is taken
// only inside an open session, is bounded at 5 s, delays no agent work (nothing awaits it but the session's own timer),
// and one that fails is skipped and logged once per failure kind per hour.

import type { Logger } from '../log.js';
import type { MemoryReader } from '../resources/reader.js';
import type { Sample } from './relay-frames.js';
import type { RelayClock } from './relay-socket.js';

/** R29: a sample is bounded at 5 s. */
export const SAMPLE_TIMEOUT_MS = 5_000;
const HOUR_MS = 3_600_000;
const BYTES_PER_GIB = 1_073_741_824;

/**
 * A catalogue id as the harness's catalogue spells one: lower-case letters, digits, dots, dashes and underscores, so a
 * path (a slash) or a file name with a space cannot pass for one (R28). Matches `"qwen3-8b-q4_k_m"`; rejects
 * `"models/a.gguf"` and `"A Model"`.
 * https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._-%5D%7B0%2C127%7D%24&testString=qwen3-8b-q4_k_m
 */
const CATALOGUE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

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
  /** The loaded models' catalogue ids. */
  readonly models: () => readonly string[];
}

/** macOS memory from the harness's reader: wired, anonymous and compressed pages are what is used. */
export function readerMemory(reader: MemoryReader): () => Promise<MemoryFigures> {
  return async () => {
    const reading = await reader.read();
    return {
      usedBytes: Math.round((reading.wiredGiB + reading.anonymousGiB + reading.compressorGiB) * BYTES_PER_GIB),
      totalBytes: Math.round(reading.totalGiB * BYTES_PER_GIB),
    };
  };
}

/** Memory from Node's `os`, for every platform but macOS. */
export function osMemory(os: { totalmem(): number; freemem(): number }): () => Promise<MemoryFigures> {
  return () => Promise.resolve({ usedBytes: os.totalmem() - os.freemem(), totalBytes: os.totalmem() });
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
    const [memory, diskFree] = await Promise.all([this.sources.memory(), this.sources.diskFree()]);
    const models = this.sources.models();
    if (!models.every((model) => CATALOGUE_ID.test(model)))
      throw new Error('a loaded model is not named by a catalogue id');
    return {
      cpuLoad: count('cpuLoad', this.sources.cpuLoad()),
      memUsed: count('memUsed', memory.usedBytes),
      memTotal: count('memTotal', memory.totalBytes),
      diskFree: count('diskFree', diskFree),
      agents: count('agents', this.sources.agents()),
      models: [...models],
    };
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
