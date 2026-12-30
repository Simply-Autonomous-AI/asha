// A real resource scheduler over a scripted machine (docs/plans/archive/resource-scheduler.md R2, R6, R7; A6): the servers'
// and the job runner's tests send their requests through the one Scheduler the daemon composes, so two requests sent
// together are decided one at a time against the same free memory.

import type { MemoryReading } from '../../src/daemon/resources/reader.js';
import { Scheduler, type Evictable } from '../../src/daemon/resources/scheduler.js';
import { TenantMatcher } from '../../src/daemon/resources/tenants.js';
import { FakeRunner, RecordingLogger } from './fakes.js';

/** The machine's size and colima's allocation: 168 less the system's 4 and colima's 64 leaves 100 GiB free. */
const MACHINE_GIB = 168;
const COLIMA_GIB = 64;
/** The daemon's pid: nothing in the scripted readings is its descendant, and no process is foreign. */
const DAEMON_PID = 500;
/** Apple Silicon's page. */
const PAGE_BYTES = 16_384;

/** A machine whose every reading holds no process, nothing wired and nothing anonymous: free is (a), 100 GiB less what is held. */
function emptyReading(): MemoryReading {
  return {
    at: 0,
    totalGiB: MACHINE_GIB,
    pageBytes: PAGE_BYTES,
    wiredGiB: 0,
    anonymousGiB: 0,
    compressorGiB: 0,
    processes: [],
  };
}

export interface RealScheduler {
  readonly scheduler: Scheduler;
  readonly logger: RecordingLogger;
  /** Each reading the scheduler asked for, in order. */
  readonly reads: () => number;
}

/**
 * A Scheduler over a machine with 100 GiB free. `read` overrides a reading by its index (0 the first), for a reading
 * that never answers; `evictors` default to ones that evict nothing.
 */
export function machineScheduler(
  options: {
    readonly read?: (index: number) => Promise<MemoryReading> | undefined;
    readonly evictors?: Readonly<Record<'model' | 'environment', Evictable>>;
  } = {},
): RealScheduler {
  const logger = new RecordingLogger();
  let reads = 0;
  const none: Evictable = { evict: () => Promise.resolve(false) };
  const scheduler = new Scheduler({
    reader: {
      read: () => {
        const index = reads;
        reads += 1;
        return options.read?.(index) ?? Promise.resolve(emptyReading());
      },
      readManaged: () => {
        const index = reads;
        reads += 1;
        return options.read?.(index) ?? Promise.resolve(emptyReading());
      },
    },
    vmProcesses: { pids: () => Promise.resolve(new Set<number>()), ownPids: () => Promise.resolve(new Set<number>()) },
    vmAllocations: () => Promise.resolve({ allocatedGiB: COLIMA_GIB, otherVmsGiB: 0 }),
    tenants: () => Promise.resolve([]),
    tenantMatcher: new TenantMatcher(new FakeRunner(), logger),
    evictors: options.evictors ?? { model: none, environment: none },
    daemonPid: DAEMON_PID,
    now: () => Date.now(),
    logger,
  });
  return { scheduler, logger, reads: () => reads };
}
