// `asha --create-vm cpus=<n> memory=<GiB> disk=<GiB>` (docs/plans/archive/asha-vm.md R8): creates asha's own colima VM at
// sizes the owner gives, in place of the sizes the daemon's rule gives this machine. An override only: no person need
// choose a size, since the daemon's first readiness check on a machine creates the VM. It is refused when colima
// already lists the VM — asha never deletes one (R4), and resizes one only by `asha --resize-vm` (R19).
//
// `asha --resize-vm cpus=<n> memoryGiB=<n>` (R19, the owner's answer to coding-team-asha-vm-resize, 2026-11-28): asha's
// own VM alone stopped and started again at new CPUs and memory, its disk kept; refused while a daemon runs for the
// home or a container runs in the VM; the old sizes started again when the new start fails; the new sizes read back.

import { ContainerRuntimeError, parseDockerSocket } from '../daemon/container-runtime/index.js';
import {
  ASHA_VM_PROFILE,
  MACHINE_KEEPS_GIB,
  VM_MEMORY_FLOOR_GIB,
  createArgs,
  parseColimaList,
  resizeStartArgs,
  type ListedVm,
  type VmSizes,
} from '../daemon/container-runtime/vm.js';
import type { Logger } from '../daemon/log.js';
import { CommandNotFound, CommandTimedOut, type CommandRunner } from '../daemon/process/index.js';
import { harnessPaths } from '../shared/paths.js';
import { EXIT } from '../shared/lines.js';
import type { Ctx } from './commands.js';

/** Bound on `colima list --json`, and on the create (the runtime's own bounds). */
const LIST_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 600_000;
/** The disk's bounds in GiB (R8); the memory's are vm.ts's own, the daemon's rule's. */
const DISK_GIB = { lo: 100, hi: 2_000 } as const;
const GIB = 2 ** 30;

/** The three words the command takes, each once: the key, and its range on a machine of `memoryGiB` and `cpus`. */
function ranges(machine: { readonly memoryGiB: number; readonly cpus: number }) {
  return [
    { key: 'cpus', lo: 1, hi: machine.cpus },
    { key: 'memory', lo: VM_MEMORY_FLOOR_GIB, hi: machine.memoryGiB - MACHINE_KEEPS_GIB },
    { key: 'disk', lo: DISK_GIB.lo, hi: DISK_GIB.hi },
  ] as const;
}

/** What `createVmSizes` makes of the command's words: the three sizes, or what is wrong with them. */
export type CreateVmSizes = { readonly sizes: VmSizes } | { readonly problem: string };

/**
 * The sizes `argv` asks for, or what is wrong with it: each of `cpus=`, `memory=` and `disk=` exactly once, a whole
 * number within its range, and nothing else.
 */
export function createVmSizes(
  argv: readonly string[],
  machine: { readonly memoryGiB: number; readonly cpus: number },
): CreateVmSizes {
  const given = new Map<string, string>();
  const known = ranges(machine);
  for (const arg of argv) {
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg : arg.slice(0, eq);
    if (eq === -1 || !known.some((range) => range.key === key)) return { problem: `unrecognized argument: ${arg}` };
    if (given.has(key)) return { problem: `${key}= given twice` };
    given.set(key, arg.slice(eq + 1));
  }
  const sizes: Record<string, number> = {};
  for (const { key, lo, hi } of known) {
    const text = given.get(key);
    const value = text !== undefined && /^\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!(value >= lo && value <= hi))
      return { problem: `${key} must be a whole number from ${String(lo)} to ${String(hi)}` };
    sizes[key] = value;
  }
  return {
    sizes: { cpus: sizes['cpus'] as number, memoryGiB: sizes['memory'] as number, diskGiB: sizes['disk'] as number },
  };
}

/** The refusal of a create when colima already lists the VM (R8): its CPUs, memory and disk, and the owner's own command. */
function alreadyExists(vm: ListedVm): string {
  return `asha's VM already exists: cpus ${String(vm.cpus)}, memory ${String(vm.memoryBytes / GIB)} GiB, disk ${String(vm.diskBytes / GIB)} GiB; delete it with "colima delete --profile ${ASHA_VM_PROFILE}" to make it again`;
}

/**
 * --create-vm: validates the three sizes against this machine, reads colima's listing, and runs exactly the create
 * command (`createArgs`) through the dependencies' runner, bounded at 600,000 ms. Nothing is run for a value outside
 * its range; no `colima start` is run when the listing names the VM, or cannot be read. A colima that is not on PATH,
 * a listing or a create that passes its bound, and a listing that does not parse are each one ✗ line, exit 1.
 */
export async function createVmCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  try {
    return await createVm(ctx, argv);
  } catch (error) {
    if (!(
      error instanceof CommandNotFound ||
      error instanceof CommandTimedOut ||
      error instanceof ContainerRuntimeError
    ))
      throw error;
    ctx.stderr(`✗ ${error.message}\n`);
    return EXIT.failed;
  }
}

/** createVmCommand's work; what colima's runner and the listing's parse throw is createVmCommand's to say. */
async function createVm(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const paths = harnessPaths(ctx.env);
  const dependencies = ctx.dependencies(paths, ctx.createLogger(paths));
  const asked = createVmSizes(argv, dependencies.machine());
  if ('problem' in asked) {
    ctx.stderr(`${asked.problem}\nusage: asha --create-vm cpus=<n> memory=<GiB> disk=<GiB>\n`);
    return EXIT.usage;
  }
  const { sizes } = asked;
  const runner = dependencies.commandRunner;
  const listing = await runner.run('colima', ['list', '--json'], { timeoutMs: LIST_TIMEOUT_MS });
  if (listing.code !== 0) {
    ctx.stderr(`✗ colima list --json failed, so nothing was created:\n${listing.stdout}${listing.stderr}\n`);
    return EXIT.failed;
  }
  const listed = parseColimaList(listing.stdout).find((vm) => vm.name === ASHA_VM_PROFILE);
  if (listed !== undefined) {
    ctx.stderr(`✗ ${alreadyExists(listed)}\n`);
    return EXIT.failed;
  }
  const created = await runner.run('colima', createArgs(ASHA_VM_PROFILE, sizes), { timeoutMs: CREATE_TIMEOUT_MS });
  if (created.code !== 0) {
    ctx.stderr(`✗ colima start --profile ${ASHA_VM_PROFILE} failed:\n${created.stdout}${created.stderr}\n`);
    return EXIT.failed;
  }
  ctx.stdout(
    `asha's VM is created: cpus ${String(sizes.cpus)}, memory ${String(sizes.memoryGiB)} GiB, disk ${String(sizes.diskGiB)} GiB\n`,
  );
  return EXIT.ok;
}

/** The resize's bounds (R19): the status and the container listing as the listing's, the stop's, the start's as the create's. */
const STATUS_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 300_000;
const RESIZE_USAGE = 'usage: asha --resize-vm cpus=<n> memoryGiB=<n>';

/** A resize's two sizes. */
interface Resize {
  readonly cpus: number;
  readonly memoryGiB: number;
}

/** The sizes `argv` asks a resize for, or what is wrong with it: `cpus=` and `memoryGiB=` each once, in range. */
function resizeSizes(
  argv: readonly string[],
  machine: { readonly memoryGiB: number; readonly cpus: number },
): { readonly sizes: Resize } | { readonly problem: string } {
  const known = [
    { key: 'cpus', lo: 1, hi: machine.cpus },
    { key: 'memoryGiB', lo: VM_MEMORY_FLOOR_GIB, hi: machine.memoryGiB - MACHINE_KEEPS_GIB },
  ] as const;
  const given = new Map<string, string>();
  for (const arg of argv) {
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg : arg.slice(0, eq);
    if (eq === -1 || !known.some((range) => range.key === key)) return { problem: `unrecognized argument: ${arg}` };
    if (given.has(key)) return { problem: `${key}= given twice` };
    given.set(key, arg.slice(eq + 1));
  }
  const values: number[] = [];
  for (const { key, lo, hi } of known) {
    const text = given.get(key);
    const value = text !== undefined && /^\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!(value >= lo && value <= hi))
      return { problem: `${key} must be a whole number from ${String(lo)} to ${String(hi)}` };
    values.push(value);
  }
  return { sizes: { cpus: values[0] as number, memoryGiB: values[1] as number } };
}

/** A VM's CPUs and memory as the resize's messages print them. */
function sized(vm: Resize): string {
  return `cpus ${String(vm.cpus)}, memory ${String(vm.memoryGiB)} GiB`;
}

/**
 * --resize-vm (R19): `daemonRuns` says whether a daemon runs for this home, which refuses the resize. What colima's
 * runner and the listing's parse throw is said as one ✗ line, exit 1, as --create-vm says it.
 */
export async function resizeVmCommand(
  ctx: Ctx,
  argv: readonly string[],
  daemonRuns: () => Promise<boolean>,
): Promise<number> {
  try {
    return await resizeVm(ctx, argv, daemonRuns);
  } catch (error) {
    if (!(
      error instanceof CommandNotFound ||
      error instanceof CommandTimedOut ||
      error instanceof ContainerRuntimeError
    ))
      throw error;
    ctx.stderr(`✗ ${error.message}\n`);
    return EXIT.failed;
  }
}

/** asha's VM in colima's listing, or undefined when it names none. */
async function listedAsha(runner: CommandRunner): Promise<ListedVm | undefined | string> {
  const listing = await runner.run('colima', ['list', '--json'], { timeoutMs: LIST_TIMEOUT_MS });
  if (listing.code !== 0) return `${listing.stdout}${listing.stderr}`;
  return parseColimaList(listing.stdout).find((vm) => vm.name === ASHA_VM_PROFILE);
}

/** The ids of the containers running in asha's VM, read through its own docker socket. */
async function runningContainers(runner: CommandRunner): Promise<readonly string[] | string> {
  const status = await runner.run('colima', ['status', '--profile', ASHA_VM_PROFILE, '--json'], {
    timeoutMs: STATUS_TIMEOUT_MS,
  });
  if (status.code !== 0)
    return `colima status --profile ${ASHA_VM_PROFILE} --json failed:\n${status.stdout}${status.stderr}`;
  const ps = await runner.run('docker', ['ps', '-q'], {
    timeoutMs: STATUS_TIMEOUT_MS,
    env: { DOCKER_HOST: parseDockerSocket(status.stdout) },
  });
  if (ps.code !== 0) return `docker ps -q in asha's VM failed:\n${ps.stdout}${ps.stderr}`;
  return ps.stdout.split('\n').filter((id) => id.trim() !== '');
}

/** What the resize starts from: asha's listed VM, checked stopped or running nothing; or the exit code already said. */
async function resizable(ctx: Ctx, runner: CommandRunner, to: Resize): Promise<ListedVm | number> {
  const vm = await listedAsha(runner);
  if (typeof vm === 'string') {
    ctx.stderr(`✗ colima list --json failed, so nothing was changed:\n${vm}\n`);
    return EXIT.failed;
  }
  if (vm === undefined) {
    ctx.stderr("✗ asha's VM does not exist; asha --create-vm makes it\n");
    return EXIT.failed;
  }
  if (vm.cpus === to.cpus && vm.memoryBytes === to.memoryGiB * GIB) {
    ctx.stdout(`asha's VM is already ${sized(to)}; nothing changed\n`);
    return EXIT.ok;
  }
  if (vm.status !== 'Running') return vm;
  const containers = await runningContainers(runner);
  if (typeof containers === 'string') {
    ctx.stderr(`✗ ${containers}\nnothing changed\n`);
    return EXIT.failed;
  }
  if (containers.length > 0) {
    ctx.stderr(
      `✗ ${String(containers.length)} containers run in asha's VM (${containers.join(', ')}); stop what runs them first; nothing changed\n`,
    );
    return EXIT.failed;
  }
  return vm;
}

/** The stop and the start a resize runs, each bounded; a stop's failure is its output, a success null. */
function vmSteps(runner: CommandRunner) {
  return {
    stop: async (): Promise<string | null> => {
      const stopped = await runner.run('colima', ['stop', '--profile', ASHA_VM_PROFILE], {
        timeoutMs: STOP_TIMEOUT_MS,
      });
      return stopped.code === 0 ? null : `${stopped.stdout}${stopped.stderr}`;
    },
    start: (sizes: Resize) =>
      runner.run('colima', resizeStartArgs(ASHA_VM_PROFILE, sizes), { timeoutMs: CREATE_TIMEOUT_MS }),
  };
}

/** After a failed start: stopped again, since a failed start may leave the VM half up, then started at `from`. */
async function restore(ctx: Ctx, logger: Logger, steps: ReturnType<typeof vmSteps>, from: Resize): Promise<void> {
  const stopFailed = await steps.stop();
  const back = await steps.start(from);
  if (back.code === 0) {
    logger.info('vm.resize_restored', { ...from });
    ctx.stderr(`asha's VM was started again at ${sized(from)}\n`);
    return;
  }
  const output = `${stopFailed ?? ''}${back.stdout}${back.stderr}`;
  logger.error('vm.resize_restore_failed', { from: { ...from }, error: output });
  ctx.stderr(`✗ and the start at the old sizes, ${sized(from)}, failed too:\n${output}\n`);
}

/** The listing after the start, as the refusal prints it. */
function shownAfter(after: ListedVm | undefined | string): string {
  if (after === undefined) return 'no VM';
  if (typeof after === 'string') return `no listing (${after.trim()})`;
  return `cpus ${String(after.cpus)}, memory ${String(after.memoryBytes / GIB)} GiB, disk ${String(after.diskBytes / GIB)} GiB`;
}

/** resizeVmCommand's work. */
async function resizeVm(ctx: Ctx, argv: readonly string[], daemonRuns: () => Promise<boolean>): Promise<number> {
  const paths = harnessPaths(ctx.env);
  const logger: Logger = ctx.createLogger(paths);
  const dependencies = ctx.dependencies(paths, logger);
  const asked = resizeSizes(argv, dependencies.machine());
  if ('problem' in asked) {
    ctx.stderr(`${asked.problem}\n${RESIZE_USAGE}\n`);
    return EXIT.usage;
  }
  const to = asked.sizes;
  if (await daemonRuns()) {
    ctx.stderr("✗ an asha daemon is running for this home; stop it first (asha --stop): a resize stops asha's VM\n");
    return EXIT.failed;
  }
  const runner = dependencies.commandRunner;
  const vm = await resizable(ctx, runner, to);
  if (typeof vm === 'number') return vm;
  const from: Resize = { cpus: vm.cpus, memoryGiB: vm.memoryBytes / GIB };
  const diskGiB = vm.diskBytes / GIB;
  const steps = vmSteps(runner);
  logger.info('vm.resize_started', { from: { ...from }, to: { ...to } });
  const stopFailed = vm.status === 'Running' ? await steps.stop() : null;
  if (stopFailed !== null) {
    logger.error('vm.resize_failed', { step: 'stop', error: stopFailed });
    ctx.stderr(`✗ colima stop --profile ${ASHA_VM_PROFILE} failed, so nothing was changed:\n${stopFailed}\n`);
    return EXIT.failed;
  }
  const started = await steps.start(to);
  if (started.code !== 0) {
    const output = `${started.stdout}${started.stderr}`;
    logger.error('vm.resize_failed', { step: 'start', to: { ...to }, error: output });
    ctx.stderr(`✗ colima start --profile ${ASHA_VM_PROFILE} at ${sized(to)} failed:\n${output}\n`);
    await restore(ctx, logger, steps, from);
    return EXIT.failed;
  }
  const after = await listedAsha(runner);
  const verified =
    typeof after === 'object' &&
    after.cpus === to.cpus &&
    after.memoryBytes === to.memoryGiB * GIB &&
    after.diskBytes === vm.diskBytes;
  if (!verified) {
    const shown = shownAfter(after);
    const wanted = `${sized(to)}, disk ${String(diskGiB)} GiB`;
    logger.error('vm.resize_unverified', { listed: shown, wanted, error: `asha's VM lists ${shown}` });
    ctx.stderr(`✗ asha's VM lists ${shown} after the resize, not ${wanted}\n`);
    return EXIT.failed;
  }
  logger.info('vm.resized', { cpus: to.cpus, memoryGiB: to.memoryGiB, diskGiB });
  ctx.stdout(
    `asha's VM is resized: cpus ${String(from.cpus)} to ${String(to.cpus)}, memory ${String(from.memoryGiB)} to ${String(to.memoryGiB)} GiB, its disk of ${String(diskGiB)} GiB kept\n`,
  );
  return EXIT.ok;
}
