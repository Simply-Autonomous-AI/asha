// `asha --create-vm cpus=<n> memory=<GiB> disk=<GiB>` (docs/plans/asha-vm.md R8): creates asha's own colima VM at
// sizes the owner gives, in place of the sizes the daemon's rule gives this machine. An override only: no person need
// choose a size, since the daemon's first readiness check on a machine creates the VM. It is refused when colima
// already lists the VM — asha never resizes or deletes one (R4, R16).

import { ContainerRuntimeError } from '../daemon/container-runtime/index.js';
import {
  ASHA_VM_PROFILE,
  MACHINE_KEEPS_GIB,
  VM_MEMORY_FLOOR_GIB,
  createArgs,
  parseColimaList,
  type ListedVm,
  type VmSizes,
} from '../daemon/container-runtime/vm.js';
import { CommandNotFound, CommandTimedOut } from '../daemon/process/index.js';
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
