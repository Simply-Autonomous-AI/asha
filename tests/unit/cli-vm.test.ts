// `asha --create-vm` (docs/plans/archive/asha-vm.md R8; A12): the create command run with the three numbers given, through
// the dependencies' runner; each value outside its range refused naming the range, with nothing run; and the command
// refused, with no `colima start`, when colima already lists asha's VM.

import { describe, expect, it } from 'vitest';

import { runCli, type CliContext } from '../../src/cli/commands.js';
import { createVmSizes, resizeVmCommand } from '../../src/cli/vm.js';
import { MACHINE_KEEPS_GIB, VM_MEMORY_FLOOR_GIB, vmSizes } from '../../src/daemon/container-runtime/vm.js';
import { CommandTimedOut } from '../../src/daemon/process/index.js';
import { EXIT } from '../../src/shared/lines.js';
import { FakeRunner, RecordingLogger, fail, ok } from '../helpers/fakes.js';

/** A machine of 128 GiB and 32 CPUs: cpus 1 to 32, memory 9 to 124, disk 100 to 2,000. */
const MACHINE = { memoryGiB: 128, cpus: 32 };
const LIST = { command: 'colima', args: ['list', '--json'], options: { timeoutMs: 30_000 } };
const create = (cpus: string, memory: string, disk: string) => ({
  command: 'colima',
  args: [
    'start',
    '--profile',
    'asha',
    '--cpus',
    cpus,
    '--memory',
    memory,
    '--disk',
    disk,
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
  ],
  options: { timeoutMs: 600_000 },
});
const USAGE = 'usage: asha --create-vm cpus=<n> memory=<GiB> disk=<GiB>\n';

/** Runs `asha --create-vm <args>` on `runner`; the context holds only what the command reads. */
async function createVm(args: readonly string[], runner: FakeRunner = new FakeRunner()) {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = {
    env: { ASHA_HOME: '/nonexistent/asha-cli-vm' },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    terminal: { stdout: false, stderr: false },
    createLogger: () => new RecordingLogger(),
    dependencies: () => ({ commandRunner: runner, machine: () => MACHINE }),
  } as unknown as CliContext;
  const code = await runCli(['--create-vm', ...args], ctx);
  return { code, out: out.join(''), err: err.join(''), calls: runner.calls };
}

describe('asha --create-vm (asha-vm R8, A12)', () => {
  it('runs the create command with the three numbers given, after a listing that does not name the VM', async () => {
    const runner = new FakeRunner()
      .on('colima list', ok('{"name":"default","status":"Running","cpus":4,"memory":8589934592,"disk":214748364800}\n'))
      .on('colima start', ok());

    expect(await createVm(['cpus=24', 'memory=64', 'disk=400'], runner)).toEqual({
      code: EXIT.ok,
      out: "asha's VM is created: cpus 24, memory 64 GiB, disk 400 GiB\n",
      err: '',
      calls: [LIST, create('24', '64', '400')],
    });
  });

  it('takes the three words in any order, and each bound of each range', async () => {
    const lowest = new FakeRunner().on('colima list', ok('')).on('colima start', ok());
    expect((await createVm(['disk=100', 'memory=9', 'cpus=1'], lowest)).calls).toEqual([LIST, create('1', '9', '100')]);
    const highest = new FakeRunner().on('colima list', ok('')).on('colima start', ok());
    expect((await createVm(['memory=124', 'cpus=32', 'disk=2000'], highest)).calls).toEqual([
      LIST,
      create('32', '124', '2000'),
    ]);
  });

  it.each([
    ['cpus=0', ['cpus=0', 'memory=64', 'disk=400'], 'cpus must be a whole number from 1 to 32'],
    ["a cpus above the machine's", ['cpus=33', 'memory=64', 'disk=400'], 'cpus must be a whole number from 1 to 32'],
    ['memory=8', ['cpus=24', 'memory=8', 'disk=400'], 'memory must be a whole number from 9 to 124'],
    [
      "a memory above the machine's less 4",
      ['cpus=24', 'memory=125', 'disk=400'],
      'memory must be a whole number from 9 to 124',
    ],
    ['disk=99', ['cpus=24', 'memory=64', 'disk=99'], 'disk must be a whole number from 100 to 2000'],
    ['disk=2001', ['cpus=24', 'memory=64', 'disk=2001'], 'disk must be a whole number from 100 to 2000'],
    ['a fraction', ['cpus=2.5', 'memory=64', 'disk=400'], 'cpus must be a whole number from 1 to 32'],
    ['a word', ['cpus=24', 'memory=lots', 'disk=400'], 'memory must be a whole number from 9 to 124'],
    ['a negative', ['cpus=24', 'memory=64', 'disk=-400'], 'disk must be a whole number from 100 to 2000'],
    ['an empty value', ['cpus=', 'memory=64', 'disk=400'], 'cpus must be a whole number from 1 to 32'],
    ['a word left out', ['cpus=24', 'memory=64'], 'disk must be a whole number from 100 to 2000'],
    ['no word at all', [], 'cpus must be a whole number from 1 to 32'],
    ['a word given twice', ['cpus=24', 'cpus=2', 'memory=64', 'disk=400'], 'cpus= given twice'],
    ['a word it does not take', ['cpus=24', 'memory=64', 'disk=400', 'swap=1'], 'unrecognized argument: swap=1'],
    ['a bare word', ['cpus=24', 'memory=64', 'disk=400', 'now'], 'unrecognized argument: now'],
  ])('refuses %s naming the range, and runs nothing', async (_, args, message) => {
    expect(await createVm(args)).toEqual({ code: EXIT.usage, out: '', err: `${message}\n${USAGE}`, calls: [] });
  });

  it("is refused when colima already lists asha's VM, printing that VM's sizes, and runs no colima start", async () => {
    const runner = new FakeRunner()
      .on(
        'colima list',
        ok(
          '{"name":"default","status":"Running","cpus":24,"memory":68719476736,"disk":429496729600}\n' +
            '{"name":"asha","status":"Stopped","arch":"aarch64","cpus":4,"memory":9663676416,"disk":107374182400,"runtime":"docker"}\n',
        ),
      )
      .on('colima start', ok());

    expect(await createVm(['cpus=24', 'memory=64', 'disk=400'], runner)).toEqual({
      code: EXIT.failed,
      out: '',
      err: '✗ asha\'s VM already exists: cpus 4, memory 9 GiB, disk 100 GiB; delete it with "colima delete --profile asha" to make it again\n',
      calls: [LIST],
    });
  });

  it('creates nothing when the listing fails, and says the create’s own output when it fails', async () => {
    const unlisted = new FakeRunner().on('colima list', fail(1, 'error retrieving instances')).on('colima start', ok());
    expect(await createVm(['cpus=24', 'memory=64', 'disk=400'], unlisted)).toEqual({
      code: EXIT.failed,
      out: '',
      err: '✗ colima list --json failed, so nothing was created:\nerror retrieving instances\n',
      calls: [LIST],
    });

    const failing = new FakeRunner().on('colima list', ok('')).on('colima start', fail(1, 'FATA insufficient memory'));
    expect(await createVm(['cpus=24', 'memory=64', 'disk=400'], failing)).toEqual({
      code: EXIT.failed,
      out: '',
      err: '✗ colima start --profile asha failed:\nFATA insufficient memory\n',
      calls: [LIST, create('24', '64', '400')],
    });
  });

  const SIZES = ['cpus=24', 'memory=64', 'disk=400'];
  const CREATE_TIMED_OUT = new CommandTimedOut('colima', create('24', '64', '400').args, 600_000);
  it.each([
    [
      'colima is not on PATH',
      new FakeRunner().on('colima list', 'not-found'),
      '✗ command not found on PATH: colima\n',
      [LIST],
    ],
    [
      'the listing passes its bound',
      new FakeRunner().on('colima list', new CommandTimedOut('colima', ['list', '--json'], 30_000)),
      '✗ colima list --json did not finish within 30000 ms\n',
      [LIST],
    ],
    [
      'the listing does not parse',
      new FakeRunner().on('colima list', ok('WARN[0000] something\n')).on('colima start', ok()),
      '✗ colima list --json printed a line that is not JSON: WARN[0000] something\n',
      [LIST],
    ],
    [
      'the create passes its bound',
      new FakeRunner().on('colima list', ok('')).on('colima start', CREATE_TIMED_OUT),
      `✗ ${CREATE_TIMED_OUT.message}\n`,
      [LIST, create('24', '64', '400')],
    ],
  ])('says one ✗ line and exits 1 when %s (R1-DESIGN-002, R1-SEM-002)', async (_, runner, err, calls) => {
    expect(await createVm(SIZES, runner)).toEqual({ code: EXIT.failed, out: '', err, calls });
  });

  it('lets any other failure of the runner through, unsaid', async () => {
    const unexpected = new Error('the runner broke');
    const runner = new FakeRunner().on('colima list', unexpected);
    await expect(createVm(SIZES, runner)).rejects.toBe(unexpected);
  });

  it("takes its memory range from vm.ts, the daemon's rule's own floor and the machine's share (R1-DESIGN-001)", () => {
    expect([VM_MEMORY_FLOOR_GIB, MACHINE_KEEPS_GIB]).toEqual([9, 4]);
    // A 13 GiB machine: the rule's least VM is the floor, and the command's range is that floor to the same 13 less 4.
    const machine = { memoryGiB: VM_MEMORY_FLOOR_GIB + MACHINE_KEEPS_GIB, cpus: 4 };
    const sets = { full: { cpus: 4, memoryGiB: 64, diskGiB: 100 }, base: { cpus: 4, memoryGiB: 64, diskGiB: 100 } };
    expect(vmSizes(machine, sets).memoryGiB).toBe(VM_MEMORY_FLOOR_GIB);
    expect([
      createVmSizes(['cpus=4', `memory=${String(VM_MEMORY_FLOOR_GIB)}`, 'disk=100'], machine),
      createVmSizes(['cpus=4', `memory=${String(VM_MEMORY_FLOOR_GIB + 1)}`, 'disk=100'], machine),
    ]).toEqual([
      { sizes: { cpus: 4, memoryGiB: VM_MEMORY_FLOOR_GIB, diskGiB: 100 } },
      {
        problem: `memory must be a whole number from ${String(VM_MEMORY_FLOOR_GIB)} to ${String(VM_MEMORY_FLOOR_GIB)}`,
      },
    ]);
  });

  it("createVmSizes reads the machine it is given: a 16 GiB, 4 CPU machine's ranges", () => {
    const small = { memoryGiB: 16, cpus: 4 };
    expect([
      createVmSizes(['cpus=4', 'memory=12', 'disk=100'], small),
      createVmSizes(['cpus=5', 'memory=12', 'disk=100'], small),
      createVmSizes(['cpus=4', 'memory=13', 'disk=100'], small),
    ]).toEqual([
      { sizes: { cpus: 4, memoryGiB: 12, diskGiB: 100 } },
      { problem: 'cpus must be a whole number from 1 to 4' },
      { problem: 'memory must be a whole number from 9 to 12' },
    ]);
  });
});

// `asha --resize-vm cpus=<n> memoryGiB=<n>` (asha-vm R19, the owner's answer to coding-team-asha-vm-resize, 2026-11-28):
// asha's own VM alone stopped and started again at new CPUs and memory, its disk kept; refused while a daemon or a
// container runs; the old sizes started again when the new start fails; the new sizes read back from the listing.
const GIB_BYTES = 2 ** 30;
const listed = (status: string, cpus: number, memoryGiB: number, diskGiB = 100) =>
  ok(
    '{"name":"default","status":"Running","cpus":24,"memory":68719476736,"disk":429496729600}\n' +
      `{"name":"asha","status":"${status}","cpus":${String(cpus)},"memory":${String(memoryGiB * GIB_BYTES)},"disk":${String(diskGiB * GIB_BYTES)},"runtime":"docker"}\n`,
  );
const STATUS = { command: 'colima', args: ['status', '--profile', 'asha', '--json'], options: { timeoutMs: 30_000 } };
const PS = {
  command: 'docker',
  args: ['ps', '-q'],
  options: { timeoutMs: 30_000, env: { DOCKER_HOST: 'unix:///home/u/.colima/asha/docker.sock' } },
};
const STOP = { command: 'colima', args: ['stop', '--profile', 'asha'], options: { timeoutMs: 300_000 } };
const startAt = (cpus: string, memory: string) => ({
  command: 'colima',
  args: [
    'start',
    '--profile',
    'asha',
    '--cpus',
    cpus,
    '--memory',
    memory,
    '--mount',
    'none',
    '--activate=false',
    '--ssh-config=false',
  ],
  options: { timeoutMs: 600_000 },
});
const RESIZE_USAGE = 'usage: asha --resize-vm cpus=<n> memoryGiB=<n>\n';

/** Runs `asha --resize-vm <args>` on `runner`, with `daemon` saying whether a daemon runs for the home. */
async function resizeVm(args: readonly string[], runner: FakeRunner, daemon = false) {
  const out: string[] = [];
  const err: string[] = [];
  const logger = new RecordingLogger();
  const ctx = {
    env: { ASHA_HOME: '/nonexistent/asha-cli-vm' },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    terminal: { stdout: false, stderr: false },
    createLogger: () => logger,
    dependencies: () => ({ commandRunner: runner, machine: () => MACHINE }),
  } as unknown as Parameters<typeof resizeVmCommand>[0];
  const code = await resizeVmCommand(ctx, args, () => Promise.resolve(daemon));
  return { code, out: out.join(''), err: err.join(''), calls: runner.calls, log: logger.entries };
}

describe('asha --resize-vm (asha-vm R19)', () => {
  const running = () =>
    new FakeRunner()
      .on('colima status', ok('{"docker_socket":"unix:///home/u/.colima/asha/docker.sock"}'))
      .on('docker ps', ok(''))
      .on('colima stop', ok());

  it('stops asha’s VM alone, starts it at the new CPUs and memory with no disk named, and reads them back', async () => {
    const runner = running()
      .on('colima list', listed('Running', 4, 9), listed('Running', 16, 40))
      .on('colima start', ok());
    const ran = await resizeVm(['cpus=16', 'memoryGiB=40'], runner);
    expect(ran).toMatchObject({
      code: EXIT.ok,
      out: "asha's VM is resized: cpus 4 to 16, memory 9 to 40 GiB, its disk of 100 GiB kept\n",
      err: '',
      calls: [LIST, STATUS, PS, STOP, startAt('16', '40'), LIST],
    });
    expect(ran.log).toEqual([
      {
        level: 'info',
        event: 'vm.resize_started',
        fields: { from: { cpus: 4, memoryGiB: 9 }, to: { cpus: 16, memoryGiB: 40 } },
      },
      { level: 'info', event: 'vm.resized', fields: { cpus: 16, memoryGiB: 40, diskGiB: 100 } },
    ]);
  });

  it('runs no stop when the VM is stopped, and the CLI names the command', async () => {
    const runner = new FakeRunner()
      .on('colima list', listed('Stopped', 4, 9), listed('Running', 8, 20))
      .on('colima start', ok());
    expect((await resizeVm(['memoryGiB=20', 'cpus=8'], runner)).calls).toEqual([LIST, startAt('8', '20'), LIST]);
    expect(
      await runCli(['--resize-vm'], {
        env: { ASHA_HOME: '/nonexistent/asha-cli-vm' },
        stdout: () => undefined,
        stderr: () => undefined,
        terminal: { stdout: false, stderr: false },
        createLogger: () => new RecordingLogger(),
        dependencies: () => ({ commandRunner: new FakeRunner(), machine: () => MACHINE }),
      } as unknown as CliContext),
    ).toBe(EXIT.usage);
  });

  it('changes nothing when the sizes are already the VM’s', async () => {
    const runner = new FakeRunner().on('colima list', listed('Running', 16, 40));
    expect(await resizeVm(['cpus=16', 'memoryGiB=40'], runner)).toMatchObject({
      code: EXIT.ok,
      out: "asha's VM is already cpus 16, memory 40 GiB; nothing changed\n",
      calls: [LIST],
    });
  });

  it.each([
    ['cpus=0', ['cpus=0', 'memoryGiB=40'], 'cpus must be a whole number from 1 to 32'],
    ['memoryGiB=8', ['cpus=16', 'memoryGiB=8'], 'memoryGiB must be a whole number from 9 to 124'],
    ['memoryGiB=125', ['cpus=16', 'memoryGiB=125'], 'memoryGiB must be a whole number from 9 to 124'],
    ['a disk', ['cpus=16', 'memoryGiB=40', 'disk=200'], 'unrecognized argument: disk=200'],
    ['a word left out', ['cpus=16'], 'memoryGiB must be a whole number from 9 to 124'],
  ])('refuses %s, naming it, and runs nothing', async (_, args, message) => {
    expect(await resizeVm(args, new FakeRunner())).toMatchObject({
      code: EXIT.usage,
      err: `${message}\n${RESIZE_USAGE}`,
      calls: [],
    });
  });

  it('is refused while a daemon runs for the home, running nothing', async () => {
    expect(await resizeVm(['cpus=16', 'memoryGiB=40'], new FakeRunner(), true)).toMatchObject({
      code: EXIT.failed,
      err: "✗ an asha daemon is running for this home; stop it first (asha --stop): a resize stops asha's VM\n",
      calls: [],
    });
  });

  it('is refused while a container runs in asha’s VM, stopping nothing', async () => {
    const runner = new FakeRunner()
      .on('colima list', listed('Running', 4, 9))
      .on('colima status', ok('{"docker_socket":"unix:///home/u/.colima/asha/docker.sock"}'))
      .on('docker ps', ok('3f2a\n9b1c\n'));
    expect(await resizeVm(['cpus=16', 'memoryGiB=40'], runner)).toMatchObject({
      code: EXIT.failed,
      err: "✗ 2 containers run in asha's VM (3f2a, 9b1c); stop what runs them first; nothing changed\n",
      calls: [LIST, STATUS, PS],
    });
  });

  it('is refused when asha’s VM does not exist, naming --create-vm', async () => {
    const runner = new FakeRunner().on('colima list', ok('{"name":"default","status":"Running","cpus":4}\n'));
    expect(await resizeVm(['cpus=16', 'memoryGiB=40'], runner)).toMatchObject({
      code: EXIT.failed,
      err: "✗ asha's VM does not exist; asha --create-vm makes it\n",
      calls: [LIST],
    });
  });

  it('starts the old sizes again when the new start fails, logs it, and exits 1', async () => {
    const runner = running()
      .on('colima list', listed('Running', 4, 9))
      .on('colima start', fail(1, 'FATA not enough memory'), ok());
    const ran = await resizeVm(['cpus=16', 'memoryGiB=40'], runner);
    expect(ran).toMatchObject({
      code: EXIT.failed,
      err: "✗ colima start --profile asha at cpus 16, memory 40 GiB failed:\nFATA not enough memory\nasha's VM was started again at cpus 4, memory 9 GiB\n",
      calls: [LIST, STATUS, PS, STOP, startAt('16', '40'), STOP, startAt('4', '9')],
    });
    expect(ran.log.map((e) => [e.level, e.event])).toEqual([
      ['info', 'vm.resize_started'],
      ['error', 'vm.resize_failed'],
      ['info', 'vm.resize_restored'],
    ]);
  });

  it('says so when the old sizes do not start either', async () => {
    const runner = running()
      .on('colima list', listed('Running', 4, 9))
      .on('colima start', fail(1, 'FATA one'), fail(1, 'FATA two'));
    const ran = await resizeVm(['cpus=16', 'memoryGiB=40'], runner);
    expect(ran).toMatchObject({
      code: EXIT.failed,
      err: '✗ colima start --profile asha at cpus 16, memory 40 GiB failed:\nFATA one\n✗ and the start at the old sizes, cpus 4, memory 9 GiB, failed too:\nFATA two\n',
    });
    expect(ran.log.map((e) => [e.level, e.event])).toEqual([
      ['info', 'vm.resize_started'],
      ['error', 'vm.resize_failed'],
      ['error', 'vm.resize_restore_failed'],
    ]);
  });

  it('fails when the listing after the start does not show the new sizes or the old disk', async () => {
    const runner = running()
      .on('colima list', listed('Running', 4, 9), listed('Running', 16, 9, 100))
      .on('colima start', ok());
    const ran = await resizeVm(['cpus=16', 'memoryGiB=40'], runner);
    expect(ran).toMatchObject({
      code: EXIT.failed,
      err: "✗ asha's VM lists cpus 16, memory 9 GiB, disk 100 GiB after the resize, not cpus 16, memory 40 GiB, disk 100 GiB\n",
    });
    expect(ran.log.map((e) => [e.level, e.event])).toEqual([
      ['info', 'vm.resize_started'],
      ['error', 'vm.resize_unverified'],
    ]);
  });
});
