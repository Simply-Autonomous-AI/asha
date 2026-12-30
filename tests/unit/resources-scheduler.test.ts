// The resource scheduler (docs/plans/archive/resource-scheduler.md R2, R3, R5–R8, R37; A2, A3, A7, A8, A25 and the scheduler's
// half of A6): free memory as the smaller of the accounting and the measured figure, the foreign claims, the refusal's
// detail, the eviction of asha's own idle holders, a holder whose stop was not seen, and the decisions' order.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LsofVmProcesses,
  parsePs,
  parseVmStat,
  type MemoryReading,
  type ProcessSample,
} from '../../src/daemon/resources/reader.js';
import {
  Scheduler,
  chooseEvictions,
  floorTenth,
  type Evictable,
  type HolderHandle,
  type Refusal,
  type ResourceSchedulerProps,
} from '../../src/daemon/resources/scheduler.js';
import { TenantMatcher, type Tenant } from '../../src/daemon/resources/tenants.js';
import { FakeRunner, RecordingLogger, ok } from '../helpers/fakes.js';

const ROOT = join(import.meta.dirname, '..', '..');
const FIXTURES = join(ROOT, 'tests', 'fixtures');
const KIB = 1_048_576;
const DAEMON = 500;
const START = 'Wed Nov 25 17:06:02 2026';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

/** The studio's 00:24Z sample, as the reader reads it (the probe record's vm_stat; ps built to its figures). */
function sample0024(): MemoryReading {
  const pages = parseVmStat(
    readFileSync(
      join(FIXTURES, 'probes', 'resource-scheduler-2026-11-25', 'records', 'studio-vm_stat-0024Z.txt'),
      'utf8',
    ),
  );
  const gib = (n: number): number => (n * pages.pageBytes) / 1_073_741_824;
  return {
    at: 0,
    totalGiB: 512,
    pageBytes: pages.pageBytes,
    wiredGiB: gib(pages.wired),
    anonymousGiB: gib(pages.anonymous),
    compressorGiB: gib(pages.compressor),
    processes: parsePs(readFileSync(join(FIXTURES, 'resources', 'studio-ps-0024Z.txt'), 'utf8')),
  };
}

/** A process of `kib` KiB; a child of the daemon when `ours`. */
function proc(pid: number, kib: number, ucomm = 'proc', startedAt = START, ppid = 1): ProcessSample {
  return { pid, ppid, rssGiB: kib / KIB, startedAt, ucomm };
}

/** A plain reading: the machine's size, nothing wired, and `processes`. */
function reading(processes: readonly ProcessSample[], totalGiB = 512): MemoryReading {
  return { at: 0, totalGiB, pageBytes: 16_384, wiredGiB: 0, anonymousGiB: 0, compressorGiB: 0, processes };
}

/** A reader answering each read with the next of `readings`, the last one again once they run out. */
class ScriptedReader {
  calls = 0;
  constructor(private readonly readings: (MemoryReading | (() => Promise<MemoryReading>))[]) {}
  read(): Promise<MemoryReading> {
    const next = this.readings[Math.min(this.calls, this.readings.length - 1)];
    this.calls += 1;
    if (next === undefined) throw new Error('no reading scripted');
    return typeof next === 'function' ? next() : Promise.resolve(next);
  }
  readManaged(): Promise<MemoryReading> {
    return this.read();
  }
}

/** An evictor that records each name and answers `answer`. */
function evictor(answer: (name: string) => Promise<boolean> = () => Promise.resolve(true)): Evictable & {
  readonly names: string[];
} {
  const names: string[] = [];
  return {
    names,
    evict: (name) => {
      names.push(name);
      return answer(name);
    },
  };
}

interface Built {
  readonly scheduler: Scheduler;
  readonly reader: ScriptedReader;
  readonly logger: RecordingLogger;
  readonly models: ReturnType<typeof evictor>;
  readonly environments: ReturnType<typeof evictor>;
  readonly runner: FakeRunner;
}

function build(
  readings: ConstructorParameters<typeof ScriptedReader>[0],
  options: {
    readonly vmPids?: readonly number[];
    readonly allocatedGiB?: number;
    readonly otherVmsGiB?: number;
    readonly tenants?: readonly Tenant[] | (() => Promise<readonly Tenant[]>);
    readonly runner?: FakeRunner;
    readonly vmProcesses?: ResourceSchedulerProps['vmProcesses'];
    readonly models?: ReturnType<typeof evictor>;
  } = {},
): Built {
  const reader = new ScriptedReader(readings);
  const logger = new RecordingLogger();
  const models = options.models ?? evictor();
  const environments = evictor();
  const runner = options.runner ?? new FakeRunner();
  const tenants = options.tenants ?? [];
  const scheduler = new Scheduler({
    reader,
    vmProcesses: options.vmProcesses ?? {
      pids: () => Promise.resolve(new Set(options.vmPids ?? [])),
      ownPids: () => Promise.resolve(new Set(options.vmPids ?? [])),
    },
    vmAllocations: () =>
      Promise.resolve({ allocatedGiB: options.allocatedGiB ?? 64, otherVmsGiB: options.otherVmsGiB ?? 0 }),
    tenants: typeof tenants === 'function' ? tenants : () => Promise.resolve(tenants),
    tenantMatcher: new TenantMatcher(runner, logger),
    evictors: { model: models, environment: environments },
    daemonPid: DAEMON,
    now: () => Date.now(),
    logger,
  });
  return { scheduler, reader, logger, models, environments, runner };
}

/** Admits a holder and marks it idle, as its server does once nothing holds it; throws when refused. */
async function idleHolder(
  scheduler: Scheduler,
  kind: 'model' | 'environment',
  name: string,
  needGiB: number,
): Promise<HolderHandle> {
  const admitted = await scheduler.admit({ kind, name, needGiB });
  if (!admitted.ok) throw new Error(admitted.detail);
  admitted.holder.inUse(false);
  return admitted.holder;
}

/** Whether `text` names a source R2 forbids for free memory: the `memory_pressure` tool or `kern.memorystatus_level`. */
function namesForbiddenFreeMemorySource(text: string): boolean {
  return text.includes(['memory', 'pressure'].join('_')) || text.includes(['kern.memory', 'status_level'].join(''));
}

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe('free memory (R2, A2)', () => {
  it('reads the 00:24Z sample as (a) 387.1, (b) 433.5 and free 387.1: the two servers and the 1,148,976 KiB process foreign, the VM not', async () => {
    const { scheduler } = build([sample0024()], { vmPids: [77_505] });
    const free = await scheduler.free();
    expect([free.accountingGiB]).toEqual([387.1]);
    expect([free.measuredGiB]).toEqual([433.5]);
    expect([free.freeGiB]).toEqual([387.1]);
    expect(free.terms.foreign).toEqual([
      { name: 'llama-server', GiB: 43_347_728 / KIB },
      { name: 'llama-server', GiB: 15_070_016 / KIB },
      { name: 'com.apple.Virtua', GiB: 1_148_976 / KIB },
    ]);
  });

  it('reads the 23:35Z figures, one foreign process at 377.6 GiB, as 66.4 free', async () => {
    const { scheduler } = build([reading([proc(4_242, 395_942_298, 'llama-server')])]);
    expect([(await scheduler.free()).freeGiB]).toEqual([66.4]);
  });

  it('counts the other running colima VMs in (a): 8 GiB of them, 8 lower', async () => {
    const { scheduler } = build([sample0024()], { vmPids: [77_505], otherVmsGiB: 8 });
    const free = await scheduler.free();
    expect([free.accountingGiB]).toEqual([379.1]);
    expect(free.terms.otherVmsGiB).toBe(8);
  });

  it('counts a holder promised 40 whose process has been seen at 45 at 45 in (a), after it falls to 30', async () => {
    const child = (kib: number): ProcessSample => proc(700, kib, 'llama-server', START, DAEMON);
    const { scheduler } = build([reading([]), reading([child(45 * KIB)]), reading([child(30 * KIB)])], {
      allocatedGiB: 0,
    });
    const admitted = await scheduler.admit({ kind: 'model', name: 'm', needGiB: 40 });
    if (!admitted.ok) throw new Error(admitted.detail);
    admitted.holder.setProcess(700, START);
    expect((await scheduler.free()).accountingGiB).toBe(512 - 4 - 45);
    const later = await scheduler.free();
    expect(later.accountingGiB).toBe(512 - 4 - 45);
    expect(later.terms.holders).toEqual([{ kind: 'model', name: 'm', GiB: 45, state: 'in use' }]);
  });

  it('lowers (b) by 90 for a holder promised 100 whose process holds 10', async () => {
    const { scheduler } = build([reading([]), reading([proc(700, 10 * KIB, 'x', START, DAEMON)])], {
      allocatedGiB: 0,
    });
    const admitted = await scheduler.admit({ kind: 'job', name: 'job 9f3c2a7b1d4e5f60', needGiB: 100 });
    if (!admitted.ok) throw new Error(admitted.detail);
    admitted.holder.setProcess(700, START);
    const free = await scheduler.free();
    expect(free.measuredGiB).toBe(512 - 90);
    expect(free.accountingGiB).toBe(512 - 4 - 100);
  });

  it('may be negative, reported as it is', async () => {
    const { scheduler } = build([reading([proc(9, 600 * KIB)])]);
    expect((await scheduler.free()).freeGiB).toBe(-156);
  });

  it('rounds down to one decimal, a few KiB under a tenth read as that tenth', () => {
    expect([floorTenth(387.19)]).toEqual([387.1]);
    expect([floorTenth(22.799_999_2)]).toEqual([22.8]);
    expect([floorTenth(-3.25)]).toEqual([-3.3]);
  });

  it.each([
    ['the pressure tool', 'exec("memory_pressure")', true],
    ['the free-level sysctl', 'sysctl -n kern.memorystatus_level', true],
    ['both', 'memory_pressure kern.memorystatus_level', true],
    ['the pressure-level sysctl, another reading', 'sysctl -n kern.memorystatus_vm_pressure_level', false],
    ['neither', 'free memory from vm_stat', false],
  ])('judges a source naming %s: %s is %s', (_what, text, forbidden) => {
    expect(namesForbiddenFreeMemorySource(text)).toBe(forbidden);
  });

  it('is read from neither the pressure tool nor the kernel’s free level: no file under src/ names either', () => {
    // R2 forbids `memory_pressure` and `kern.memorystatus_level`, by name. The kernel's pressure level,
    // `kern.memorystatus_vm_pressure_level`, is another sysctl, read for the fleet's pressure state
    // (docs/plans/server.md R17), never for free memory.
    const named = filesUnder(join(ROOT, 'src')).filter((file) =>
      namesForbiddenFreeMemorySource(readFileSync(file, 'utf8')),
    );
    expect(named).toEqual([]);
  });
});

describe('foreign claims (R3, A3)', () => {
  it('claims a pid at the most it has been seen to hold: 377.6, then 120.0, is claimed at 377.6', async () => {
    const { scheduler } = build([
      reading([proc(4_242, 395_942_298, 'llama-server')]),
      reading([proc(4_242, 120 * KIB, 'llama-server')]),
    ]);
    await scheduler.free();
    const free = await scheduler.free();
    expect(free.terms.foreign).toEqual([{ name: 'llama-server', GiB: 395_942_298 / KIB }]);
  });

  it('claims the same pid with another start time anew, at its own size, and drops a pair a reading no longer holds', async () => {
    const { scheduler } = build([
      reading([proc(4_242, 300 * KIB, 'a')]),
      reading([proc(4_242, 5 * KIB, 'a', 'Thu Nov 26 08:00:00 2026')]),
      reading([]),
    ]);
    await scheduler.free();
    expect((await scheduler.free()).terms.foreign).toEqual([{ name: 'a', GiB: 5 }]);
    expect((await scheduler.free()).terms.foreign).toEqual([]);
  });

  it('never claims a process under 1 GiB in every reading, nor the daemon and its descendants', async () => {
    const { scheduler } = build([
      reading([
        proc(9, KIB - 1, 'small'),
        proc(DAEMON, 3 * KIB, 'node'),
        proc(600, 2 * KIB, 'sh', START, DAEMON),
        proc(601, 40 * KIB, 'llama-server', START, 600),
      ]),
      reading([proc(9, KIB - 1, 'small')]),
    ]);
    expect((await scheduler.free()).terms.foreign).toEqual([]);
    expect((await scheduler.free()).terms.foreign).toEqual([]);
  });

  it("counts the profiles asha (64) and default (8) by their allocations alone, their processes found by their disks' lsof and no pid; another VM's process is foreign", async () => {
    const runner = new FakeRunner()
      .on('lsof -Fp -- /h/.colima/_lima/colima-asha/disk', ok('p300\nf5\n'))
      .on('lsof -Fp -- /h/.colima/_lima/colima/disk', ok('p301\nf6\n'));
    const vmProcesses = new LsofVmProcesses({
      runner,
      colimaHome: '/h/.colima',
      runningProfiles: () => Promise.resolve(['asha', 'default']),
      logger: new RecordingLogger(),
    });
    const { scheduler } = build(
      [
        reading([
          proc(300, 11.5 * KIB, 'com.apple.Virtua'),
          proc(301, 2.3 * KIB, 'com.apple.Virtua'),
          proc(302, 3 * KIB, 'com.apple.Virtua'),
        ]),
      ],
      { vmProcesses, allocatedGiB: 64, otherVmsGiB: 8, runner },
    );
    const free = await scheduler.free();
    expect(free.terms.foreign).toEqual([{ name: 'com.apple.Virtua', GiB: 3 }]);
    expect(free.accountingGiB).toBe(512 - 4 - 64 - 8 - 3);
    expect(runner.calls.map((c) => [c.command, ...c.args].join(' '))).toEqual([
      'lsof -Fp -- /h/.colima/_lima/colima-asha/disk',
      'lsof -Fp -- /h/.colima/_lima/colima/disk',
    ]);
  });
});

describe('the refusal (R7, A7)', () => {
  const tenant: Tenant = { name: 'owner-deepseek', path: '/opt/ds/bin/llama-server', claimGiB: 305 };

  /** A machine with one holder, `m1` at 40 GiB, and the tenant running at 40 GiB RSS. */
  async function refusedWith(otherVmsGiB: number): Promise<{ detail: string; built: Built }> {
    const runner = new FakeRunner().on('lsof -a -p 4242 -d txt -Fn', ok('p4242\nftxt\nn/opt/ds/bin/llama-server\n'));
    const built = build([reading([]), reading([proc(4_242, 40 * KIB, 'llama-server')])], {
      tenants: [tenant],
      runner,
      otherVmsGiB,
    });
    const first = await built.scheduler.admit({ kind: 'model', name: 'm1', needGiB: 40 });
    if (!first.ok) throw new Error(first.detail);
    first.holder.inUse(true);
    const second = await built.scheduler.admit({ kind: 'model', name: 'm2', needGiB: 120 });
    if (second.ok) throw new Error('admitted');
    return { detail: second.detail, built };
  }

  it('says what needs what and every term, character for character, with one holder and one tenant', async () => {
    const { detail } = await refusedWith(0);
    expect(detail).toBe(
      "insufficient resources: m2 needs 120 GiB and 99.0 GiB is free (512 GiB less the system's 4, colima's 64, m1 40.0 GiB, owner-deepseek 305.0 GiB; 472.0 GiB measured available)",
    );
  });

  it('names the other colima VMs only when they hold more than 0', async () => {
    const { detail } = await refusedWith(8);
    expect(detail).toBe(
      "insufficient resources: m2 needs 120 GiB and 91.0 GiB is free (512 GiB less the system's 4, colima's 64, other colima VMs 8 GiB, m1 40.0 GiB, owner-deepseek 305.0 GiB; 472.0 GiB measured available)",
    );
  });

  it('logs resources.refused at warn, and schedules nothing: the timers are what the holder already had, one reading taken', async () => {
    const { built, detail } = await refusedWith(0);
    expect(built.reader.calls).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    expect(built.logger.entries.at(-1)).toEqual({
      level: 'warn',
      event: 'resources.refused',
      fields: { what: 'm2', needGiB: 120, freeGiB: 99, detail },
    });
  });

  it('after a refusal with nothing held and nothing evicted, holds no timer and has read once', async () => {
    const { scheduler, reader } = build([reading([proc(9, 500 * KIB)])]);
    const refused = await scheduler.admit({ kind: 'model', name: 'm', needGiB: 10 });
    expect(refused).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail:
        "insufficient resources: m needs 10 GiB and -56.0 GiB is free (512 GiB less the system's 4, colima's 64, proc 500.0 GiB; 512.0 GiB measured available)",
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(reader.calls).toBe(1);
  });

  it('after one with an eviction whose stop was not seen, has read twice, and names the stopping holder', async () => {
    const models = evictor(() => Promise.resolve(false));
    const { scheduler, reader } = build([reading([proc(9, 400 * KIB)])], { allocatedGiB: 0, models });
    await idleHolder(scheduler, 'model', 'idle', 50);
    reader.calls = 0;
    const refused = await scheduler.admit({ kind: 'model', name: 'big', needGiB: 100 });
    expect(models.names).toEqual(['idle']);
    expect(refused).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail:
        "insufficient resources: big needs 100 GiB and 58.0 GiB is free (512 GiB less the system's 4, colima's 0, idle 50.0 GiB, proc 400.0 GiB; 462.0 GiB measured available)",
    });
    expect(reader.calls).toBe(2);
  });

  it("refuses with R4's detail when the tenants file cannot be read, logged resources.tenants_unreadable", async () => {
    const { TenantsUnreadable } = await import('../../src/daemon/resources/tenants.js');
    const unreadable = new TenantsUnreadable('/h/tenants.json', 'it is not JSON (Unexpected token)');
    const { scheduler, logger } = build([reading([])], { tenants: () => Promise.reject(unreadable) });
    expect(await scheduler.admit({ kind: 'model', name: 'm', needGiB: 1 })).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail:
        'insufficient resources: the tenants file could not be read (/h/tenants.json: it is not JSON (Unexpected token))',
    });
    expect(logger.entries[0]).toEqual({
      level: 'error',
      event: 'resources.tenants_unreadable',
      fields: { file: '/h/tenants.json', error: unreadable },
    });
  });
});

describe('eviction of idle holders (R8, A8)', () => {
  it.each([
    ['a 40, the least recently used, and a 250: the 250 alone', [40, 250], ['250']],
    ['the 250 the least recently used: the 250 alone', [250, 40], ['250']],
    ['idle holders of 150 and 120: both', [150, 120], ['150', '120']],
  ])('chooses, for 300 GiB with 100 free and %s', (_case, sizes, chosen) => {
    const idle = sizes.map((GiB) => ({ name: String(GiB), GiB }));
    expect(chooseEvictions(idle, 100, 300).map((h) => h.name)).toEqual(chosen);
  });

  it('chooses none when even all would not do', () => {
    expect(chooseEvictions([{ GiB: 120 }], 100, 300)).toEqual([]);
  });

  it('stops the 250 alone for a 300 GiB request beside a 40 used before it, logged resources.evicted, and admits', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 - 40 - 250 });
    await idleHolder(built.scheduler, 'model', 'small', 40);
    vi.advanceTimersByTime(5);
    await idleHolder(built.scheduler, 'model', 'large', 250);
    vi.advanceTimersByTime(10);
    built.reader.calls = 0;
    const big = await built.scheduler.admit({ kind: 'job', name: 'job 9f3c2a7b1d4e5f60', needGiB: 300 });
    expect(big.ok).toBe(true);
    expect(built.models.names).toEqual(['large']);
    expect(built.reader.calls).toBe(2);
    expect(built.logger.entries.filter((e) => e.event === 'resources.evicted')).toEqual([
      {
        level: 'info',
        event: 'resources.evicted',
        fields: { holder: 'large', GiB: 250, idleMs: 10, for: 'job 9f3c2a7b1d4e5f60' },
      },
    ]);
    expect((await built.scheduler.free()).terms.holders.map((h) => h.name)).toEqual(['small', 'job 9f3c2a7b1d4e5f60']);
  });

  it('stops the least recently used first: with the 250 used before the 40, still the 250 alone', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 - 40 - 250 });
    await idleHolder(built.scheduler, 'model', 'large', 250);
    vi.advanceTimersByTime(5);
    await idleHolder(built.scheduler, 'model', 'small', 40);
    expect((await built.scheduler.admit({ kind: 'model', name: 'big', needGiB: 300 })).ok).toBe(true);
    expect(built.models.names).toEqual(['large']);
  });

  it('stops both of 150 and 120 together, the environment through its own server', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 - 150 - 120 });
    await idleHolder(built.scheduler, 'model', 'm150', 150);
    vi.advanceTimersByTime(1);
    await idleHolder(built.scheduler, 'environment', 'pack/env', 120);
    expect((await built.scheduler.admit({ kind: 'model', name: 'big', needGiB: 300 })).ok).toBe(true);
    expect(built.models.names).toEqual(['m150']);
    expect(built.environments.names).toEqual(['pack/env']);
  });

  it('with one of them leased and the other not enough, stops none and refuses', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 - 150 - 120 });
    const leased = await built.scheduler.admit({ kind: 'model', name: 'm150', needGiB: 150 });
    if (!leased.ok) throw new Error(leased.detail);
    leased.holder.inUse(true);
    await idleHolder(built.scheduler, 'environment', 'pack/env', 120);
    built.reader.calls = 0;
    expect(await built.scheduler.admit({ kind: 'model', name: 'big', needGiB: 300 })).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail:
        "insufficient resources: big needs 300 GiB and 100.0 GiB is free (512 GiB less the system's 4, colima's 138, m150 150.0 GiB, pack/env 120.0 GiB; 242.0 GiB measured available)",
    });
    expect(built.models.names).toEqual([]);
    expect(built.environments.names).toEqual([]);
    expect(built.reader.calls).toBe(1);
  });

  it('never stops a holder in use, a job or a stopping holder', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 - 150 - 120 - 60 });
    const leased = await built.scheduler.admit({ kind: 'model', name: 'leased', needGiB: 150 });
    const job = await built.scheduler.admit({ kind: 'job', name: 'job 1', needGiB: 120 });
    const going = await built.scheduler.admit({ kind: 'environment', name: 'p/e', needGiB: 60 });
    if (!leased.ok || !job.ok || !going.ok) throw new Error('not admitted');
    leased.holder.inUse(true);
    going.holder.stopping();
    expect(await built.scheduler.admit({ kind: 'model', name: 'big', needGiB: 300 })).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail:
        "insufficient resources: big needs 300 GiB and 100.0 GiB is free (512 GiB less the system's 4, colima's 78, leased 150.0 GiB, job 1 120.0 GiB, p/e 60.0 GiB; 182.0 GiB measured available)",
    });
    expect(built.models.names).toEqual([]);
    expect(built.environments.names).toEqual([]);
    expect(built.reader.calls).toBe(4);
  });
});

describe("a remote caller's admission, evict: false (cloud-connect-inference R40, A19)", () => {
  const refusedBig = {
    ok: false,
    reason: 'insufficient_resources',
    detail:
      "insufficient resources: big needs 300 GiB and 100.0 GiB is free (512 GiB less the system's 4, colima's 118, small 40.0 GiB, large 250.0 GiB; 222.0 GiB measured available)",
  };

  it('refuses a start that only an eviction would fit, stops nothing, reads once and logs resources.refused', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 - 40 - 250 });
    await idleHolder(built.scheduler, 'model', 'small', 40);
    await idleHolder(built.scheduler, 'model', 'large', 250);
    built.reader.calls = 0;
    expect(await built.scheduler.admit({ kind: 'model', name: 'big', needGiB: 300, evict: false })).toEqual(refusedBig);
    expect(built.models.names).toEqual([]);
    expect(built.environments.names).toEqual([]);
    expect(built.reader.calls).toBe(1);
    expect(built.scheduler.holding('big')).toBe(false);
    expect(
      built.logger.entries.filter((e) => e.event.startsWith('resources.') && e.event !== 'resources.admitted'),
    ).toEqual([
      {
        level: 'warn',
        event: 'resources.refused',
        fields: { what: 'big', needGiB: 300, freeGiB: 100, detail: refusedBig.detail },
      },
    ]);
  });

  it('the same request without the flag evicts the 250 and admits, as before', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 - 40 - 250 });
    await idleHolder(built.scheduler, 'model', 'small', 40);
    await idleHolder(built.scheduler, 'model', 'large', 250);
    expect((await built.scheduler.admit({ kind: 'model', name: 'big', needGiB: 300 })).ok).toBe(true);
    expect(built.models.names).toEqual(['large']);
  });

  it('admits a start that fits as measured, stopping nothing', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 - 40 - 250 });
    await idleHolder(built.scheduler, 'model', 'large', 250);
    expect((await built.scheduler.admit({ kind: 'model', name: 'small', needGiB: 100, evict: false })).ok).toBe(true);
    expect(built.models.names).toEqual([]);
    expect(built.scheduler.holding('small')).toBe(true);
  });
});

describe('a stopping holder, whose stop was not seen (R37, A25)', () => {
  it('stays, stopping and counted, is named in the refusal, is not evicted again, and goes when a reading no longer holds its process', async () => {
    const child = proc(700, 10 * KIB, 'llama-server', START, DAEMON);
    const models = evictor(() => Promise.resolve(false));
    const built = build([reading([child]), reading([child]), reading([child]), reading([child]), reading([])], {
      allocatedGiB: 512 - 4 - 100 - 50,
      models,
    });
    const idle = await idleHolder(built.scheduler, 'model', 'idle', 50);
    idle.setProcess(700, START);
    const refused = await built.scheduler.admit({ kind: 'model', name: 'big', needGiB: 120 });
    const stopped = {
      ok: false,
      reason: 'insufficient_resources',
      detail:
        "insufficient resources: big needs 120 GiB and 100.0 GiB is free (512 GiB less the system's 4, colima's 358, idle 50.0 GiB; 472.0 GiB measured available)",
    };
    expect(refused).toEqual(stopped);
    expect(models.names).toEqual(['idle']);
    expect(built.logger.entries.find((e) => e.event === 'resources.evict_failed')).toEqual({
      level: 'error',
      event: 'resources.evict_failed',
      fields: { holder: 'idle', GiB: 50, pid: 700, error: new Error('its exit was not seen') },
    });
    expect(built.scheduler.snapshot().free?.terms.holders).toEqual([
      { kind: 'model', name: 'idle', GiB: 50, state: 'stopping' },
    ]);
    expect(await built.scheduler.admit({ kind: 'model', name: 'big', needGiB: 120 })).toEqual(stopped);
    expect(models.names).toEqual(['idle']);
    const free = await built.scheduler.free();
    expect(free.terms.holders).toEqual([]);
    expect(free.accountingGiB).toBe(150);
    expect(built.logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'resources.released',
      fields: { kind: 'model', name: 'idle', GiB: 50 },
    });
  });

  it('counts an eviction that throws as one whose exit was not seen', async () => {
    const failure = new Error('unload refused');
    const models = evictor(() => Promise.reject(failure));
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 - 50, models });
    await idleHolder(built.scheduler, 'model', 'idle', 50);
    expect(await built.scheduler.admit({ kind: 'model', name: 'big', needGiB: 120 })).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail:
        "insufficient resources: big needs 120 GiB and 100.0 GiB is free (512 GiB less the system's 4, colima's 358, idle 50.0 GiB; 462.0 GiB measured available)",
    });
    expect(built.logger.entries.find((e) => e.event === 'resources.evict_failed')?.fields).toEqual({
      holder: 'idle',
      GiB: 50,
      pid: null,
      error: failure,
    });
  });
});

describe("decisions, one at a time in arrival order (R6, the scheduler's half of A6)", () => {
  it('grants one and refuses the other of two 60 GiB requests sent together with 100 free', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 });
    const [a, b] = await Promise.all([
      built.scheduler.admit({ kind: 'model', name: 'a', needGiB: 60 }),
      built.scheduler.admit({ kind: 'environment', name: 'p/b', needGiB: 60 }),
    ]);
    expect(a.ok).toBe(true);
    expect(b).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail:
        "insufficient resources: p/b needs 60 GiB and 40.0 GiB is free (512 GiB less the system's 4, colima's 408, a 60.0 GiB; 452.0 GiB measured available)",
    });
  });

  it('refuses a request still waiting 60,000 ms after it arrived, naming the one being decided', async () => {
    const built = build([() => new Promise<MemoryReading>(() => undefined)]);
    void built.scheduler.admit({ kind: 'model', name: 'first', needGiB: 1 });
    let second: unknown;
    void built.scheduler.check('launch of team t', 2).then((answer) => (second = answer));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(second).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(second).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail: 'insufficient resources: launch of team t was not decided in 60,000 ms (behind first)',
    });
    expect(built.reader.calls).toBe(1);
  });

  it('refuses a request whose own decision is still running 60,000 ms after it arrived, and grants it nothing after', async () => {
    let read: ((value: MemoryReading) => void) | undefined;
    const built = build([() => new Promise<MemoryReading>((resolve) => (read = resolve)), reading([])]);
    let first: unknown;
    void built.scheduler.admit({ kind: 'model', name: 'first', needGiB: 1 }).then((answer) => (first = answer));
    await vi.advanceTimersByTimeAsync(30_000);
    let second: unknown;
    void built.scheduler.check('launch of team t', 2).then((answer) => (second = answer));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(first).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(first).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail: 'insufficient resources: first was not decided in 60,000 ms',
    });
    // The late reading is not granted: the request was answered.
    read?.(reading([]));
    await vi.advanceTimersByTimeAsync(0);
    expect(built.scheduler.snapshot().free?.terms.holders).toEqual([]);
    // The one behind it is decided once it ends, within its own 60,000 ms.
    expect(second).toEqual({ ok: true });
    expect(built.logger.entries.filter((e) => e.event === 'resources.refused')).toEqual([
      {
        level: 'warn',
        event: 'resources.refused',
        fields: {
          what: 'first',
          needGiB: null,
          freeGiB: null,
          detail: 'insufficient resources: first was not decided in 60,000 ms',
        },
      },
    ]);
    expect(built.logger.events().filter((e) => e === 'resources.admitted')).toEqual([]);
  });

  it("logs resources.read_failed for colima's listing when the sampling loop's reading of the VMs' allocations fails", async () => {
    const failure = new Error('colima list --json failed:\nexit 1');
    let fail = false;
    const logger = new RecordingLogger();
    const scheduler = new Scheduler({
      reader: new ScriptedReader([reading([])]),
      vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.resolve(new Set()) },
      vmAllocations: () => (fail ? Promise.reject(failure) : Promise.resolve({ allocatedGiB: 64, otherVmsGiB: 0 })),
      tenants: () => Promise.resolve([]),
      tenantMatcher: new TenantMatcher(new FakeRunner(), logger),
      evictors: { model: evictor(), environment: evictor() },
      daemonPid: DAEMON,
      now: () => Date.now(),
      logger,
    });
    expect((await scheduler.admit({ kind: 'model', name: 'm', needGiB: 1 })).ok).toBe(true);
    fail = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logger.entries.slice(1)).toEqual([
      { level: 'error', event: 'resources.read_failed', fields: { command: 'colima list --json', error: failure } },
    ]);
  });

  it("logs resources.read_failed for colima's listing when the VM finder's running profiles cannot be read", async () => {
    const failure = new Error('colima list --json failed:\nexit 1');
    const logger = new RecordingLogger();
    const finder = new LsofVmProcesses({
      runner: new FakeRunner(),
      colimaHome: '/h/.colima',
      runningProfiles: () => Promise.reject(failure),
      logger,
    });
    await expect(finder.pids(reading([]))).rejects.toBe(failure);
    expect(logger.entries).toEqual([
      { level: 'error', event: 'resources.read_failed', fields: { command: 'colima list --json', error: failure } },
    ]);
  });

  it("answers a launch's check without holding anything", async () => {
    const built = build([reading([])]);
    expect(await built.scheduler.check('team t', 60)).toEqual({ ok: true });
    expect((await built.scheduler.free()).terms.holders).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says whether a holder of a name is held, until it is released (R9)', async () => {
    const built = build([reading([])]);
    const held = await built.scheduler.admit({ kind: 'model', name: 'tiny-model', needGiB: 1 });
    if (!held.ok) throw new Error(held.detail);
    expect([built.scheduler.holding('tiny-model'), built.scheduler.holding('other')]).toEqual([true, false]);
    held.holder.release();
    expect(built.scheduler.holding('tiny-model')).toBe(false);
  });

  it("answers what a holder of a name is held at, its last resize's figure, and 0 for none or once released (R11's fitsNow)", async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 });
    const env = await built.scheduler.admit({ kind: 'environment', name: 'p/e', needGiB: 4 });
    if (!env.ok) throw new Error(env.detail);
    const atAdmission = built.scheduler.heldGiB('p/e');
    expect((await env.holder.resize(60)).ok).toBe(true);
    const atResize = built.scheduler.heldGiB('p/e');
    env.holder.release();
    expect([atAdmission, atResize, built.scheduler.heldGiB('p/e'), built.scheduler.heldGiB('other')]).toEqual([
      4, 60, 0, 0,
    ]);
  });

  it('grows a holder by the difference alone (R11), and answers a resize to no more at once', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 });
    const env = await built.scheduler.admit({ kind: 'environment', name: 'p/e', needGiB: 4 });
    if (!env.ok) throw new Error(env.detail);
    built.reader.calls = 0;
    expect((await env.holder.resize(4)).ok).toBe(true);
    expect(built.reader.calls).toBe(0);
    expect((await env.holder.resize(60)).ok).toBe(true);
    expect(built.logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'resources.admitted',
      fields: { kind: 'environment', name: 'p/e', GiB: 56, freeGiB: 96 },
    });
    expect((await built.scheduler.free()).accountingGiB).toBe(40);
    expect(await env.holder.resize(200)).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail:
        "insufficient resources: p/e needs 140 GiB and 40.0 GiB is free (512 GiB less the system's 4, colima's 408, p/e 60.0 GiB; 452.0 GiB measured available)",
    });
  });

  it('holds an environment at the largest rung in flight, never less, and at its last completed rung after (R6, R11)', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 });
    const env = await built.scheduler.admit({ kind: 'environment', name: 'p/e', needGiB: 4 });
    if (!env.ok) throw new Error(env.detail);
    // Two laddered calls on one server: 60 asked first, 30 while 60 still runs (the review's R1-RELIABILITY-001).
    const [sixty, thirty] = await Promise.all([env.holder.resize(60), env.holder.resize(30)]);
    if (!sixty.ok || !thirty.ok) throw new Error('refused');
    const whileBoth = built.scheduler.heldGiB('p/e');
    const accountingBoth = (await built.scheduler.free()).accountingGiB;
    thirty.done(true);
    const after30 = built.scheduler.heldGiB('p/e');
    // 60's call ends unanswered (its server dropped): its peak leaves, the 30 its server last completed stays.
    sixty.done(false);
    const after60 = built.scheduler.heldGiB('p/e');
    sixty.done(false);
    const again = built.scheduler.heldGiB('p/e');
    expect([whileBoth, accountingBoth, after30, after60, again]).toEqual([60, 40, 60, 30, 30]);
    expect(built.logger.entries.filter((e) => e.event === 'resources.admitted').map((e) => e.fields)).toEqual([
      { kind: 'environment', name: 'p/e', GiB: 4, freeGiB: 100 },
      { kind: 'environment', name: 'p/e', GiB: 56, freeGiB: 96 },
    ]);
  });

  it('a rung completed last is held after the call, even below a larger rung completed before it (R6)', async () => {
    const built = build([reading([])], { allocatedGiB: 512 - 4 - 100 });
    const env = await built.scheduler.admit({ kind: 'environment', name: 'p/e', needGiB: 4 });
    if (!env.ok) throw new Error(env.detail);
    const sixty = await env.holder.resize(60);
    if (!sixty.ok) throw new Error(sixty.detail);
    sixty.done(true);
    const after60 = built.scheduler.heldGiB('p/e');
    const ten = await env.holder.resize(10);
    if (!ten.ok) throw new Error(ten.detail);
    const during10 = built.scheduler.heldGiB('p/e');
    ten.done(true);
    expect([after60, during10, built.scheduler.heldGiB('p/e')]).toEqual([60, 60, 10]);
  });

  it('samples every 5,000 ms while anything is held, and stops when the last is released', async () => {
    const built = build([reading([])]);
    const held = await built.scheduler.admit({ kind: 'model', name: 'm', needGiB: 1 });
    if (!held.ok) throw new Error(held.detail);
    built.reader.calls = 0;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(built.reader.calls).toBe(3);
    held.holder.release();
    held.holder.release();
    expect(vi.getTimerCount()).toBe(0);
    expect(built.logger.events().filter((e) => e === 'resources.released')).toHaveLength(1);
  });
});

describe("the settle after a stop: memory a released holder's process is still returning (2026-12-01)", () => {
  /**
   * The probe of 2026-12-01 (evals/probes/model-training-2026-12-01/records/rerun3): 512 GiB, colima 9, other VMs 64, so
   * 435 GiB by accounting; the DeepSeek server held 294.5. Read 0.2 s after its stop, 281.7 GiB was measured available;
   * read 1.2 s or more after, 432. Here nothing is wired until the server loads, `heldWiredGiB` while it serves, and
   * `afterStop(ms)` once it has stopped, while macOS takes its pages back.
   */
  interface Machine extends Built {
    /** When each reading was taken, ms. */
    readonly at: () => number[];
    readonly load: () => void;
    readonly stop: () => void;
  }

  function machine(
    heldWiredGiB: number,
    afterStop: (ms: number) => number,
    models?: ReturnType<typeof evictor>,
  ): Machine {
    const reads: number[] = [];
    let loaded = false;
    let stoppedAt: number | undefined;
    const wired = (): number => {
      if (stoppedAt !== undefined) return afterStop(Date.now() - stoppedAt);
      return loaded ? heldWiredGiB : 0;
    };
    const built = build(
      [
        () => {
          reads.push(Date.now());
          // The server's process, the daemon's child, while it serves: its RSS fills the holder's promise.
          const server =
            loaded && stoppedAt === undefined ? [proc(19477, 230 * KIB, 'llama-server', START, DAEMON)] : [];
          return Promise.resolve({ ...reading(server), wiredGiB: wired() });
        },
      ],
      { allocatedGiB: 9, otherVmsGiB: 64, ...(models === undefined ? {} : { models }) },
    );
    return {
      ...built,
      at: () => reads,
      load: () => {
        loaded = true;
      },
      stop: () => {
        stoppedAt = Date.now();
      },
    };
  }

  /** The DeepSeek server admitted, loaded, read once while it serves, then idle; its holder returned. */
  async function serving(m: Machine): Promise<HolderHandle> {
    const admitted = await m.scheduler.admit({ kind: 'model', name: 'deepseek', needGiB: 294.5 });
    if (!admitted.ok) throw new Error(admitted.detail);
    admitted.holder.setProcess(19477, START);
    m.load();
    await m.scheduler.free();
    admitted.holder.inUse(false);
    return admitted.holder;
  }

  /** The server stopped: its exit seen, its holder released; the log cleared. Two readings were taken before. */
  async function heldThenReleased(m: Machine): Promise<void> {
    const holder = await serving(m);
    m.stop();
    holder.release();
    m.logger.entries.splice(0);
  }

  /** Answers `check` once its promise settles, the fake clock advanced by the caller. */
  function pending(m: Machine, what: string, needGiB: number): { readonly answer: () => unknown } {
    let answer: unknown;
    void m.scheduler.check(what, needGiB).then((a) => (answer = a));
    return { answer: () => answer };
  }

  const refusalOf = (what: string, needGiB: number, freeGiB: string): Refusal => ({
    ok: false,
    reason: 'insufficient_resources',
    detail: `insufficient resources: ${what} needs ${String(needGiB)} GiB and ${freeGiB} GiB is free (512 GiB less the system's 4, colima's 9, other colima VMs 64 GiB; ${freeGiB} GiB measured available)`,
  });

  it('waits after a stop: a check that HEAD refused at once with 282 GiB measured is granted when the memory is back 1 s later', async () => {
    const m = machine(230, (ms) => (ms < 1_000 ? 230 : 0));
    await heldThenReleased(m);
    const check = pending(m, 'team model_training', 294.5);
    await vi.advanceTimersByTimeAsync(999);
    expect(check.answer()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(check.answer()).toEqual({ ok: true });
    expect(m.at().slice(2)).toEqual([0, 250, 500, 750, 1_000]);
    expect(m.logger.entries).toEqual([
      {
        level: 'info',
        event: 'resources.settling',
        fields: {
          what: 'team model_training',
          needGiB: 294.5,
          measuredGiB: 282,
          returning: [{ name: 'deepseek', GiB: 294.5 }],
          deadlineMs: 10_000,
        },
      },
      {
        level: 'info',
        event: 'resources.settled',
        fields: { what: 'team model_training', needGiB: 294.5, freeGiB: 435, measuredGiB: 512, waitedMs: 1_000 },
      },
    ]);
  });

  it('refuses a real shortage once the 10,000 ms bound has passed, logged resources.settle_timeout with the figures', async () => {
    const m = machine(230, () => 230);
    await heldThenReleased(m);
    const check = pending(m, 'team model_training', 294.5);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(check.answer()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    const refused = refusalOf('team model_training', 294.5, '282.0');
    expect(check.answer()).toEqual(refused);
    expect(m.at()).toHaveLength(2 + 41);
    expect(m.logger.entries).toEqual([
      {
        level: 'info',
        event: 'resources.settling',
        fields: {
          what: 'team model_training',
          needGiB: 294.5,
          measuredGiB: 282,
          returning: [{ name: 'deepseek', GiB: 294.5 }],
          deadlineMs: 10_000,
        },
      },
      {
        level: 'error',
        event: 'resources.settle_timeout',
        fields: {
          what: 'team model_training',
          needGiB: 294.5,
          freeGiB: 282,
          accountingGiB: 435,
          measuredGiB: 282,
          returning: [{ name: 'deepseek', GiB: 294.5 }],
          waitedMs: 10_000,
          error: new Error(
            'team model_training: 282.0 GiB measured available after 10,000 ms, 294.5 GiB needed; the memory released holders held did not come back',
          ),
        },
      },
      {
        level: 'warn',
        event: 'resources.refused',
        fields: { what: 'team model_training', needGiB: 294.5, freeGiB: 282, detail: refused.detail },
      },
    ]);
  });

  it('stops waiting 1 s after the memory came back and held, short for another reason: settled, not timed out, and refused', async () => {
    // Back to 400 GiB at 0.5 s, 118 of the 294.5; something else holds the rest.
    const m = machine(230, (ms) => (ms < 500 ? 230 : 112));
    await heldThenReleased(m);
    const check = pending(m, 'team big', 420);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(check.answer()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    const refused = refusalOf('team big', 420, '400.0');
    expect(check.answer()).toEqual(refused);
    expect(m.at().slice(2)).toEqual([0, 250, 500, 750, 1_000, 1_250, 1_500]);
    expect(m.logger.entries.slice(1)).toEqual([
      {
        level: 'info',
        event: 'resources.settled',
        fields: { what: 'team big', needGiB: 420, freeGiB: 400, measuredGiB: 400, waitedMs: 1_500 },
      },
      {
        level: 'warn',
        event: 'resources.refused',
        fields: { what: 'team big', needGiB: 420, freeGiB: 400, detail: refused.detail },
      },
    ]);
  });

  it('waits not at all when what is returning could not make it fit', async () => {
    const m = machine(480, () => 480);
    await heldThenReleased(m);
    const refused = refusalOf('team big', 400, '32.0');
    expect(await m.scheduler.check('team big', 400)).toEqual(refused);
    expect(m.at().slice(2)).toEqual([0]);
    expect(m.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'resources.refused',
        fields: { what: 'team big', needGiB: 400, freeGiB: 32, detail: refused.detail },
      },
    ]);
  });

  it('waits not at all when accounting already refuses', async () => {
    const m = machine(230, () => 230);
    await heldThenReleased(m);
    expect(await m.scheduler.check('team big', 440)).toEqual(refusalOf('team big', 440, '282.0'));
    expect(m.at().slice(2)).toEqual([0]);
    expect(m.logger.events()).toEqual(['resources.refused']);
  });

  it('waits not at all for a holder released more than 10,000 ms before, nor when nothing was released', async () => {
    const late = machine(230, () => 230);
    await heldThenReleased(late);
    vi.advanceTimersByTime(10_000);
    expect(await late.scheduler.check('team model_training', 294.5)).toEqual(
      refusalOf('team model_training', 294.5, '282.0'),
    );
    expect(late.at().slice(2)).toEqual([10_000]);
    expect(late.logger.events()).toEqual(['resources.refused']);

    const fresh = machine(230, () => 230);
    fresh.load();
    expect(await fresh.scheduler.check('team model_training', 294.5)).toEqual(
      refusalOf('team model_training', 294.5, '282.0'),
    );
    expect(fresh.at()).toEqual([10_000]);
    expect(fresh.logger.events()).toEqual(['resources.refused']);
  });

  it("waits after an eviction too: the evicted server's memory, back 1 s after its stop, admits the start", async () => {
    const stopped: { stop?: () => void } = {};
    const models = evictor(() => {
      stopped.stop?.();
      return Promise.resolve(true);
    });
    const m = machine(230, (ms) => (ms < 1_000 ? 230 : 0), models);
    stopped.stop = m.stop;
    await serving(m);
    m.logger.entries.splice(0);
    let answer: unknown;
    void m.scheduler.admit({ kind: 'model', name: 'deepseek-next', needGiB: 294.5 }).then((a) => (answer = a));
    await vi.advanceTimersByTimeAsync(999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toMatchObject({ ok: true });
    expect(models.names).toEqual(['deepseek']);
    expect(m.logger.events()).toEqual([
      'resources.evicted',
      'resources.released',
      'resources.settling',
      'resources.settled',
      'resources.admitted',
    ]);
  });
});

describe('the GPU, one job at a time (R12)', () => {
  it('refuses a second GPU job naming the holder, logged; admits a job without the GPU and, once the first is released, the next', async () => {
    const built = build([reading([])]);
    const first = await built.scheduler.admit({
      kind: 'job',
      name: 'job 9f3c2a7b1d4e5f60',
      needGiB: 10,
      gpu: { pack: 'model_training', command: 'train' },
    });
    if (!first.ok) throw new Error(first.detail);
    expect(built.scheduler.snapshot().gpu).toEqual({
      job: '9f3c2a7b1d4e5f60',
      pack: 'model_training',
      command: 'train',
    });
    const detail = 'insufficient resources: the GPU is held by job 9f3c2a7b1d4e5f60 (model_training/train)';
    built.reader.calls = 0;
    expect(
      await built.scheduler.admit({
        kind: 'job',
        name: 'job 0000000000000001',
        needGiB: 1,
        gpu: { pack: 'model_training', command: 'fuse' },
      }),
    ).toEqual({ ok: false, reason: 'insufficient_resources', detail });
    // Refused before any reading: the GPU decides it, not the memory.
    expect(built.reader.calls).toBe(0);
    expect(built.logger.entries.at(-1)).toEqual({
      level: 'warn',
      event: 'resources.refused',
      fields: { what: 'job 0000000000000001', needGiB: 1, freeGiB: null, detail },
    });
    const cpu = await built.scheduler.admit({ kind: 'job', name: 'job 0000000000000002', needGiB: 1 });
    const model = await built.scheduler.admit({ kind: 'model', name: 'm', needGiB: 1 });
    expect([cpu.ok, model.ok]).toEqual([true, true]);
    first.holder.release();
    expect(built.scheduler.snapshot().gpu).toBeNull();
    const next = await built.scheduler.admit({
      kind: 'job',
      name: 'job 0000000000000003',
      needGiB: 1,
      gpu: { pack: 'model_training', command: 'fuse' },
    });
    expect(next.ok).toBe(true);
    expect(built.scheduler.snapshot().gpu).toEqual({
      job: '0000000000000003',
      pack: 'model_training',
      command: 'fuse',
    });
  });

  it('decides the GPU in arrival order: of two GPU jobs sent together, the second is refused', async () => {
    const built = build([reading([]), reading([])]);
    const gpu = { pack: 'p', command: 'c' };
    const [a, b] = await Promise.all([
      built.scheduler.admit({ kind: 'job', name: 'job aaaaaaaaaaaaaaaa', needGiB: 1, gpu }),
      built.scheduler.admit({ kind: 'job', name: 'job bbbbbbbbbbbbbbbb', needGiB: 1, gpu }),
    ]);
    expect([a.ok, b]).toEqual([
      true,
      {
        ok: false,
        reason: 'insufficient_resources',
        detail: 'insufficient resources: the GPU is held by job aaaaaaaaaaaaaaaa (p/c)',
      },
    ]);
  });
});

describe('the memory free beside a job (R21, A16)', () => {
  it('counts each holder at its RSS now in (a), and (b) without the unfilled promises', async () => {
    // 512 less 4 and colima's 64 is 444. A job admitted at 354 whose process holds 300 now, and a model admitted at
    // 41 with no process yet; one foreign process at 20.
    const job = proc(701, 300 * KIB, 'Python', START, DAEMON);
    const foreign = proc(900, 20 * KIB, 'other');
    // The two admissions read an empty machine; the job's reading is the loaded one.
    const loaded = { ...reading([job, foreign]), wiredGiB: 10, anonymousGiB: 330, compressorGiB: 2 };
    const { scheduler } = build([reading([]), reading([]), loaded]);
    const admitted = await scheduler.admit({ kind: 'job', name: 'job 9f3c2a7b1d4e5f60', needGiB: 354 });
    if (!admitted.ok) throw new Error(admitted.detail);
    admitted.holder.setProcess(701, START);
    await scheduler.admit({ kind: 'model', name: 'm', needGiB: 41 });
    expect(await scheduler.freeBeside()).toEqual({
      ok: true,
      // (a): 444 - 300 (the job now) - 0 (the model, no process) - 20 = 124. (b): 512 - 10 - 330 - 2 = 170.
      freeGiB: 124,
      accountingGiB: 124,
      measuredGiB: 170,
      foreign: [{ name: 'other', GiB: 20 }],
    });
    // R2's own figure counts the promises: (a) 444 - 354 - 41 - 20 = 29.
    expect((await scheduler.free()).accountingGiB).toBe(29);
  });

  it('falls by 300 when a foreign process of 300 GiB appears, vm_stat constant; a model admitted beside changes nothing', async () => {
    const job = proc(701, 100 * KIB, 'Python', START, DAEMON);
    const quiet = { ...reading([job]), anonymousGiB: 100 };
    const loud = { ...reading([job, proc(900, 300 * KIB, 'llama-server')]), anonymousGiB: 100 };
    const { scheduler } = build([reading([]), quiet, reading([]), quiet, loud]);
    const admitted = await scheduler.admit({ kind: 'job', name: 'job 9f3c2a7b1d4e5f60', needGiB: 120 });
    if (!admitted.ok) throw new Error(admitted.detail);
    admitted.holder.setProcess(701, START);
    // (a) 444 - 100 = 344; (b) 512 - 100 = 412.
    expect(await scheduler.freeBeside()).toMatchObject({ freeGiB: 344, accountingGiB: 344, measuredGiB: 412 });
    await scheduler.admit({ kind: 'model', name: 'm', needGiB: 41 });
    expect(await scheduler.freeBeside()).toMatchObject({ freeGiB: 344 });
    expect(await scheduler.freeBeside()).toMatchObject({
      freeGiB: 44,
      accountingGiB: 44,
      foreign: [{ name: 'llama-server', GiB: 300 }],
    });
  });

  it('answers a reading that fails as the unreadable memory, naming why', async () => {
    const { scheduler } = build([() => Promise.reject(new Error('vm_stat timed out'))]);
    expect(await scheduler.freeBeside()).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail: "insufficient resources: the machine's memory could not be read (vm_stat timed out)",
    });
  });
});
