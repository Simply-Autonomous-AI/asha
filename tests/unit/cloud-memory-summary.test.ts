// Who holds the memory (plan fleet-readings R19, R21, R22; A18, A20): asha's consumers by resident bytes and the external
// programs by sanitized name, from one `Scheduler.memoryParts` reading shaped by `MemorySummaryReader`. The scheduler is
// real, over a scripted `ps` reading and a VM finder that runs `lsof` through a fake runner.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MemorySummaryReader, PROCESSES_READ, type MemorySummaryProps } from '../../src/daemon/cloud/memory-summary.js';
import {
  LsofVmProcesses,
  PS_ARGS,
  PS_MANAGED_ARGS,
  ReadFailed,
  SystemMemoryReader,
  type MemoryReading,
  type ProcessSample,
  type VmProcesses,
} from '../../src/daemon/resources/reader.js';
import { Scheduler, type MemoryParts } from '../../src/daemon/resources/scheduler.js';
import { TenantMatcher } from '../../src/daemon/resources/tenants.js';
import { FakeRunner, RecordingLogger, ok } from '../helpers/fakes.js';

const GIB = 1_073_741_824;
const KIB_PER_GIB = 1_048_576;
const DAEMON = 100;
const STARTED = 'Wed Nov 25 17:06:02 2026';
const MARKER = 'zzmarkerprog';
const LOGIN = 'zzmarkeruser';
const PS_COMMAND = `ps ${PS_ARGS.join(' ')}`;
/** The two lsof commands a reading with the profiles `asha` and `default` makes, asha's own first. */
const LSOF_COMMANDS = [
  ['lsof', '-Fp', '--', '/c/_lima/colima-asha/disk'],
  ['lsof', '-Fp', '--', '/c/_lima/colima/disk'],
];

const machines: Scheduler[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(async () => {
  await Promise.all(machines.splice(0).map((scheduler) => scheduler.stop()));
  vi.useRealTimers();
});

/** A process of `gib` resident GiB, started once. */
function proc(pid: number, ppid: number, gib: number, ucomm: string, startedAt = STARTED): ProcessSample {
  return { pid, ppid, rssGiB: gib, startedAt, ucomm };
}

function reading(processes: readonly ProcessSample[]): MemoryReading {
  return {
    at: 0,
    totalGiB: 512,
    pageBytes: 16_384,
    wiredGiB: 0,
    anonymousGiB: 0,
    compressorGiB: 0,
    processes,
  };
}

/** The doubles a scheduler reaches outside its reading: none of them may be called by `memoryParts`. */
function doubles() {
  return {
    evictors: {
      model: { evict: vi.fn(() => Promise.resolve(false)) },
      environment: { evict: vi.fn(() => Promise.resolve(false)) },
    },
    tenants: vi.fn(() => Promise.resolve([])),
    allocations: vi.fn(() => Promise.resolve({ allocatedGiB: 64, otherVmsGiB: 0 })),
  };
}

interface Machine {
  readonly scheduler: Scheduler;
  readonly logger: RecordingLogger;
  readonly runner: FakeRunner;
  readonly reads: () => number;
  readonly doubles: ReturnType<typeof doubles>;
  /** One `memoryParts`, with what it must not touch checked: no eviction, and no tenants or allocations read. */
  readonly parts: () => Promise<MemoryParts>;
}

interface MachineOptions {
  readonly vms?: { readonly ashaVm?: readonly number[]; readonly otherVm?: readonly number[] };
  readonly profiles?: () => Promise<readonly string[]>;
  /** Replaces the scripted reading. */
  readonly read?: () => Promise<MemoryReading>;
  /** Replaces the VM finder. */
  readonly vmProcesses?: VmProcesses;
}

/**
 * A scheduler over one scripted reading, whose VM finder runs `lsof` for `asha` (first) and `default` through a runner
 * that names `ashaVm` and `otherVm` as the holders of their disks.
 */
function machine(processes: readonly ProcessSample[], options: MachineOptions = {}): Machine {
  const logger = new RecordingLogger();
  const holders = (pids: readonly number[] | undefined): ReturnType<typeof ok> =>
    pids === undefined || pids.length === 0
      ? { code: 1, stdout: '', stderr: '' }
      : ok(pids.map((pid) => `p${String(pid)}\nf5\n`).join(''));
  const runner = new FakeRunner()
    .on('lsof -Fp -- /c/_lima/colima-asha/disk', holders(options.vms?.ashaVm))
    .on('lsof -Fp -- /c/_lima/colima/disk', holders(options.vms?.otherVm));
  let reads = 0;
  const d = doubles();
  const scheduler = new Scheduler({
    reader: {
      read: () => {
        reads += 1;
        return options.read?.() ?? Promise.resolve(reading(processes));
      },
      readManaged: () => {
        reads += 1;
        return options.read?.() ?? Promise.resolve(reading(processes));
      },
    },
    vmProcesses:
      options.vmProcesses ??
      new LsofVmProcesses({
        runner,
        colimaHome: '/c',
        runningProfiles: options.profiles ?? (() => Promise.resolve(['asha', 'default'])),
        logger,
      }),
    vmAllocations: d.allocations,
    tenants: d.tenants,
    tenantMatcher: new TenantMatcher(new FakeRunner(), logger),
    evictors: d.evictors,
    daemonPid: DAEMON,
    now: () => 0,
    logger,
  });
  machines.push(scheduler);
  return {
    scheduler,
    logger,
    runner,
    reads: () => reads,
    doubles: d,
    parts: async () => {
      const tenants = d.tenants.mock.calls.length;
      const allocations = d.allocations.mock.calls.length;
      const parts = await scheduler.memoryParts();
      expect(d.tenants).toHaveBeenCalledTimes(tenants);
      expect(d.allocations).toHaveBeenCalledTimes(allocations);
      expect(d.evictors.model.evict).not.toHaveBeenCalled();
      expect(d.evictors.environment.evict).not.toHaveBeenCalled();
      return parts;
    },
  };
}

/** A model holder named `name` that promised `needGiB`, its process `pid` once the server names it. */
async function modelHolder(
  scheduler: Scheduler,
  name: string,
  needGiB: number,
  pid: number | undefined,
): Promise<void> {
  const admitted = await scheduler.admit({ kind: 'model', name, needGiB });
  if (!admitted.ok) throw new Error(admitted.detail);
  if (pid !== undefined) admitted.holder.setProcess(pid, STARTED);
}

const PRESSURED = { pressured: true, managedWanted: true, programsWanted: true };

const PRESSURE_FIXTURE_BYTES = readFileSync(join(import.meta.dirname, 'fixtures', 'fm-pressure-v1.md'));
const PRESSURE_FIXTURE_SHA256 = 'fa5cf0f94fe6aa72d98362300ae7e42f6f0341c4424a3c2cd2d4e934077c3734';
type PressureRow = Record<string, string>;

/** The rows of the Markdown table that starts with `header`, each cell by its column heading. */
function fixtureRows(text: string, header: string): PressureRow[] {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith(header));
  const headerLine = lines[at];
  if (at < 0 || headerLine === undefined) throw new Error(`fixture table not found: ${header}`);
  const columns = headerLine
    .slice(1, -1)
    .split('|')
    .map((cell) => cell.trim());
  const rows: PressureRow[] = [];
  for (let line = at + 2; line < lines.length; line += 1) {
    const textLine = lines[line];
    if (textLine === undefined || !textLine.startsWith('|')) break;
    const cells = textLine
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    rows.push(Object.fromEntries(columns.map((column, index) => [column, cells[index] ?? ''])));
  }
  return rows;
}

/** One process row of the pinned fixture. */
function fixtureProcess(rows: readonly PressureRow[], caseId: string, processKey: string): PressureRow {
  const row = rows.find((candidate) => candidate.case_id === caseId && candidate.process_key === processKey);
  if (row === undefined) throw new Error(`fixture process not found: ${caseId} ${processKey}`);
  return row;
}

function summaryOf(parts: MemorySummaryProps['parts'], loginName = LOGIN): MemorySummaryReader {
  return new MemorySummaryReader({ parts, loginName });
}

/** Parts whose external processes are `others`, one `[name, bytes]` each, all else unread. */
function othersOf(...others: readonly (readonly [string, number])[]): () => Promise<MemoryParts> {
  return () => Promise.resolve({ others: others.map(([name, bytes]) => ({ name, bytes })) });
}

/** The lsof commands a runner was given, in order. */
function commands(runner: FakeRunner): string[][] {
  return runner.calls.map((c) => [c.command, ...c.args]);
}

describe('the asha consumers (R19, A18)', () => {
  it('shows a model with an 8 GiB declared peak and 3 GiB resident as 3 GiB, never the peak', async () => {
    const m = machine([proc(DAEMON, 1, 0.5, 'asha'), proc(201, DAEMON, 3, 'llama-server')]);
    await modelHolder(m.scheduler, 'big', 8, 201);
    const reads = m.reads();
    const summary = await summaryOf(m.parts).take(PRESSURED);
    expect(summary).toEqual({ ashaMem: { models: 3 * GIB, vm: 0, server: GIB / 2 }, programs: [] });
    expect(m.reads()).toBe(reads + 1);
    expect(commands(m.runner)).toEqual(LSOF_COMMANDS);
  });

  it('counts the resident bytes of a model holder that has no process yet as 0, the declared 8 GiB standing for nothing', async () => {
    const m = machine([proc(DAEMON, 1, 0.5, 'asha')]);
    await modelHolder(m.scheduler, 'loading', 8, undefined);
    const summary = await summaryOf(m.parts).take(PRESSURED);
    expect(summary?.ashaMem).toEqual({ models: 0, vm: 0, server: GIB / 2 });
  });

  it('counts a pid that two holders name once', async () => {
    const m = machine([proc(DAEMON, 1, 0.5, 'asha'), proc(201, DAEMON, 3, 'llama-server')]);
    await modelHolder(m.scheduler, 'a', 8, 201);
    await modelHolder(m.scheduler, 'b', 4, 201);
    const parts = await m.parts();
    expect(parts.models).toEqual([
      { pid: 201, bytes: 3 * GIB },
      { pid: 201, bytes: 3 * GIB },
    ]);
    const summary = await summaryOf(() => Promise.resolve(parts)).take(PRESSURED);
    expect(summary?.ashaMem?.models).toBe(3 * GIB);
  });

  it("tells asha's VM from another profile's: vm holds the first alone, the other is an external program", async () => {
    const m = machine(
      [
        proc(DAEMON, 1, 0.5, 'asha'),
        proc(301, DAEMON, 4, 'limactl'),
        proc(302, 1, 6, 'com.apple.Virtu'),
        proc(303, 1, 1, 'Safari'),
        // Asha's VM too, but started by no descendant of the daemon.
        proc(304, 1, 2, 'vz-helper'),
      ],
      { vms: { ashaVm: [301, 304], otherVm: [302] } },
    );
    const summary = await summaryOf(m.parts).take(PRESSURED);
    expect(summary).toEqual({
      ashaMem: { models: 0, vm: 6 * GIB, server: GIB / 2 },
      programs: [
        ['com.apple.Virtu', 6 * GIB],
        ['Safari', GIB],
      ],
    });
    expect(commands(m.runner)).toEqual(LSOF_COMMANDS);
  });

  it("holds in server the daemon and its other descendants, not a model's process and not the VM, whoever started them", async () => {
    const m = machine(
      [
        proc(DAEMON, 1, 0.5, 'asha'),
        proc(201, DAEMON, 3, 'llama-server'),
        proc(301, DAEMON, 4, 'limactl'),
        proc(401, DAEMON, 0.25, 'sh'),
        proc(402, 401, 0.125, 'ioreg'),
        proc(501, 1, 2, 'Safari'),
      ],
      { vms: { ashaVm: [301] } },
    );
    await modelHolder(m.scheduler, 'm', 8, 201);
    const summary = await summaryOf(m.parts).take(PRESSURED);
    expect(summary).toEqual({
      ashaMem: { models: 3 * GIB, vm: 4 * GIB, server: 0.875 * GIB },
      programs: [['Safari', 2 * GIB]],
    });
  });

  it("counts a model's process once: a model holder that is no descendant of the daemon is in models and not in the programs", async () => {
    const m = machine([proc(DAEMON, 1, 0.5, 'asha'), proc(205, 1, 3, 'llama-server'), proc(501, 1, 2, 'Safari')]);
    await modelHolder(m.scheduler, 'detached', 8, 205);
    expect(await m.parts()).toEqual({
      models: [{ pid: 205, bytes: 3 * GIB }],
      vm: [],
      server: [{ pid: DAEMON, bytes: GIB / 2 }],
      others: [{ name: 'Safari', bytes: 2 * GIB }],
    });
  });

  it('gives no bytes to a model holder whose pid the reading does not show, and leaves the other parts whole', async () => {
    const m = machine([proc(DAEMON, 1, 0.5, 'asha'), proc(501, 1, 2, 'Safari')]);
    await modelHolder(m.scheduler, 'gone', 8, 777);
    expect(await m.parts()).toEqual({
      models: [],
      vm: [],
      server: [{ pid: DAEMON, bytes: GIB / 2 }],
      others: [{ name: 'Safari', bytes: 2 * GIB }],
    });
  });

  it('rethrows an error of the reading that is not a ReadFailed, the same error', async () => {
    const failure = new TypeError('a reader bug');
    const m = machine([], { read: () => Promise.reject(failure) });
    await expect(m.scheduler.memoryParts()).rejects.toBe(failure);
  });

  it("rethrows an error of the finder's ownPids that is not a ReadFailed, the same error", async () => {
    const failure = new TypeError('a finder bug');
    const m = machine([proc(DAEMON, 1, 0.5, 'asha')], {
      vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.reject(failure) },
    });
    await expect(m.scheduler.memoryParts()).rejects.toBe(failure);
  });

  it('leaves out every part when ps cannot be read, logging nothing itself, and every part but the models when the VM finder fails', async () => {
    const failing = machine([], { read: () => Promise.reject(new ReadFailed('ps', 'exited 1')) });
    expect(await failing.parts()).toEqual({});
    expect(await summaryOf(failing.parts).take(PRESSURED)).toEqual({});
    expect(failing.logger.entries).toEqual([]);

    let listing: 'running' | 'failed' = 'running';
    const m = machine([proc(DAEMON, 1, 0.5, 'asha'), proc(201, DAEMON, 3, 'llama-server'), proc(501, 1, 2, 'Safari')], {
      // A VM process the readings do not show, so the finder lists the profiles again at each reading.
      vms: { ashaVm: [999] },
      profiles: () =>
        listing === 'running'
          ? Promise.resolve(['asha'])
          : Promise.reject(new ReadFailed('colima list --json', 'exited 1')),
    });
    await modelHolder(m.scheduler, 'm', 8, 201);
    listing = 'failed';
    expect(await summaryOf(m.parts).take(PRESSURED)).toEqual({ ashaMem: { models: 3 * GIB } });
    expect(m.logger.events()).toEqual(['resources.admitted', 'resources.read_failed']);
  });

  it('is absent from ashaMem for a part the reading did not give, and ashaMem is absent when none was', async () => {
    expect(await summaryOf(() => Promise.resolve({ vm: [{ pid: 1, bytes: 7 }] })).take(PRESSURED)).toEqual({
      ashaMem: { vm: 7 },
    });
    expect(await summaryOf(() => Promise.resolve({})).take(PRESSURED)).toEqual({});
  });
});

describe('the programs (R21, R22, A20)', () => {
  it('groups repeated names, sums their bytes and lets a non-model application be the largest', async () => {
    const m = machine([
      proc(DAEMON, 1, 0.5, 'asha'),
      proc(201, DAEMON, 30, 'llama-server'),
      proc(601, 1, 2, 'Google Chrome'),
      proc(602, 1, 3, 'Google Chrome'),
      proc(603, 1, 4, 'Google Chrome'),
      proc(604, 1, 8, 'Xcode'),
    ]);
    const summary = await summaryOf(m.parts).take(PRESSURED);
    expect(summary?.programs).toEqual([
      ['Google Chrome', 9 * GIB],
      ['Xcode', 8 * GIB],
    ]);
  });

  it('keeps the five largest of seven, largest first, with names distinct and bytes above 0', async () => {
    const summary = await summaryOf(
      othersOf(['a', 10], ['b', 70], ['c', 30], ['d', 60], ['e', 20], ['f', 50], ['g', 40], ['z', 0]),
    ).take(PRESSURED);
    expect(summary?.programs).toEqual([
      ['b', 70],
      ['d', 60],
      ['f', 50],
      ['g', 40],
      ['c', 30],
    ]);
  });

  it('names no program of 0 bytes', async () => {
    expect((await summaryOf(othersOf(['idle', 0], ['busy', 1])).take(PRESSURED))?.programs).toEqual([['busy', 1]]);
  });

  it('breaks a tie of bytes by name, so one reading always gives one list', async () => {
    const summary = await summaryOf(othersOf(['q', 5], ['m', 5], ['x', 5])).take(PRESSURED);
    expect(summary?.programs).toEqual([
      ['m', 5],
      ['q', 5],
      ['x', 5],
    ]);
  });

  it('leaves out a name with a slash, a 17-character name, a leading dash and the login name, their bytes unattributed', async () => {
    const summary = await summaryOf(
      othersOf(
        ['/usr/bin/node', 900],
        ['Code Helper (Rend', 800],
        ['-bash', 700],
        [LOGIN, 600],
        ['(x', 500],
        ['', 400],
        ['Code Helper (Ren', 300],
        ['node', 100],
      ),
    ).take(PRESSURED);
    expect(summary?.programs).toEqual([
      ['Code Helper (Ren', 300],
      ['node', 100],
    ]);
  });

  it('leaves out the login name cut to 16 characters, as ps cuts it, and in any case', async () => {
    const long = 'Zzmarker-account-name-long';
    const summary = await summaryOf(
      othersOf(
        [long.slice(0, 16), 900],
        [long.toUpperCase().slice(0, 16), 800],
        [long.toLowerCase().slice(0, 16), 700],
        ['node', 100],
      ),
      long,
    ).take(PRESSURED);
    expect(summary?.programs).toEqual([['node', 100]]);
    const full = await summaryOf(othersOf([LOGIN.toUpperCase(), 900], ['Zzmarkeruser', 800], ['node', 1]), LOGIN).take(
      PRESSURED,
    );
    expect(full?.programs).toEqual([['node', 1]]);
  });

  it('refuses an empty login name, which would leave every account unfiltered', () => {
    expect(() => summaryOf(othersOf(), '')).toThrow(new Error('the login user name is empty'));
  });

  it('gives [] where every name is filtered, and no programs where the external processes were not read', async () => {
    expect((await summaryOf(othersOf(['a/b', 5], [LOGIN, 6])).take(PRESSURED))?.programs).toEqual([]);
    expect(await summaryOf(() => Promise.resolve({ models: [] })).take(PRESSURED)).toEqual({ ashaMem: { models: 0 } });
  });

  it('asks for a managed-only reading where no session may be sent names and builds no program rows, ashaMem still is', async () => {
    let reads = 0;
    const asked: { readonly programs: boolean }[] = [];
    const parts: MemoryParts = {
      models: [{ pid: 1, bytes: 5 }],
      get others() {
        reads += 1;
        return [{ name: 'node', bytes: 9 }];
      },
    };
    const readerWith = (): MemorySummaryReader =>
      summaryOf((wanted) => {
        asked.push(wanted);
        return Promise.resolve(parts);
      });
    const summary = await readerWith().take({ ...PRESSURED, programsWanted: false });
    expect(summary).toEqual({ ashaMem: { models: 5 } });
    expect(asked).toEqual([{ programs: false }]);
    expect(reads).toBe(0);
    expect(await readerWith().take(PRESSURED)).toEqual({
      ashaMem: { models: 5 },
      programs: [['node', 9]],
    });
    expect(asked).toEqual([{ programs: false }, { programs: true }]);
    expect(reads).toBeGreaterThan(0);
  });

  it('keeps the largest process, last in ps order of 5,000, and reads only the largest 4,096 further', async () => {
    const small = Array.from({ length: 4_999 }, (): readonly [string, number] => ['spawn', 1_000]);
    const summary = await summaryOf(othersOf(...small, ['big', 50_000])).take(PRESSURED);
    expect(PROCESSES_READ).toBe(4_096);
    expect(summary?.programs).toEqual([
      ['spawn', 4_095 * 1_000],
      ['big', 50_000],
    ]);
  });

  it('takes no reading while the state is not pressured or no owner session named pressure open', async () => {
    const m = machine([proc(DAEMON, 1, 0.5, 'asha')]);
    const reader = summaryOf(m.parts);
    expect(await reader.take({ ...PRESSURED, pressured: false })).toBeUndefined();
    expect(await reader.take({ ...PRESSURED, managedWanted: false })).toBeUndefined();
    expect(await reader.take({ pressured: false, managedWanted: false, programsWanted: false })).toBeUndefined();
    expect(m.reads()).toBe(0);
    expect(m.runner.calls).toEqual([]);
    expect(await reader.take(PRESSURED)).toEqual({
      ashaMem: { models: 0, vm: 0, server: GIB / 2 },
      programs: [],
    });
    expect(m.reads()).toBe(1);
    expect(commands(m.runner)).toEqual(LSOF_COMMANDS);
  });

  it('keeps base telemetry whole under an oversized input: 20,000 processes give the five largest, ashaMem unchanged', async () => {
    const wide = Array.from({ length: 20_000 }, (_, i): readonly [string, number] => [
      `Program ${String(i).padStart(8, '0')}`,
      9_999_999_999_000 + i,
    ]);
    const summary = await summaryOf(() =>
      Promise.resolve({
        models: [{ pid: 1, bytes: 5 }],
        vm: [{ pid: 2, bytes: 6 }],
        server: [{ pid: 3, bytes: 7 }],
        others: wide.map(([name, bytes]) => ({ name, bytes })),
      }),
    ).take(PRESSURED);
    expect(summary).toEqual({
      ashaMem: { models: 5, vm: 6, server: 7 },
      programs: [
        ['Program 00019999', 10_000_000_018_999],
        ['Program 00019998', 10_000_000_018_998],
        ['Program 00019997', 10_000_000_018_997],
        ['Program 00019996', 10_000_000_018_996],
        ['Program 00019995', 10_000_000_018_995],
      ],
    });
  });

  it('is at most 191 bytes at its widest: five names of 16 characters and 16-digit byte counts', async () => {
    const summary = await summaryOf(
      othersOf(...[4, 3, 2, 1, 0].map((i): readonly [string, number] => [`Program 0000000${String(i)}`, 10 ** 15 + i])),
    ).take(PRESSURED);
    expect(summary?.programs).toEqual([
      ['Program 00000004', 1_000_000_000_000_004],
      ['Program 00000003', 1_000_000_000_000_003],
      ['Program 00000002', 1_000_000_000_000_002],
      ['Program 00000001', 1_000_000_000_000_001],
      ['Program 00000000', 1_000_000_000_000_000],
    ]);
    expect(JSON.stringify(summary?.programs)).toHaveLength(191);
  });
});

describe('the bounded 4,097-process program summary (R21, A1)', () => {
  /** A deterministic unsorted order, so no test depends on ps's or the caller's order. */
  function scrambled<T>(items: readonly T[]): T[] {
    return items
      .map((item, index) => ({ item, key: (index * 2_654_435_761) >>> 0 }))
      .sort((a, b) => a.key - b.key || (a.item < b.item ? -1 : 1))
      .map(({ item }) => item);
  }

  it('selects the largest 4,096 unsorted processes before grouping, sums a repeated leader, ties by name and keeps five', async () => {
    // 4,092 processes of Bulk at 10 bytes, one more Bulk at 1 byte (the one dropped by the 4,096 cut), and four
    // larger single-named processes including a tie: 4,097 processes in all.
    const entries: [string, number][] = [
      ...Array.from({ length: 4_092 }, (): [string, number] => ['Bulk', 10]),
      ['Bulk', 1],
      ['Alpha', 5_000],
      ['Beta', 4_000],
      ['TieB', 3_000],
      ['TieA', 3_000],
    ];
    expect(entries).toHaveLength(4_097);
    const summary = await summaryOf(() =>
      Promise.resolve({ others: scrambled(entries).map(([name, bytes]) => ({ name, bytes })) }),
    ).take(PRESSURED);
    expect(summary?.programs).toEqual([
      ['Bulk', 4_092 * 10],
      ['Alpha', 5_000],
      ['Beta', 4_000],
      ['TieA', 3_000],
      ['TieB', 3_000],
    ]);
  });

  it('feeds 4,097 external processes with a repeated leader, no PID overlap and no filtered bytes attributed to a safe label', async () => {
    const login = 'ZzMarkerAccountName';
    const cut = login.slice(0, 16);
    type External = { readonly gib: number; readonly name: string };
    const filtered: External[] = [
      { name: '/usr/bin/prime', gib: 25 },
      { name: 'Node --token=zzmarker', gib: 25 },
      { name: login.toLowerCase(), gib: 25 },
      { name: login.toUpperCase(), gib: 25 },
      { name: cut.toLowerCase(), gib: 25 },
      { name: cut.toUpperCase(), gib: 25 },
      { name: 'ZzMarkerAccountN', gib: 25 },
      { name: 'Code Helper (Rend', gib: 25 },
      { name: '-bad', gib: 25 },
    ];
    const named: External[] = [
      ...Array.from({ length: 4 }, () => ({ name: 'ExampleApp', gib: 5 })),
      ...Array.from({ length: 3 }, () => ({ name: 'Google Chrome', gib: 5 })),
      { name: 'Xcode', gib: 12 },
      { name: 'Terminal', gib: 9 },
      { name: 'Safari', gib: 6 },
    ];
    const FILLER_GIB = 1 / 1_024;
    const externalSeed = [...filtered, ...named];
    const external: External[] = [
      ...externalSeed,
      ...Array.from({ length: 4_097 - externalSeed.length }, () => ({ name: 'Filler', gib: FILLER_GIB })),
    ];
    expect(external).toHaveLength(4_097);
    const externalProcesses: ProcessSample[] = scrambled(external).map((entry, index) =>
      proc(1_000 + index, 1, entry.gib, entry.name),
    );
    const processes: ProcessSample[] = [
      proc(DAEMON, 1, 1, 'asha'),
      proc(201, 1, 10, 'llama-server'),
      proc(301, DAEMON, 2, 'limactl'),
      ...externalProcesses,
    ];
    const m = machine(processes, { vms: { ashaVm: [301] } });
    await modelHolder(m.scheduler, 'big', 8, 201);
    const parts = await m.parts();
    expect(parts.models).toEqual([{ pid: 201, bytes: 10 * GIB }]);
    expect(parts.vm).toEqual([{ pid: 301, bytes: 2 * GIB }]);
    expect(parts.server).toEqual([{ pid: DAEMON, bytes: GIB }]);
    expect(parts.others).toHaveLength(4_097);
    for (const internal of ['asha', 'llama-server', 'limactl']) {
      expect(parts.others?.some((row) => row.name === internal)).toBe(false);
    }
    const summary = await summaryOf(m.parts, login).take(PRESSURED);
    expect(summary).toEqual({
      ashaMem: { models: 10 * GIB, vm: 2 * GIB, server: GIB },
      programs: [
        ['ExampleApp', 20 * GIB],
        ['Google Chrome', 15 * GIB],
        ['Xcode', 12 * GIB],
        ['Terminal', 9 * GIB],
        ['Safari', 6 * GIB],
      ],
    });
    expect(JSON.stringify(summary)).not.toContain('prime');
    expect(JSON.stringify(summary)).not.toContain('token');
    expect(JSON.stringify(summary)).not.toContain(login.toLowerCase());
    expect(JSON.stringify(summary)).not.toContain(cut.toLowerCase());
  });

  it('distinguishes an unavailable external list from an empty permitted list', async () => {
    const unavailable = await summaryOf(() => Promise.resolve({ models: [] })).take(PRESSURED);
    expect(unavailable).toEqual({ ashaMem: { models: 0 } });
    expect(unavailable).not.toHaveProperty('programs');
    const empty = await summaryOf(() =>
      Promise.resolve({
        others: [
          { name: '/bin/x', bytes: 5 },
          { name: LOGIN, bytes: 6 },
        ],
      }),
    ).take(PRESSURED);
    expect(empty).toEqual({ programs: [] });
  });
});

describe('the synthetic marker, in programs and the log (R21, R24)', () => {
  const PATHS = [
    ['', 'Users', MARKER, 'bin', 'tool'].join('/'), // a home folder's path, built from parts (shipped-files)
    `${MARKER}/bin/tool`,
    `tool --token=${MARKER}`,
    `${MARKER}-with-a-long-name`,
    LOGIN,
  ];

  /** A scheduler over a real `SystemMemoryReader` whose `vm_stat` and `ps` the runner scripts. */
  function overRunner(runner: FakeRunner): { scheduler: Scheduler; logger: RecordingLogger } {
    const logger = new RecordingLogger();
    const d = doubles();
    const scheduler = new Scheduler({
      reader: new SystemMemoryReader({ runner, hwMemsizeBytes: () => 512 * GIB, now: () => 0, logger }),
      vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.resolve(new Set()) },
      vmAllocations: d.allocations,
      tenants: d.tenants,
      tenantMatcher: new TenantMatcher(new FakeRunner(), logger),
      evictors: d.evictors,
      daemonPid: DAEMON,
      now: () => 0,
      logger,
    });
    machines.push(scheduler);
    return { scheduler, logger };
  }

  it('never reaches the summary when it is in a path, a long argument or the login name', async () => {
    const summary = await summaryOf(
      othersOf(...PATHS.map((name): readonly [string, number] => [name, 1_000]), ['safe', 5]),
    ).take(PRESSURED);
    expect(inspect(summary, { depth: null })).not.toContain(MARKER);
    expect(summary?.programs).toEqual([['safe', 5]]);
  });

  it('never reaches an error or a log when the reader fails with the marker in ps stderr', async () => {
    const runner = new FakeRunner()
      .on('vm_stat', { code: 1, stdout: '', stderr: 'no' })
      .on('ps', { code: 1, stdout: '', stderr: `${MARKER} ps: denied` });
    const { scheduler, logger } = overRunner(runner);
    expect(await summaryOf(() => scheduler.memoryParts()).take(PRESSURED)).toEqual({});
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'resources.read_failed',
        fields: { command: 'vm_stat', error: new ReadFailed('vm_stat', 'exited 1: no') },
      },
      {
        level: 'error',
        event: 'resources.read_failed',
        fields: { command: PS_COMMAND, error: new ReadFailed(PS_COMMAND, 'exited 1') },
      },
    ]);
    expect(inspect(logger.entries, { depth: null })).not.toContain(MARKER);
    expect(runner.lines()).toEqual(['vm_stat', PS_COMMAND]);
  });

  it('never reaches an error or a log when ps exits 0 with a malformed third line holding the marker', async () => {
    const text = [
      `${String(DAEMON)} 1 100 ${STARTED} asha`,
      `700 1 100 ${STARTED} node`,
      `701 1 100 Yesterday ${MARKER}`,
    ].join('\n');
    const runner = new FakeRunner().on('vm_stat', ok(VM_STAT_MIN)).on('ps', ok(text));
    const { scheduler, logger } = overRunner(runner);
    expect(await summaryOf(() => scheduler.memoryParts()).take(PRESSURED)).toEqual({});
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'resources.read_failed',
        fields: {
          command: PS_COMMAND,
          error: new ReadFailed(PS_COMMAND, 'line 3 does not read as pid, ppid, rss, lstart, ucomm: its lstart column'),
        },
      },
    ]);
    expect(inspect(logger.entries, { depth: null })).not.toContain(MARKER);
    expect(runner.lines()).toEqual(['vm_stat', PS_COMMAND]);
  });

  describe('the login-name filter, end to end through ps', () => {
    const lines = [
      `${String(DAEMON)} 1 100 ${STARTED} asha`,
      `700 1 ${String(KIB_PER_GIB)} ${STARTED} ${MARKER}`,
      `701 1 ${String(KIB_PER_GIB)} ${STARTED} ${MARKER}`,
      // A marker in an argument: ps is asked for the base name alone, and a longer one is no name the contract allows.
      `702 1 ${String(KIB_PER_GIB)} ${STARTED} node --token=${MARKER}`,
    ].join('\n');

    function run(loginName: string): Promise<unknown> {
      const runner = new FakeRunner().on('vm_stat', ok(VM_STAT_MIN)).on('ps', ok(lines));
      const { scheduler, logger } = overRunner(runner);
      return summaryOf(() => scheduler.memoryParts(), loginName)
        .take(PRESSURED)
        .then((summary) => {
          expect(logger.entries).toEqual([]);
          return summary;
        });
    }

    it('leaves out a ps line whose ucomm is the login name, and the argument line, with nothing in the summary', async () => {
      const summary = await run(MARKER);
      expect(summary).toEqual({ ashaMem: { models: 0, vm: 0, server: 100 * 1024 }, programs: [] });
      expect(inspect(summary, { depth: null })).not.toContain(MARKER);
    });

    it('groups the same two lines under their name for another login, the argument line left out and its bytes unattributed', async () => {
      const summary = await run('someoneelse');
      expect(summary).toEqual({
        ashaMem: { models: 0, vm: 0, server: 100 * 1024 },
        programs: [[MARKER, 2 * GIB]],
      });
    });
  });
});

describe('managed-only summary demand (fleet-readings R19, R22; FM-E05-S01-T02 A3)', () => {
  it('uses the name-free ps probe and returns only ashaMem when no session may be sent names', async () => {
    const managedPs = [
      `${String(DAEMON)} 1 ${String(KIB_PER_GIB)} ${STARTED}`,
      `201 ${String(DAEMON)} ${String(3 * KIB_PER_GIB)} ${STARTED}`,
      `501 1 ${String(4 * KIB_PER_GIB)} ${STARTED}`,
    ].join('\n');
    const runner = new FakeRunner().on('vm_stat', ok(VM_STAT_MIN)).on('ps', ok(managedPs));
    const logger = new RecordingLogger();
    const d = doubles();
    const scheduler = new Scheduler({
      reader: new SystemMemoryReader({ runner, hwMemsizeBytes: () => 512 * GIB, now: () => 0, logger }),
      vmProcesses: { pids: () => Promise.resolve(new Set([201])), ownPids: () => Promise.resolve(new Set([201])) },
      vmAllocations: d.allocations,
      tenants: d.tenants,
      tenantMatcher: new TenantMatcher(new FakeRunner(), logger),
      evictors: d.evictors,
      daemonPid: DAEMON,
      now: () => 0,
      logger,
    });
    machines.push(scheduler);
    const summary = await summaryOf((wanted) => scheduler.memoryParts(wanted)).take({
      pressured: true,
      managedWanted: true,
      programsWanted: false,
    });
    expect(summary).toEqual({ ashaMem: { models: 0, vm: 3 * GIB, server: GIB } });
    expect(runner.calls.map((call) => [call.command, ...call.args].join(' '))).toEqual([
      'vm_stat',
      `ps ${PS_MANAGED_ARGS.join(' ')}`,
    ]);
    expect(summary).not.toHaveProperty('programs');
  });
});

describe('the pinned pressure fixture (FM-E05-S01-T02 A1, R1)', () => {
  const fixtureText = PRESSURE_FIXTURE_BYTES.toString('utf8');
  const processRows = fixtureRows(fixtureText, '| case_id | role | process_key | category |');
  const model = fixtureProcess(processRows, 'C2-owner', 'proc-model-1');
  const vm = fixtureProcess(processRows, 'C2-owner', 'proc-vm-1');
  const server = fixtureProcess(processRows, 'C2-owner', 'proc-daemon-1');
  const external = fixtureProcess(processRows, 'C2-owner', 'proc-external-1');

  it('uses the exact pinned fixture bytes and flags possible overlap, never a unique physical total', () => {
    expect(createHash('sha256').update(PRESSURE_FIXTURE_BYTES).digest('hex')).toBe(PRESSURE_FIXTURE_SHA256);
    expect(fixtureText).toContain('Schema: `fm-pressure-fixture/1`');
    expect(fixtureText).toContain('ID: `fm-pressure-fixture-v1`');
    expect(fixtureText).toContain(
      'summed resident bytes are not a unique physical total and no unique physical total may be claimed',
    );
    expect(processRows).toHaveLength(48);
    expect(processRows.every((row) => row.overlap_flag === 'possible')).toBe(true);
  });

  it('attributes the mixed fixture as exactly 3 GiB models, 2 GiB own VM and 1 GiB server, excluding the 4 GiB external leader', async () => {
    const modelPeak = Number(model.peak_bytes);
    const modelResident = Number(model.resident_bytes);
    const vmResident = Number(vm.resident_bytes);
    const serverResident = Number(server.resident_bytes);
    const externalResident = Number(external.resident_bytes);
    expect(model.peak_bytes).toBe(String(8 * GIB));
    expect(model.resident_bytes).toBe(String(3 * GIB));
    expect(model.references).toBe('2');
    expect(model.included_once).toBe('true');
    expect(model.visible_bytes).toBe(String(3 * GIB));
    expect(model.visible_label).toBe('Models');
    expect(modelResident).not.toBe(modelPeak);
    expect(modelResident).not.toBe(6 * GIB);
    expect(vm.resident_bytes).toBe(String(2 * GIB));
    expect(vm.visible_label).toBe("ASHA's VM and containers");
    expect(server.resident_bytes).toBe(String(1 * GIB));
    expect(server.visible_label).toBe('ASHA server');
    expect(external.category).toBe('external');
    expect(external.resident_bytes).toBe(String(4 * GIB));
    expect(external.visible_bytes).toBe(String(4 * GIB));
    expect(external.visible_label).toBe('ExampleApp');
    const sharedExternal = fixtureProcess(processRows, 'C2-shared', 'proc-external-1');
    expect(sharedExternal.visible_bytes).toBe('null');
    expect(sharedExternal.visible_label).toBe('null');

    const m = machine(
      [
        proc(DAEMON, 1, serverResident / GIB, 'asha'),
        proc(201, DAEMON, modelResident / GIB, 'llama-server'),
        proc(301, DAEMON, vmResident / GIB, 'limactl'),
        proc(501, 1, externalResident / GIB, 'ExampleApp'),
      ],
      { vms: { ashaVm: [301] } },
    );
    await modelHolder(m.scheduler, 'big', modelPeak / GIB, 201);
    await modelHolder(m.scheduler, 'mirror', 4, 201);
    const parts = await m.parts();
    expect(parts).toEqual({
      models: [
        { pid: 201, bytes: 3 * GIB },
        { pid: 201, bytes: 3 * GIB },
      ],
      vm: [{ pid: 301, bytes: 2 * GIB }],
      server: [{ pid: DAEMON, bytes: 1 * GIB }],
      others: [{ name: external.visible_label, bytes: 4 * GIB }],
    });
    const summary = await summaryOf(() => Promise.resolve(parts)).take(PRESSURED);
    expect(summary).toEqual({
      ashaMem: { models: 3 * GIB, vm: 2 * GIB, server: 1 * GIB },
      programs: [['ExampleApp', 4 * GIB]],
    });
    expect(summary?.ashaMem?.models).not.toBe(modelPeak);
    expect(summary?.ashaMem?.models).not.toBe(6 * GIB);
    expect((summary?.ashaMem?.models ?? 0) + (summary?.ashaMem?.vm ?? 0) + (summary?.ashaMem?.server ?? 0)).toBe(
      6 * GIB,
    );
    expect(summary?.ashaMem).not.toHaveProperty('external');
  });

  it('does not match a reused PID with a different start time to a stale model holder', async () => {
    const later = 'Thu Nov 26 08:00:00 2026';
    const m = machine([
      proc(DAEMON, 1, 0.5, 'asha'),
      proc(201, 1, 3, 'llama-server', later),
      proc(501, 1, 4, 'ExampleApp'),
    ]);
    await modelHolder(m.scheduler, 'stale', 8, 201);
    const parts = await m.parts();
    expect(parts.models).toEqual([]);
    expect(parts.server).toEqual([{ pid: DAEMON, bytes: 0.5 * GIB }]);
    expect(parts.others).toEqual([
      { name: 'llama-server', bytes: 3 * GIB },
      { name: 'ExampleApp', bytes: 4 * GIB },
    ]);
    const summary = await summaryOf(() => Promise.resolve(parts)).take(PRESSURED);
    expect(summary?.ashaMem?.models).not.toBe(3 * GIB);
    expect(summary?.programs).toEqual([
      ['ExampleApp', 4 * GIB],
      ['llama-server', 3 * GIB],
    ]);
  });

  it('keeps missing VM and reading figures absent, never invented zero, while matched model resident bytes remain', async () => {
    let listing: 'running' | 'failed' = 'running';
    const vmFailed = machine([proc(DAEMON, 1, 1, 'asha'), proc(201, DAEMON, 3, 'llama-server')], {
      vms: { ashaVm: [999] },
      profiles: () =>
        listing === 'running'
          ? Promise.resolve(['asha'])
          : Promise.reject(new ReadFailed('colima list --json', 'exited 1')),
    });
    await modelHolder(vmFailed.scheduler, 'big', 8, 201);
    listing = 'failed';
    expect(await summaryOf(vmFailed.parts).take(PRESSURED)).toEqual({ ashaMem: { models: 3 * GIB } });
    const psFailed = machine([], { read: () => Promise.reject(new ReadFailed('ps', 'exited 1')) });
    expect(await summaryOf(psFailed.parts).take(PRESSURED)).toEqual({});
  });
});

/** The least `vm_stat` text the reader parses. */
const VM_STAT_MIN = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                               1.',
  'Pages inactive:                           1.',
  'Pages speculative:                        1.',
  'Pages wired down:                         1.',
  'Anonymous pages:                          1.',
  'Pages occupied by compressor:             1.',
].join('\n');
