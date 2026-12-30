// The resource scheduler's reader (docs/plans/archive/resource-scheduler.md R1, R3; A1): `vm_stat` and `ps` parsed from the
// studio's 00:24Z sample, the arguments `ps` is given, the bound, and the VM processes found by their disk files.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandResult, CommandRunner, RunOptions } from '../../src/daemon/process/index.js';
import {
  LsofVmProcesses,
  PS_ARGS,
  PS_MANAGED_ARGS,
  ReadFailed,
  SystemMemoryReader,
  parsePs,
  parsePsManaged,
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
      `ps ${PS_ARGS.join(' ')}: line 1 does not read as pid, ppid, rss, lstart, ucomm: its lstart column`,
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
      vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.resolve(new Set()) },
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

describe("the VM processes by profile (fleet-readings R19; A18's finder)", () => {
  const finderOf = (runner: FakeRunner, profiles: readonly string[]): LsofVmProcesses =>
    new LsofVmProcesses({
      runner,
      colimaHome: '/c',
      runningProfiles: () => Promise.resolve(profiles),
      logger: new RecordingLogger(),
    });

  it("gives asha's own profile's pids alone from ownPids, the first profile named, and every profile's from pids", async () => {
    const runner = new FakeRunner()
      .on('lsof -Fp -- /c/_lima/colima-asha/disk', ok('p77505\nf5\np77506\n'))
      .on('lsof -Fp -- /c/_lima/colima/disk', ok('p9001\nf7\n'));
    const finder = finderOf(runner, ['asha', 'default']);
    const reading = readingOf([77_505, 77_506, 9_001]);
    expect([...(await finder.ownPids(reading))]).toEqual([77_505, 77_506]);
    expect([...(await finder.pids(reading))]).toEqual([77_505, 77_506, 9_001]);
    expect(runner.calls).toHaveLength(2);
  });

  it("finds the own profile's pids again when one it gave is gone, and none when no profile runs", async () => {
    const runner = new FakeRunner()
      .on('lsof -Fp -- /c/_lima/colima-asha/disk', ok('p1\n'), ok('p2\n'))
      .on('lsof -Fp -- /c/_lima/colima/disk', ok('p9\n'));
    const finder = finderOf(runner, ['asha', 'default']);
    expect([...(await finder.ownPids(readingOf([1, 9])))]).toEqual([1]);
    expect([...(await finder.ownPids(readingOf([2, 9])))]).toEqual([2]);
    expect(runner.calls).toHaveLength(4);
    expect([...(await finderOf(new FakeRunner(), []).ownPids(readingOf([])))]).toEqual([]);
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

describe('no process text in an error or a log (fleet-readings R24, A22)', () => {
  const MARKER = 'zzmarkerprog';
  const LSTART = 'Wed Nov 25 17:06:02 2026';
  const PS_COMMAND = `ps ${PS_ARGS.join(' ')}`;
  const line = (...fields: string[]): string => fields.join(' ');

  it('names line 3 and its lstart column, and not the marker, when the third line is malformed', async () => {
    const text = [
      line('1', '0', '100', LSTART, 'launchd'),
      line('2', '1', '200', LSTART, 'node'),
      line('3', '1', '300', 'Yesterday', MARKER),
    ].join('\n');
    expect(() => parsePs(text)).toThrow(
      new Error('line 3 does not read as pid, ppid, rss, lstart, ucomm: its lstart column'),
    );
    const logger = new RecordingLogger();
    const failure = await reader(new FakeRunner().on('vm_stat', ok(VM_STAT)).on('ps', ok(text)), logger)
      .read()
      .catch((error: unknown) => error as ReadFailed);
    expect(failure).toBeInstanceOf(ReadFailed);
    expect((failure as ReadFailed).message).toBe(
      `${PS_COMMAND}: line 3 does not read as pid, ppid, rss, lstart, ucomm: its lstart column`,
    );
    expect(((failure as ReadFailed).cause as Error).message).not.toContain(MARKER);
    expect(
      JSON.stringify(logger.entries.map((e) => [e.event, e.fields.command, String(e.fields.error)])),
    ).not.toContain(MARKER);
  });

  it.each([
    ['pid', line('x', '1', '300', LSTART, MARKER)],
    ['ppid', line('2', 'x', '300', LSTART, MARKER)],
    ['rss', line('2', '1', 'x', LSTART, MARKER)],
    ['lstart', line('2', '1', '300', 'Yesterday at noon today', MARKER)],
    ['ucomm', line('2', '1', '300', LSTART)],
    ['lstart', line('2', '1', '300')],
  ])('names the %s column of a malformed third line and not the line', (column, text) => {
    let message = '';
    try {
      parsePs(`${line('1', '0', '100', LSTART, 'launchd')}\n\n${text}\n`);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`line 3 does not read as pid, ppid, rss, lstart, ucomm: its ${column} column`);
  });

  it('gives a ps exit with the exit code alone, though its stderr holds the marker; the log holds none either', async () => {
    const logger = new RecordingLogger();
    const failure = await reader(
      new FakeRunner().on('vm_stat', ok(VM_STAT)).on('ps', { code: 1, stdout: '', stderr: `ps: ${MARKER} denied` }),
      logger,
    )
      .read()
      .catch((error: unknown) => error as ReadFailed);
    expect(failure).toBeInstanceOf(ReadFailed);
    expect((failure as ReadFailed).message).toBe(`${PS_COMMAND}: exited 1`);
    expect(logger.entries).toEqual([
      { level: 'error', event: 'resources.read_failed', fields: { command: PS_COMMAND, error: failure } },
    ]);
  });

  it("still quotes vm_stat's stderr, and a failed ps beside it does not change that", async () => {
    const failure = await reader(
      new FakeRunner()
        .on('vm_stat', { code: 2, stdout: '', stderr: 'vm_stat: no host port' })
        .on('ps', { code: 1, stdout: '', stderr: MARKER }),
    )
      .read()
      .catch((error: unknown) => error as ReadFailed);
    expect((failure as ReadFailed).message).toBe('vm_stat: exited 2: vm_stat: no host port');
  });
});

describe('managed-only demand (fleet-readings R19, R22; FM-E05-S01-T02 A3)', () => {
  const LSTART = 'Wed Nov 25 17:06:02 2026';

  it('asks ps without ucomm, command or args for a managed-only memoryParts reading and leaves external rows absent', async () => {
    const ps = [`100 1 1024 ${LSTART}`, `200 100 2048 ${LSTART}`, `300 1 4096 ${LSTART}`].join('\n');
    const runner = new FakeRunner().on('vm_stat', ok(VM_STAT)).on('ps', ok(ps));
    const logger = new RecordingLogger();
    const scheduler = new Scheduler({
      reader: reader(runner, logger),
      vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.resolve(new Set([200])) },
      vmAllocations: () => Promise.resolve({ allocatedGiB: 64, otherVmsGiB: 0 }),
      tenants: () => Promise.resolve([]),
      tenantMatcher: new TenantMatcher(new FakeRunner(), logger),
      evictors: { model: { evict: () => Promise.resolve(true) }, environment: { evict: () => Promise.resolve(true) } },
      daemonPid: 100,
      now: () => 7,
      logger,
    });
    const parts = await scheduler.memoryParts({ programs: false });
    const psCall = runner.calls.find((call) => call.command === 'ps');
    expect(psCall).toBeDefined();
    expect(psCall?.args).toEqual(PS_MANAGED_ARGS);
    const columns = PS_MANAGED_ARGS.join(' ').split(/[\s,=]+/);
    expect(columns).not.toContain('ucomm');
    expect(columns).not.toContain('comm');
    expect(columns).not.toContain('command');
    expect(columns).not.toContain('args');
    expect(parts).not.toHaveProperty('others');
    expect(parts.models).toEqual([]);
    expect(parts.vm).toEqual([{ pid: 200, bytes: (2048 / 1_048_576) * GIB }]);
    expect(parts.server).toEqual([{ pid: 100, bytes: (1024 / 1_048_576) * GIB }]);
  });

  it('parses managed ps lines with no name and names a failed column without the line (R24)', async () => {
    expect(parsePsManaged([`100 1 1024 ${LSTART}`, `200 100 2048 ${LSTART}`].join('\n'))).toEqual([
      { pid: 100, ppid: 1, rssGiB: 1024 / 1_048_576, startedAt: LSTART },
      { pid: 200, ppid: 100, rssGiB: 2048 / 1_048_576, startedAt: LSTART },
    ]);
    expect(() => parsePsManaged([`100 1 1024 ${LSTART}`, `201 1 1024 Yesterday zzmarkerprog`].join('\n'))).toThrow(
      'line 2 does not read as pid, ppid, rss, lstart: its lstart column',
    );
    const runner = new FakeRunner()
      .on('vm_stat', ok(VM_STAT))
      .on('ps', ok([`100 1 1024 ${LSTART}`, `201 1 1024 ${LSTART} zzmarkerprog`].join('\n')));
    const logger = new RecordingLogger();
    const reading = await reader(runner, logger)
      .readManaged()
      .catch((error: unknown) => error as ReadFailed);
    expect(reading).toBeInstanceOf(ReadFailed);
    expect((reading as ReadFailed).message).toBe(
      `ps ${PS_MANAGED_ARGS.join(' ')}: line 2 does not read as pid, ppid, rss, lstart: its extra column`,
    );
    expect(JSON.stringify(logger.entries.map((entry) => [entry.event, String(entry.fields.error)]))).not.toContain(
      'zzmarkerprog',
    );
  });
});
