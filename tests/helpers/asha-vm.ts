// asha's own colima VM, for a process that reaches real containers with no daemon of its own (docs/plans/archive/asha-vm.md
// R12): the suites, and the tools that run beside them. The profile is ASHA_VM_PROFILE; the socket is read from
// colima's status of it, never written out as a path and never taken from a Docker context's name.

import {
  ColimaRuntime,
  parseDockerSocket,
  readVmAllocations,
  readVmReport,
} from '../../src/daemon/container-runtime/index.js';
import { ASHA_VM_PROFILE, type VmSizeSets } from '../../src/daemon/container-runtime/vm.js';
import type { Logger } from '../../src/daemon/log.js';
import {
  SpawnInteractiveLauncher,
  SpawnProcessLauncher,
  tail,
  type CommandRunner,
} from '../../src/daemon/process/index.js';

/** Bound on `colima status` (the runtime's own STATUS_TIMEOUT_MS). */
const STATUS_TIMEOUT_MS = 30_000;

/**
 * The Docker socket of asha's VM, as `DOCKER_HOST` takes it (`unix://…`): `colima status --profile asha --json`,
 * within 30,000 ms. A status that fails — the VM is stopped, or was never created — throws with its output; nothing
 * here starts or creates a VM.
 */
export async function ashaDockerHost(runner: Pick<CommandRunner, 'run'>): Promise<string> {
  const result = await runner.run('colima', ['status', '--profile', ASHA_VM_PROFILE, '--json'], {
    timeoutMs: STATUS_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    const output = tail([result.stdout, result.stderr].join('\n'));
    throw new Error(
      `colima status --profile ${ASHA_VM_PROFILE} --json failed (exit ${String(result.code)}): ${output}`,
    );
  }
  return parseDockerSocket(result.stdout);
}

/** The VM's figures as a process with no runtime of its own needs them (R18): what the VM reports, and the allocations. */
export interface AshaVmFigures {
  readonly memoryGiB: number;
  readonly cpus: number;
  readonly allocatedGiB: number;
  readonly otherVmsGiB: number;
}

/** What `ensureAshaVm` runs with: the runner, the machine and the size sets a missing VM is created from, and the logger. */
export interface EnsureAshaVmProps {
  readonly runner: CommandRunner;
  readonly machine: () => { readonly memoryGiB: number; readonly cpus: number };
  readonly sizeSets: VmSizeSets;
  readonly logger: Logger;
}

/**
 * asha's VM made sure of, and its figures (R18), for the suites' global setup, the studio preflight and
 * tools/eval-media: a ColimaRuntime built as the composition root builds one, its `ensureRunning()` — which creates the
 * VM by the daemon's own rule when it is missing, starts it when it is stopped and checks its mount table — then the
 * VM's report through its socket (R9) and the allocations from colima's listing (R10). No container is started, so the
 * home id names nothing: it is the id of no home.
 */
export async function ensureAshaVm(props: EnsureAshaVmProps): Promise<AshaVmFigures> {
  const runtime = new ColimaRuntime({
    runner: props.runner,
    launcher: new SpawnProcessLauncher(),
    interactive: new SpawnInteractiveLauncher(),
    logger: props.logger,
    profile: ASHA_VM_PROFILE,
    homeId: '00000000',
    clock: () => new Date(),
    machine: props.machine,
    sizeSets: props.sizeSets,
  });
  await runtime.ensureRunning();
  const report = await readVmReport(props.runner, () => runtime.dockerSocket());
  const { allocatedGiB, otherVmsGiB } = await readVmAllocations(props.runner, ASHA_VM_PROFILE);
  return { memoryGiB: report.memoryGiB, cpus: report.cpus, allocatedGiB, otherVmsGiB };
}
