// `asha --create-vm` (docs/plans/asha-vm.md R8; A12): the create command run with the three numbers given, through
// the dependencies' runner; each value outside its range refused naming the range, with nothing run; and the command
// refused, with no `colima start`, when colima already lists asha's VM.

import { describe, expect, it } from 'vitest';

import { runCli, type CliContext } from '../../src/cli/commands.js';
import { createVmSizes } from '../../src/cli/vm.js';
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
