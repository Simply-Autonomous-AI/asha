// asha's own colima VM, its pure half (docs/plans/archive/asha-vm.md R1–R3, R5, R8, R17; A8, A11, A14): the two profile names, the
// create and start commands word for word as the probe ran them, what counts as a host mount in a VM's mount table —
// on the two tables the probe recorded and on each family — colima's listing of its profiles, the sizes a machine's
// VM is created with, on fixture sets, and the two sets `vm.ts` holds against the sizing record (A14).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ContainerIsolationFailed, ContainerRuntimeError } from '../../src/daemon/container-runtime/index.js';
import {
  ASHA_VM_PROFILE,
  SHARED_VM_PROFILE,
  VM_LOCAL_TYPES,
  VM_SIZE_SETS,
  createArgs,
  hostMounts,
  parseColimaList,
  startArgs,
  vmSizes,
  type VmSizeSets,
  type VmSizes,
} from '../../src/daemon/container-runtime/vm.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { ensureAshaVm } from '../helpers/asha-vm.js';
import { FakeRunner, RecordingLogger, fail, ok } from '../helpers/fakes.js';
import { thrownBy } from '../helpers/thrown.js';

const ROOT = join(import.meta.dirname, '..', '..');
/** A raw output of the probe of 2026-11-25, as its record keeps it (the user's name written `<user>`): its copy (R12). */
const recorded = (file: string): string =>
  readFileSync(join(ROOT, 'tests', 'fixtures', 'probes', 'asha-vm-2026-11-25', 'raw', file), 'utf8');

/** An error's class and whole message. */
const classAndMessage = (error: unknown): unknown => [(error as Error).constructor, (error as Error).message];

describe('the two profiles (R1)', () => {
  it("names asha's own VM asha and colima's shared one default", () => {
    expect([ASHA_VM_PROFILE, SHARED_VM_PROFILE]).toEqual(['asha', 'default']);
  });
});

describe('createArgs and startArgs: the commands of R2 and R3, word for word', () => {
  it('creates a profile at the three sizes given, with no host mount, no Rosetta, the Docker context and the ssh config left alone', () => {
    expect(createArgs('asha', { cpus: 16, memoryGiB: 48, diskGiB: 300 })).toEqual([
      'start',
      '--profile',
      'asha',
      '--cpus',
      '16',
      '--memory',
      '48',
      '--disk',
      '300',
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
    ]);
  });

  it('puts each size after its own flag and names the profile it is given', () => {
    expect(createArgs('other', { cpus: 2, memoryGiB: 9, diskGiB: 100 }).slice(0, 9)).toEqual([
      'start',
      '--profile',
      'other',
      '--cpus',
      '2',
      '--memory',
      '9',
      '--disk',
      '100',
    ]);
  });

  it('starts a profile with the three flags and no size', () => {
    expect(startArgs('asha')).toEqual([
      'start',
      '--profile',
      'asha',
      '--mount',
      'none',
      '--activate=false',
      '--ssh-config=false',
    ]);
    expect(startArgs('other')).toEqual([
      'start',
      '--profile',
      'other',
      '--mount',
      'none',
      '--activate=false',
      '--ssh-config=false',
    ]);
  });
});

describe('VM_LOCAL_TYPES (R5)', () => {
  it("is exactly the 23 types a colima VM mounts of its own: the no-mount probe's 21, and overlay and nsfs", () => {
    expect([...VM_LOCAL_TYPES].sort(byCodeUnit)).toEqual([
      'autofs',
      'binfmt_misc',
      'bpf',
      'cgroup2',
      'configfs',
      'debugfs',
      'devpts',
      'devtmpfs',
      'efivarfs',
      'ext4',
      'fusectl',
      'hugetlbfs',
      'iso9660',
      'mqueue',
      'nsfs',
      'overlay',
      'proc',
      'pstore',
      'securityfs',
      'sysfs',
      'tmpfs',
      'tracefs',
      'vfat',
    ]);
  });
});

describe('hostMounts: every line of a mount table that is a folder of the host (R5, A8)', () => {
  it("returns the two virtiofs lines of the dev Mac's recorded default table: the home folder and Rosetta", () => {
    expect(hostMounts(recorded('00-default-mounts.txt'))).toEqual([
      { mountPoint: '/Users/<user>', type: 'virtiofs' },
      { mountPoint: '/mnt/lima-rosetta', type: 'virtiofs' },
    ]);
  });

  it("returns none for the probe's recorded table of the no-mount profile", () => {
    const table = recorded('03-probe-mounts.txt');
    // The record is a whole table: 31 lines, its root among them.
    expect(table.split('\n').filter((line) => line !== '')).toHaveLength(31);
    expect(table).toContain('/dev/root / ext4 ');
    expect(hostMounts(table)).toEqual([]);
  });

  it.each([
    ['virtiofs', 'mount0 /Users/x virtiofs rw,relatime 0 0', { mountPoint: '/Users/x', type: 'virtiofs' }],
    ['9p', 'mount0 /Users/x 9p rw,trans=virtio 0 0', { mountPoint: '/Users/x', type: '9p' }],
    ['fuse.sshfs', ':/Users/x /Users/x fuse.sshfs rw,nosuid 0 0', { mountPoint: '/Users/x', type: 'fuse.sshfs' }],
    ['a type outside the list', 'server:/export /mnt/nfs nfs4 rw 0 0', { mountPoint: '/mnt/nfs', type: 'nfs4' }],
    [
      'a mount point with a space',
      'mount0 /Users/a\\040b virtiofs rw 0 0',
      { mountPoint: '/Users/a\\040b', type: 'virtiofs' },
    ],
  ])('returns a line of %s with its mount point and type', (_, line, expected) => {
    const table = `/dev/root / ext4 rw,relatime 0 0\n${line}\ntmpfs /run tmpfs rw,nosuid 0 0\n`;
    expect(hostMounts(table)).toEqual([expected]);
  });

  it('returns neither fusectl nor iso9660: the kernel control file system and the data disk lima supplies', () => {
    const table = [
      'fusectl /sys/fs/fuse/connections fusectl rw,nosuid,nodev,noexec,relatime 0 0',
      '/dev/vdb /mnt/lima-cidata iso9660 ro,relatime,nojoliet,check=s,map=n,blocksize=2048,iocharset=utf8 0 0',
      '',
    ].join('\n');
    expect(hostMounts(table)).toEqual([]);
  });

  it('returns every host mount of a table, in its order', () => {
    const table = 'a /one 9p rw 0 0\nproc /proc proc rw 0 0\nb /two fuse.x rw 0 0\nc /three zfs rw 0 0\n';
    expect(hostMounts(table)).toEqual([
      { mountPoint: '/one', type: '9p' },
      { mountPoint: '/two', type: 'fuse.x' },
      { mountPoint: '/three', type: 'zfs' },
    ]);
  });

  it('returns none for an empty table and skips empty lines', () => {
    expect(hostMounts('')).toEqual([]);
    expect(hostMounts('\n\nproc /proc proc rw 0 0\n\n')).toEqual([]);
  });

  it.each([['proc /proc'], ['proc'], ['proc /proc ']])('throws on a line with no type, naming it: %j', (line) => {
    expect(classAndMessage(thrownBy(() => hostMounts(`${line}\n`)))).toEqual([
      ContainerRuntimeError,
      `a line of the VM's /proc/mounts does not read as "<device> <mount point> <type> …": ${JSON.stringify(line)}`,
    ]);
  });
});

describe('parseColimaList: the profiles of colima list --json (R2)', () => {
  const ASHA =
    '{"name":"asha","status":"Running","arch":"aarch64","cpus":4,"memory":9663676416,"disk":107374182400,"runtime":"docker"}';

  it('reads one line as its name, status and sizes, memory and disk in bytes', () => {
    expect(parseColimaList(`${ASHA}\n`)).toEqual([
      { name: 'asha', status: 'Running', cpus: 4, memoryBytes: 9_663_676_416, diskBytes: 107_374_182_400 },
    ]);
  });

  it('reads three lines in their order, a stopped profile among them', () => {
    const stdout = [
      '{"name":"default","status":"Running","arch":"aarch64","cpus":24,"memory":68719476736,"disk":429496729600,"runtime":"docker"}',
      ASHA,
      '{"name":"old","status":"Stopped","arch":"aarch64","cpus":2,"memory":2147483648,"disk":21474836480,"runtime":"docker"}',
      '',
    ].join('\n');
    expect(parseColimaList(stdout)).toEqual([
      { name: 'default', status: 'Running', cpus: 24, memoryBytes: 68_719_476_736, diskBytes: 429_496_729_600 },
      { name: 'asha', status: 'Running', cpus: 4, memoryBytes: 9_663_676_416, diskBytes: 107_374_182_400 },
      { name: 'old', status: 'Stopped', cpus: 2, memoryBytes: 2_147_483_648, diskBytes: 21_474_836_480 },
    ]);
  });

  it("reads the probe's recorded listing of a half-made VM, which has no runtime key", () => {
    expect(parseColimaList(recorded('22-listing-after-killed-create.txt'))).toEqual([
      { name: 'default', status: 'Running', cpus: 4, memoryBytes: 8_589_934_592, diskBytes: 214_748_364_800 },
      { name: 'asha-probe', status: 'Running', cpus: 2, memoryBytes: 2_147_483_648, diskBytes: 21_474_836_480 },
    ]);
  });

  it('reads sizes that are absent as 0', () => {
    expect(parseColimaList('{"name":"asha","status":"Broken"}\n')).toEqual([
      { name: 'asha', status: 'Broken', cpus: 0, memoryBytes: 0, diskBytes: 0 },
    ]);
  });

  it('reads an empty output, and one of blank lines, as no profile', () => {
    expect(parseColimaList('')).toEqual([]);
    expect(parseColimaList('\n  \n')).toEqual([]);
  });

  it('throws on a line that is not JSON, naming it', () => {
    const error = thrownBy(() => parseColimaList(`${ASHA}\nINFO[0000] something\n`));
    expect(classAndMessage(error)).toEqual([
      ContainerRuntimeError,
      'colima list --json printed a line that is not JSON: INFO[0000] something',
    ]);
    expect((error as Error).cause).toBeInstanceOf(SyntaxError);
  });

  it.each([
    ['an array', '["asha"]'],
    ['null', 'null'],
    ['a string', '"asha"'],
    ['no name', '{"status":"Running"}'],
    ['no status', '{"name":"asha"}'],
    ['a name that is not a string', '{"name":1,"status":"Running"}'],
    ['a status that is not a string', '{"name":"asha","status":true}'],
  ])('throws on a line that is %s', (_, line) => {
    expect(classAndMessage(thrownBy(() => parseColimaList(`${line}\n`)))).toEqual([
      ContainerRuntimeError,
      `colima list --json printed a line that is not an object with a name and a status: ${line}`,
    ]);
  });

  it.each([
    ['cpus', '{"name":"asha","status":"Running","cpus":"4"}'],
    ['cpus', '{"name":"asha","status":"Running","cpus":1.5}'],
    ['memory', '{"name":"asha","status":"Running","memory":-1}'],
    ['disk', '{"name":"asha","status":"Running","disk":null}'],
  ])('throws on a %s that is present and not a whole number', (key, line) => {
    expect(classAndMessage(thrownBy(() => parseColimaList(`${line}\n`)))).toEqual([
      ContainerRuntimeError,
      `colima list --json printed a line whose ${key} is not a whole number: ${line}`,
    ]);
  });

  it('names at most the first 200 characters of a bad line', () => {
    const line = `{"name":"${'x'.repeat(300)}"}`;
    expect(classAndMessage(thrownBy(() => parseColimaList(line)))).toEqual([
      ContainerRuntimeError,
      `colima list --json printed a line that is not an object with a name and a status: ${line.slice(0, 200)}`,
    ]);
  });
});

describe("vmSizes: the sizes a machine's VM is created with (R8, A11)", () => {
  const SETS: VmSizeSets = {
    full: { cpus: 16, memoryGiB: 48, diskGiB: 300 },
    base: { cpus: 4, memoryGiB: 9, diskGiB: 100 },
  };

  it.each([
    [512, 32, { cpus: 16, memoryGiB: 48, diskGiB: 300 }],
    [257, 28, { cpus: 16, memoryGiB: 48, diskGiB: 300 }],
    [256, 28, { cpus: 4, memoryGiB: 9, diskGiB: 100 }],
    [255, 28, { cpus: 4, memoryGiB: 9, diskGiB: 100 }],
    [48, 14, { cpus: 4, memoryGiB: 9, diskGiB: 100 }],
  ])('a machine of %i GiB and %i CPUs gets %j', (memoryGiB, cpus, expected) => {
    expect(vmSizes({ memoryGiB, cpus }, SETS)).toEqual(expected);
  });

  it("gives at most the machine's CPUs: 512 GiB and 8 CPUs gets 8", () => {
    expect(vmSizes({ memoryGiB: 512, cpus: 8 }, SETS)).toEqual({ cpus: 8, memoryGiB: 48, diskGiB: 300 });
    // The base set's too.
    expect(vmSizes({ memoryGiB: 48, cpus: 2 }, SETS)).toEqual({ cpus: 2, memoryGiB: 9, diskGiB: 100 });
  });

  it("gives at most the machine's memory less 4: a base of 60 GiB on a 48 GiB machine gets 44", () => {
    const sets: VmSizeSets = { ...SETS, base: { cpus: 4, memoryGiB: 60, diskGiB: 100 } };
    expect(vmSizes({ memoryGiB: 48, cpus: 14 }, sets)).toEqual({ cpus: 4, memoryGiB: 44, diskGiB: 100 });
    // The full set's too: 48 of 260 fits whole, 300 does not.
    expect(
      vmSizes({ memoryGiB: 260, cpus: 32 }, { ...SETS, full: { cpus: 16, memoryGiB: 300, diskGiB: 300 } }),
    ).toEqual({
      cpus: 16,
      memoryGiB: 256,
      diskGiB: 300,
    });
  });

  it('refuses a machine whose VM would have under 9 GiB, and gives 9 exactly to one of 13', () => {
    expect(classAndMessage(thrownBy(() => vmSizes({ memoryGiB: 12, cpus: 8 }, SETS)))).toEqual([
      ContainerRuntimeError,
      "this machine has 12 GiB of memory; asha's VM needs 9",
    ]);
    expect(vmSizes({ memoryGiB: 13, cpus: 8 }, SETS)).toEqual({ cpus: 4, memoryGiB: 9, diskGiB: 100 });
  });
});

describe("ensureAshaVm: asha's VM made sure of, and its figures, for a process with no runtime of its own (R18, A19)", () => {
  const SOCKET = 'unix:///Users/u/.colima/asha/docker.sock';
  const SETS: VmSizeSets = {
    full: { cpus: 16, memoryGiB: 48, diskGiB: 300 },
    base: { cpus: 4, memoryGiB: 9, diskGiB: 100 },
  };
  const listed = (name: string, status: string, memory: number): string =>
    `${JSON.stringify({ name, status, arch: 'aarch64', cpus: 4, memory, disk: 107_374_182_400, runtime: 'docker' })}\n`;
  const colima = (args: string[], timeoutMs: number) => ({ command: 'colima', args, options: { timeoutMs } });
  const STATUS = colima(['status', '--profile', 'asha', '--json'], 30_000);
  const LIST = colima(['list', '--json'], 30_000);
  const MOUNTS = colima(
    ['ssh', '--profile', 'asha', '--', 'sh', '-c', 'cat /proc/sys/kernel/random/boot_id; cat /proc/mounts'],
    30_000,
  );
  const INFO = {
    command: 'docker',
    args: ['info', '--format', '{{.MemTotal}} {{.NCPU}}'],
    options: { timeoutMs: 30_000, env: { DOCKER_HOST: SOCKET } },
  };
  const PROBES = [
    colima(['version', '--profile', 'asha'], 30_000),
    { command: 'docker', args: ['--version'], options: { timeoutMs: 30_000 } },
  ];

  it('ensureAshaVm: with no asha in the listing it creates the VM by the rule, checks its mounts, and returns the report and the allocations; no call names a Docker context', async () => {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on(
        'colima status',
        fail(1, 'colima [profile=asha] is not running'),
        ok(JSON.stringify({ docker_socket: SOCKET })),
      )
      .on(
        'colima list',
        ok(listed('default', 'Running', 8_589_934_592)),
        ok(listed('default', 'Running', 8_589_934_592) + listed('asha', 'Running', 9_663_676_416)),
      )
      .on('colima start', ok())
      .on('colima ssh', ok('boot-1\n/dev/root / ext4 rw 0 0\n'))
      .on('docker info', ok('9347000000 4\n'));

    const logger = new RecordingLogger();
    const figures = await ensureAshaVm({
      runner,
      machine: () => ({ memoryGiB: 48, cpus: 14 }),
      sizeSets: SETS,
      logger,
    });

    // The VM reports 8.7 GiB, read as 8; it is allocated 9, beside 8 GiB of the shared VM.
    expect(figures).toEqual({ memoryGiB: 8, cpus: 4, allocatedGiB: 9, otherVmsGiB: 8 });
    // The host tools' probes, then: the status, the listing, the create command, the status, the mount read, docker
    // info and the listing's figures.
    expect(runner.calls).toEqual([
      ...PROBES,
      STATUS,
      LIST,
      colima(createArgs('asha', { cpus: 4, memoryGiB: 9, diskGiB: 100 }), 600_000),
      STATUS,
      MOUNTS,
      INFO,
      LIST,
    ]);
    expect(runner.lines().filter((line) => line.includes('--context'))).toEqual([]);
    // The runtime's own lines, through the logger given: the start, then ready on the profile's socket.
    expect(logger.entries).toEqual([
      { level: 'info', event: 'colima.starting', fields: { profile: 'asha' } },
      { level: 'info', event: 'colima.ready', fields: { profile: 'asha', dockerHost: SOCKET, started: true } },
    ]);
  });

  it('ensureAshaVm: a VM already running is neither listed for its start nor started, and one that mounts a host folder gives no figures', async () => {
    const running = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', ok(JSON.stringify({ docker_socket: SOCKET })))
      .on('colima list', ok(listed('asha', 'Running', 51_539_607_552)))
      .on('colima ssh', ok('boot-1\n/dev/root / ext4 rw 0 0\n'))
      .on('docker info', ok(`${String(47 * 2 ** 30)} 16\n`));
    const logger = new RecordingLogger();
    const props = { machine: () => ({ memoryGiB: 512, cpus: 32 }), sizeSets: SETS, logger };
    expect(await ensureAshaVm({ ...props, runner: running })).toEqual({
      memoryGiB: 47,
      cpus: 16,
      allocatedGiB: 48,
      otherVmsGiB: 0,
    });
    expect(running.calls).toEqual([...PROBES, STATUS, MOUNTS, INFO, LIST]);
    expect(logger.entries).toEqual([
      { level: 'info', event: 'colima.ready', fields: { profile: 'asha', dockerHost: SOCKET, started: false } },
    ]);
    logger.entries.length = 0;

    const mounted = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', ok(JSON.stringify({ docker_socket: SOCKET })))
      .on('colima ssh', ok('boot-1\nmount0 /Users/x virtiofs rw 0 0\n'));
    const error = (await ensureAshaVm({ ...props, runner: mounted }).catch(
      (e: unknown) => e,
    )) as ContainerIsolationFailed;
    const words =
      "container isolation failed: host mount: colima's VM can read /Users/x on this machine (virtiofs); asha runs only in a VM that mounts nothing of it";
    // R6's refusal as the suites' setup and the preflight see it: its class, its words and what it is a failure of.
    expect([error.constructor, error.message, error.what]).toEqual([ContainerIsolationFailed, words, 'host mount']);
    expect(mounted.calls).toEqual([...PROBES, STATUS, MOUNTS]);
    // Logged once, at error, as vm.host_mount, carrying that very error; and no colima.ready.
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'vm.host_mount',
        fields: { profile: 'asha', mountPoint: '/Users/x', type: 'virtiofs', error },
      },
    ]);
    expect(logger.entries[0]?.fields['error']).toBe(error);
  });
});

describe('VM_SIZE_SETS: the sizing record, copied (R17, A14)', () => {
  // The record's copy (tests/fixtures/README.md; docs/plans/archive/oss-release.md R12): the record itself, its shape, its
  // samples' hashes and figures and its formula, is checked against its origin by the internal
  // tests/unit/asha-vm-sizes-record.test.ts.
  const record = JSON.parse(
    readFileSync(join(ROOT, 'tests', 'fixtures', 'probes', 'asha-vm-sizes-2026-11-26', 'sizes.json'), 'utf8'),
  ) as { readonly base: VmSizes; readonly full: VmSizes };

  it('is what vm.ts holds, naming the constant when it differs', () => {
    expect(VM_SIZE_SETS.base, 'VM_SIZE_SETS.base in src/daemon/container-runtime/vm.ts').toEqual(record.base);
    expect(VM_SIZE_SETS.full, 'VM_SIZE_SETS.full in src/daemon/container-runtime/vm.ts').toEqual(record.full);
  });
});
