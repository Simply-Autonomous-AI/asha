// The resource scheduler's reader (docs/plans/archive/resource-scheduler.md R1, R3; A1): `vm_stat` and `ps` parsed from the
// studio's 00:24Z sample, the arguments `ps` is given, the bound, and the VM processes found by their disk files.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandResult, CommandRunner, RunOptions } from '../../src/daemon/process/index.js';
import {
  LsofVmProcesses,
  PS_ARGS,
  ReadFailed,
  SystemMemoryReader,
  parsePs,
  parseVmStat,
  type MemoryReading,
  measuredFreeGiB,
} from '../../src/daemon/resources/reader.js';
import { Scheduler } from '../../src/daemon/resources/scheduler.js';
import { limaInstance } from '../../src/daemon/container-runtime/vm.js';
import { runningProfiles } from '../../src/daemon/resources/index.js';
import { TenantMatcher } from '../../src/daemon/resources/tenants.js';
import { FakeRunner, RecordingLogger, ok } from '../helpers/fakes.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');
const VM_STAT = readFileSync(
  join(FIXTURES, 'probes', 'resource-scheduler-2026-11-25', 'records', 'studio-vm_stat-0024Z.txt'),
  'utf8',
);
const PS = readFileSync(join(FIXTURES, 'resources', 'studio-ps-0024Z.txt'), 'utf8');
const GIB = 1_073_741_824;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A runner whose `vm_stat` never answers, and whose `ps` answers the fixture. */
class SilentVmStat implements CommandRunner {
  readonly calls: { command: string; args: readonly string[]; options: RunOptions }[] = [];
  run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
    this.calls.push({ command, args, options });
    if (command === 'vm_stat') return new Promise(() => undefined);
    return Promise.resolve(ok(PS));
  }
  stream(): never {
    throw new Error('not streamed');
  }
}

function reader(runner: CommandRunner, logger = new RecordingLogger()): SystemMemoryReader {
  return new SystemMemoryReader({ runner, hwMemsizeBytes: () => 512 * GIB, now: () => 7, logger });
}

describe('the reader (R1, A1)', () => {
  it('parses the 00:24Z vm_stat: a 16,384-byte page and its six counts', () => {
    expect(parseVmStat(VM_STAT)).toEqual({
      pageBytes: 16_384,
      free: 757_086,
      inactive: 14_881_788,
      speculative: 2_107,
      wired: 2_895_288,
      anonymous: 2_215_582,
      compressor: 31_115,
    });
  });

  it('parses ps: the two servers at 43,347,728 and 15,070,016 KiB with their start times, and a base name with spaces whole', () => {
    const processes = parsePs(PS);
    expect(processes).toHaveLength(8);
    expect(processes[0]).toEqual({
      pid: 46_860,
      ppid: 46_856,
      rssGiB: 43_347_728 / 1_048_576,
      startedAt: 'Wed Nov 25 17:06:02 2026',
      ucomm: 'llama-server',
    });
    expect(processes[1]).toEqual({
      pid: 46_646,
      ppid: 46_641,
      rssGiB: 15_070_016 / 1_048_576,
      startedAt: 'Wed Nov 25 17:05:41 2026',
      ucomm: 'llama-server',
    });
    expect(processes[4]?.ucomm).toBe('Helper App One');
    expect(processes[5]?.startedAt).toBe('Sun Nov  1 09:01:02 2026');
  });

  it('makes one reading of both, through the runner with no shell, each bounded at 5,000 ms', async () => {
    const runner = new FakeRunner().on('vm_stat', ok(VM_STAT)).on('ps', ok(PS));
    const reading = await reader(runner).read();
    expect(runner.calls).toEqual([
      { command: 'vm_stat', args: [], options: { timeoutMs: 5_000 } },
      { command: 'ps', args: ['-axww', '-o', 'pid=,ppid=,rss=,lstart=,ucomm='], options: { timeoutMs: 5_000 } },
    ]);
    expect(reading).toMatchObject({ at: 7, totalGiB: 512, pageBytes: 16_384 });
    expect(reading.wiredGiB).toBe((2_895_288 * 16_384) / GIB);
    expect(reading.anonymousGiB).toBe((2_215_582 * 16_384) / GIB);
    expect(reading.compressorGiB).toBe((31_115 * 16_384) / GIB);
    expect(reading.processes).toHaveLength(8);
  });

  it('never asks ps for comm, command or args', () => {
    const columns = PS_ARGS.join(' ').split(/[\s,=]+/);
    expect(columns).toContain('ucomm');
    expect(columns).not.toContain('comm');
    expect(columns).not.toContain('command');
    expect(columns).not.toContain('args');
  });

  it.each([
    [
      'vm_stat exits non-zero',
      new FakeRunner().on('vm_stat', { code: 1, stdout: '', stderr: 'nope' }).on('ps', ok(PS)),
      'vm_stat: exited 1: nope',
    ],
    [
      'vm_stat prints what does not parse',
      new FakeRunner().on('vm_stat', ok('hello\n')).on('ps', ok(PS)),
      'vm_stat: its first line does not give the page size: "hello"',
    ],
    [
      'vm_stat lacks a count',
      new FakeRunner().on('vm_stat', ok(VM_STAT.replace(/^Anonymous pages:.*\n/m, ''))).on('ps', ok(PS)),
      'vm_stat: it has no line "Anonymous pages"',
    ],
    [
      'ps prints a line that does not parse',
      new FakeRunner().on('vm_stat', ok(VM_STAT)).on('ps', ok('12 1 300 yesterday sleep\n')),
      `ps ${PS_ARGS.join(' ')}: a line does not read as pid, ppid, rss, lstart, ucomm: "12 1 300 yesterday sleep"`,
    ],
    [
      'ps throws',
      new FakeRunner().on('vm_stat', ok(VM_STAT)).on('ps', new Error('spawn EACCES')),
      `ps ${PS_ARGS.join(' ')}: spawn EACCES`,
    ],
  ])(
    'fails the reading, logged resources.read_failed with the command and the error, when %s',
    async (_case, runner, message) => {
      const logger = new RecordingLogger();
      const failure = await reader(runner, logger)
        .read()
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ReadFailed);
      expect((failure as ReadFailed).message).toBe(message);
      expect(logger.entries).toEqual([
        {
          level: 'error',
          event: 'resources.read_failed',
          fields: { command: (failure as ReadFailed).command, error: failure },
        },
      ]);
    },
  );

  it('refuses a decision with "the machine\'s memory could not be read" when vm_stat never answers, after 5,000 ms', async () => {
    const logger = new RecordingLogger();
    const scheduler = new Scheduler({
      reader: reader(new SilentVmStat(), logger),
      vmProcesses: { pids: () => Promise.resolve(new Set()) },
      vmAllocations: () => Promise.resolve({ allocatedGiB: 64, otherVmsGiB: 0 }),
      tenants: () => Promise.resolve([]),
      tenantMatcher: new TenantMatcher(new FakeRunner(), logger),
      evictors: { model: { evict: () => Promise.resolve(true) }, environment: { evict: () => Promise.resolve(true) } },
      daemonPid: 3,
      now: () => 0,
      logger,
    });
    let answer: unknown;
    void scheduler.admit({ kind: 'model', name: 'm', needGiB: 1 }).then((a) => (answer = a));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail: "insufficient resources: the machine's memory could not be read (vm_stat: did not answer within 5000 ms)",
    });
    expect(logger.events()).toEqual(['resources.read_failed', 'resources.refused']);
  });
});

/** A reading of `processes` alone. */
function readingOf(pids: readonly number[]): MemoryReading {
  return {
    at: 0,
    totalGiB: 512,
    pageBytes: 16_384,
    wiredGiB: 0,
    anonymousGiB: 0,
    compressorGiB: 0,
    processes: pids.map((pid) => ({ pid, ppid: 1, rssGiB: 1, startedAt: 'Wed Nov 25 17:06:02 2026', ucomm: 'x' })),
  };
}

describe("the VM processes, found by their disk files (R3, A3's finder)", () => {
  it('names `colima` for the profile default and `colima-<profile>` for any other', () => {
    expect(limaInstance('default')).toBe('colima');
    expect(limaInstance('asha')).toBe('colima-asha');
  });

  it("runs lsof on each running profile's disk and on no pid, once, and again only when a pid it gave is gone", async () => {
    const runner = new FakeRunner()
      .on('lsof -Fp -- /c/_lima/colima-asha/disk', ok('p77505\nf5\n'), ok('p88000\nf5\n'))
      .on('lsof -Fp -- /c/_lima/colima/disk', ok('p9001\nf7\n'));
    const finder = new LsofVmProcesses({
      runner,
      colimaHome: '/c',
      runningProfiles: () => Promise.resolve(['asha', 'default']),
      logger: new RecordingLogger(),
    });
    expect([...(await finder.pids(readingOf([77_505, 9_001])))]).toEqual([77_505, 9_001]);
    expect([...(await finder.pids(readingOf([77_505, 9_001, 5])))]).toEqual([77_505, 9_001]);
    expect(runner.calls.map((c) => [c.command, ...c.args].join(' '))).toEqual([
      'lsof -Fp -- /c/_lima/colima-asha/disk',
      'lsof -Fp -- /c/_lima/colima/disk',
    ]);
    expect([...(await finder.pids(readingOf([9_001, 88_000])))]).toEqual([88_000, 9_001]);
    expect(runner.calls).toHaveLength(4);
    expect(runner.calls.every((c) => !c.args.includes('-p'))).toBe(true);
    expect(runner.calls.every((c) => c.options.timeoutMs === 5_000)).toBe(true);
  });

  it("finds none for a disk no process holds (exit 1, nothing printed), and fails loudly on lsof's error", async () => {
    const logger = new RecordingLogger();
    const finder = new LsofVmProcesses({
      runner: new FakeRunner()
        .on('lsof -Fp -- /c/_lima/colima/disk', { code: 1, stdout: '', stderr: '' })
        .on('lsof -Fp -- /c/_lima/colima-x/disk', {
          code: 1,
          stdout: '',
          stderr: 'lsof: status error on /c/_lima/colima-x/disk: No such file or directory',
        }),
      colimaHome: '/c',
      runningProfiles: () => Promise.resolve(['default']),
      logger,
    });
    expect([...(await finder.pids(readingOf([])))]).toEqual([]);
    const broken = new LsofVmProcesses({
      runner: new FakeRunner().on('lsof', { code: 1, stdout: '', stderr: 'lsof: status error' }),
      colimaHome: '/c',
      runningProfiles: () => Promise.resolve(['x']),
      logger,
    });
    await expect(broken.pids(readingOf([]))).rejects.toThrow(
      'lsof -Fp -- /c/_lima/colima-x/disk: exited 1: lsof: status error',
    );
    expect(logger.events()).toEqual(['resources.read_failed']);
  });
});

describe("the profiles the VM finder looks for (R3): asha's own and every other Running", () => {
  const line = (name: string, status: string): string =>
    JSON.stringify({ name, status, cpus: 4, memory: 8 * 1024 ** 3, disk: 100 * 1024 ** 3 });

  it("names asha's profile first, then each other profile colima lists Running, bounded at 5,000 ms", async () => {
    const runner = new FakeRunner().on('colima list --json', {
      code: 0,
      stdout: [
        line('default', 'Stopped'),
        line('asha', 'Running'),
        line('work', 'Running'),
        line('old', 'Stopped'),
      ].join('\n'),
      stderr: '',
    });
    expect(await runningProfiles(runner, 'default')).toEqual(['default', 'asha', 'work']);
    expect(runner.calls).toEqual([{ command: 'colima', args: ['list', '--json'], options: { timeoutMs: 5_000 } }]);
  });

  it('throws ReadFailed naming the listing for an exit that is not 0 and for a line that does not parse', async () => {
    const failed = new FakeRunner().on('colima list --json', { code: 1, stdout: '', stderr: 'colima: not found\n' });
    await expect(runningProfiles(failed, 'default')).rejects.toThrow(
      new ReadFailed('colima list --json', 'exited 1: colima: not found'),
    );
    const garbled = new FakeRunner().on('colima list --json', { code: 0, stdout: 'not json\n', stderr: '' });
    await expect(runningProfiles(garbled, 'default')).rejects.toThrow(
      'colima list --json: colima list --json printed a line that is not JSON: not json',
    );
  });
});

// R1's measured free memory, one definition for the scheduler and the probes' check (model-ladder Answered 40).
describe("R1's measured free memory (measuredFreeGiB)", () => {
  it('is the total less wired, anonymous and the compressor, the file cache counted free', () => {
    expect(measuredFreeGiB({ totalGiB: 512, wiredGiB: 5.25, anonymousGiB: 18, compressorGiB: 54.75 })).toBe(434);
  });
});
