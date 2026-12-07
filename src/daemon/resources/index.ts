// The resource scheduler's public surface (docs/plans/archive/resource-scheduler.md): consumers import from here, never from
// reader.ts, tenants.ts or scheduler.ts; and the one function that builds the host's scheduler, for the composition
// root and for the tools that serve a model outside a daemon (R6: every start is admitted, whoever starts it).

import { homedir } from 'node:os';
import { join } from 'node:path';

import { parseColimaList } from '../container-runtime/vm.js';
import type { Logger } from '../log.js';
import type { CommandRunner } from '../process/index.js';
import { COLIMA_LIST, LsofVmProcesses, READ_TIMEOUT_MS, ReadFailed, SystemMemoryReader, boundedRun } from './reader.js';
import { Scheduler, type Evictable } from './scheduler.js';
import { TenantMatcher, readTenants, tenantsFile } from './tenants.js';

export { TenantRefused, setTenant, unsetTenant } from './tenants.js';
export { Scheduler, type Admission, type Evictable } from './scheduler.js';

/**
 * colima's home, whose `_lima/<instance>/disk` is each VM's disk (R3): `~/.colima`, where colima keeps its profiles
 * and where rules/containers.md names its sockets (the implementing agent's reading; colima's `COLIMA_HOME` is not
 * read, since nothing guesses an environment).
 */
function colimaHome(): string {
  return join(homedir(), '.colima');
}

/**
 * The profiles whose VMs R3's finder looks for: `profile`, asha's own, and every other `colima list --json` shows
 * `Running`, bounded at 5,000 ms; a failure is ReadFailed naming the listing.
 */
export async function runningProfiles(runner: CommandRunner, profile: string): Promise<readonly string[]> {
  const result = await boundedRun(runner, 'colima', ['list', '--json'], READ_TIMEOUT_MS);
  if (result.code !== 0) throw new ReadFailed(COLIMA_LIST, `exited ${String(result.code)}: ${result.stderr.trim()}`);
  let listed;
  try {
    listed = parseColimaList(result.stdout);
  } catch (error) {
    throw new ReadFailed(COLIMA_LIST, (error as Error).message, { cause: error });
  }
  const others = listed.filter((vm) => vm.name !== profile && vm.status === 'Running').map((vm) => vm.name);
  return [profile, ...others];
}

export interface HostSchedulerProps {
  readonly runner: CommandRunner;
  readonly logger: Logger;
  /** ASHA_HOME, whose tenants.json is read at every decision (R4). */
  readonly home: string;
  /** asha's colima profile. */
  readonly profile: string;
  /** The VMs' allocations (asha-vm R10), as the memory rule reads them. */
  readonly vmAllocations: () => Promise<{ readonly allocatedGiB: number; readonly otherVmsGiB: number }>;
  /** hw.memsize, in bytes. */
  readonly hwMemsizeBytes: () => number;
  /** The servers that stop an idle holder at once (R8); read when an eviction is made, so they may be bound later. */
  readonly evictors: Readonly<Record<'model' | 'environment', Evictable>>;
  /** The monotonic clock, in ms. */
  readonly now: () => number;
}

/** The host's one scheduler (R1–R8): its reader, the VM finder, the tenants and their matcher, wired. */
export function hostScheduler(props: HostSchedulerProps): Scheduler {
  const { runner, logger } = props;
  return new Scheduler({
    reader: new SystemMemoryReader({ runner, hwMemsizeBytes: props.hwMemsizeBytes, now: props.now, logger }),
    vmProcesses: new LsofVmProcesses({
      runner,
      colimaHome: colimaHome(),
      runningProfiles: () => runningProfiles(runner, props.profile),
      logger,
    }),
    vmAllocations: props.vmAllocations,
    tenants: () => readTenants(tenantsFile(props.home)),
    tenantMatcher: new TenantMatcher(runner, logger),
    evictors: props.evictors,
    daemonPid: process.pid,
    now: props.now,
    logger,
  });
}
