// asha's own colima VM (docs/plans/archive/asha-vm.md): the profile's name, the exact commands that create and start it, what
// counts as a folder of the host in its mount table, colima's listing of its profiles, and the sizes a machine's VM is
// created with. Nothing here runs a command.

import { cpus, totalmem } from 'node:os';

import { ContainerRuntimeError } from './index.js';

/** The colima profile every container of asha's runs in (R1): a VM that mounts no folder of the host. */
export const ASHA_VM_PROFILE = 'asha';
/** colima's shared profile, where asha's containers ran before: named by the one sweep of a home's leftovers (R11) and by nothing else. */
export const SHARED_VM_PROFILE = 'default';

/**
 * The lima instance of a colima profile, whose `_lima/<instance>/disk` file the resource scheduler finds a running
 * VM's process by (resource-scheduler R3): colima names its shared profile's instance `colima` and any other
 * `colima-<profile>`. Here, beside SHARED_VM_PROFILE, so no other file holds the profile `default` (R1). Runs no command.
 */
export function limaInstance(profile: string): string {
  return profile === SHARED_VM_PROFILE ? 'colima' : `colima-${profile}`;
}

/** A VM's three sizes: its CPUs, its memory in GiB and its disk in GiB. */
export interface VmSizes {
  readonly cpus: number;
  readonly memoryGiB: number;
  readonly diskGiB: number;
}

/**
 * This machine, as a VM's sizes are worked out from it (R8): its memory in GiB (`hw.memsize`, which `os.totalmem()`
 * reads, rounded down) and its CPU count. The one source of both, for the daemon and for `asha --create-vm`.
 */
export function hostMachine(): { readonly memoryGiB: number; readonly cpus: number } {
  return { memoryGiB: Math.floor(totalmem() / 2 ** 30), cpus: cpus().length };
}

/** Whether two VMs' sizes differ in their CPUs, memory or disk (R16). */
export function sizesDiffer(a: VmSizes, b: VmSizes): boolean {
  return a.cpus !== b.cpus || a.memoryGiB !== b.memoryGiB || a.diskGiB !== b.diskGiB;
}

/** The sizing record's two sets (R8, R17): `full` for a machine with more than 256 GiB of memory, `base` for every other. */
export interface VmSizeSets {
  readonly full: VmSizes;
  readonly base: VmSizes;
}

/**
 * The two sets, copied from the sizing record `evals/probes/asha-vm-sizes-2026-11-26/sizes.json` (R17), measured on the
 * studio at `12a3888b`: what asha's own containers, images and volumes used while the agent suites ran, a quarter
 * more, at least the floors. A unit test fails, naming this constant, when the two differ.
 */
export const VM_SIZE_SETS: VmSizeSets = Object.freeze({
  full: Object.freeze({ cpus: 4, memoryGiB: 9, diskGiB: 100 }),
  base: Object.freeze({ cpus: 4, memoryGiB: 9, diskGiB: 100 }),
});

/** The flags every `colima start` of asha's carries (R3): no host mount, the current Docker context and the user's ssh config left alone. */
const START_FLAGS = ['--mount', 'none', '--activate=false', '--ssh-config=false'] as const;

/**
 * The create command's arguments (R2, R3; the probe's, word for word): `colima start` of a profile that does not
 * exist, at `sizes`.
 */
export function createArgs(profile: string, sizes: VmSizes): string[] {
  return [
    'start',
    '--profile',
    profile,
    '--cpus',
    String(sizes.cpus),
    '--memory',
    String(sizes.memoryGiB),
    '--disk',
    String(sizes.diskGiB),
    '--runtime',
    'docker',
    '--vm-type',
    'vz',
    '--mount-type',
    'virtiofs',
    '--mount',
    'none',
    '--vz-rosetta=false',
    '--activate=false',
    '--ssh-config=false',
  ];
}

/** The start command's arguments (R2, R3): `colima start` of a profile that exists and is stopped; it names no size (P7). */
export function startArgs(profile: string): string[] {
  return ['start', '--profile', profile, ...START_FLAGS];
}

/**
 * The resize's start (R19): `colima start` of asha's stopped VM at new CPUs and memory, naming no disk, so colima keeps
 * the disk as it is (colima reads a stopped profile's CPUs and memory from the start's flags).
 */
export function resizeStartArgs(
  profile: string,
  sizes: { readonly cpus: number; readonly memoryGiB: number },
): string[] {
  return [
    'start',
    '--profile',
    profile,
    '--cpus',
    String(sizes.cpus),
    '--memory',
    String(sizes.memoryGiB),
    ...START_FLAGS,
  ];
}

/**
 * The file-system types a colima VM mounts of its own (R5), 23: the 21 the probe's no-mount profile listed, and the
 * two a VM lists once containers run (`overlay`, `nsfs`). `iso9660` is lima's own read-only data disk at
 * `/mnt/lima-cidata`, a disk lima supplies, not a folder of the host. A type this lacks refuses a launch, so a colima
 * upgrade that adds one fails loudly and the list is amended with the type's source.
 */
export const VM_LOCAL_TYPES: ReadonlySet<string> = new Set([
  'ext4',
  'vfat',
  'iso9660',
  'overlay',
  'tmpfs',
  'devtmpfs',
  'devpts',
  'proc',
  'sysfs',
  'cgroup2',
  'nsfs',
  'mqueue',
  'hugetlbfs',
  'debugfs',
  'tracefs',
  'securityfs',
  'pstore',
  'bpf',
  'configfs',
  'fusectl',
  'efivarfs',
  'binfmt_misc',
  'autofs',
]);

/** One line of a VM's mount table that is a host mount: where it is mounted and its file-system type. */
export interface HostMount {
  readonly mountPoint: string;
  readonly type: string;
}

/**
 * Every host mount in the text of a VM's `/proc/mounts` (R5), the one definition of one: a line whose type is
 * `virtiofs` or `9p` or begins `fuse.`, and a line whose type is not in {@link VM_LOCAL_TYPES}. Each line reads
 * `<device> <mount point> <type> <options> …`, split on single spaces (a space in a mount point is written `\040`
 * there); empty lines are skipped, and a line with no type throws, naming it.
 */
export function hostMounts(table: string): HostMount[] {
  const found: HostMount[] = [];
  for (const line of table.split('\n')) {
    if (line === '') continue;
    const [, mountPoint, type] = line.split(' ');
    if (mountPoint === undefined || type === undefined || type === '')
      throw new ContainerRuntimeError(
        `a line of the VM's /proc/mounts does not read as "<device> <mount point> <type> …": ${JSON.stringify(line)}`,
      );
    const family = type === 'virtiofs' || type === '9p' || type.startsWith('fuse.');
    if (family || !VM_LOCAL_TYPES.has(type)) found.push({ mountPoint, type });
  }
  return found;
}

/** One profile as `colima list --json` prints it: its name, its status, and its sizes, memory and disk in bytes. */
export interface ListedVm {
  readonly name: string;
  readonly status: string;
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
}

/** A listing line's size: a whole number when present, 0 when absent; anything else throws, naming the line. */
function listedSize(value: unknown, key: string, line: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new ContainerRuntimeError(
      `colima list --json printed a line whose ${key} is not a whole number: ${line.slice(0, 200)}`,
    );
  return value;
}

/**
 * The profiles of `colima list --json`'s output (R2): one JSON object a line, every profile, memory and disk in bytes.
 * A line that is not an object with a string `name` and a string `status` throws ContainerRuntimeError naming the
 * line; `runtime` is not read, since a VM whose create was interrupted is listed without one.
 */
export function parseColimaList(stdout: string): ListedVm[] {
  const listed: ListedVm[] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new ContainerRuntimeError(`colima list --json printed a line that is not JSON: ${line.slice(0, 200)}`, {
        cause: error,
      });
    }
    const row = parsed as { name?: unknown; status?: unknown; cpus?: unknown; memory?: unknown; disk?: unknown } | null;
    if (typeof row !== 'object' || row === null || typeof row.name !== 'string' || typeof row.status !== 'string')
      throw new ContainerRuntimeError(
        `colima list --json printed a line that is not an object with a name and a status: ${line.slice(0, 200)}`,
      );
    listed.push({
      name: row.name,
      status: row.status,
      cpus: listedSize(row.cpus, 'cpus', line),
      memoryBytes: listedSize(row.memory, 'memory', line),
      diskBytes: listedSize(row.disk, 'disk', line),
    });
  }
  return listed;
}

/** A machine with more memory than this, in GiB, gets the `full` set (R8): 257 and 512 do, 255 and 256 do not. */
const FULL_SET_ABOVE_GIB = 256;
/** What a VM's memory leaves the machine at least, in GiB (R8): the system's share; `asha --create-vm`'s range reads it too. */
export const MACHINE_KEEPS_GIB = 4;
/** The least memory asha's VM is created with, in GiB (R8): a pack environment asking the 8 GiB the manifest allows fits what a 9 GiB VM reports; `asha --create-vm`'s range reads it too. */
export const VM_MEMORY_FLOOR_GIB = 9;

/**
 * The sizes a machine's VM is created with (R8): a pure function of its memory in GiB (`hw.memsize`, rounded down),
 * its CPU count and the sizing record's two sets. The set is `full` above 256 GiB, else `base`; its CPUs at most the
 * machine's; its memory at most the machine's less 4; its disk the set's. A machine whose VM would have under 9 GiB
 * is refused, and nothing is created.
 */
export function vmSizes(machine: { readonly memoryGiB: number; readonly cpus: number }, sets: VmSizeSets): VmSizes {
  const set = machine.memoryGiB > FULL_SET_ABOVE_GIB ? sets.full : sets.base;
  const memoryGiB = Math.min(set.memoryGiB, machine.memoryGiB - MACHINE_KEEPS_GIB);
  if (memoryGiB < VM_MEMORY_FLOOR_GIB)
    throw new ContainerRuntimeError(
      `this machine has ${String(machine.memoryGiB)} GiB of memory; asha's VM needs ${String(VM_MEMORY_FLOOR_GIB)}`,
    );
  return { cpus: Math.min(set.cpus, machine.cpus), memoryGiB, diskGiB: set.diskGiB };
}
