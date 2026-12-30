// What the scheduler shows of the machine (docs/plans/archive/resource-scheduler.md R33, R34; A22's view and canary halves):
// `asha --resources`' text for the build notes' fixture, character for character, and a foreign process's title and
// arguments, which the reader never asks for, in no log line and no view. That every event the plan's build notes list
// is emitted, with its fields at its level, reads the plan's text: the internal tests/unit/resources-inspect-plan.test.ts.

import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandResult, CommandRunner } from '../../src/daemon/process/index.js';
import { SystemMemoryReader, parseVmStat, type MemoryReading } from '../../src/daemon/resources/reader.js';
import { Scheduler, formatResources, viewJobs } from '../../src/daemon/resources/scheduler.js';
import { parseJobRecord, type JobRecord } from '../../src/daemon/jobs/record.js';
import { JobRunner, psIdentity } from '../../src/daemon/jobs/runner.js';
import { JobStore } from '../../src/daemon/jobs/store.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { Routes } from '../../src/shared/protocol.js';
import { serverHarness } from '../helpers/server-harness.js';
import { TenantMatcher } from '../../src/daemon/resources/tenants.js';
import { FakeLauncher, FakeRunner, RecordingLogger, ok } from '../helpers/fakes.js';

const KIB = 1_048_576;
const DAEMON = 500;
const START = 'Wed Nov 25 17:06:02 2026';
const VM_STAT = readFileSync(
  join(
    import.meta.dirname,
    '..',
    'fixtures',
    'probes',
    'resource-scheduler-2026-11-25',
    'records',
    'studio-vm_stat-0024Z.txt',
  ),
  'utf8',
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** The build notes' fixture: the 00:24Z vm_stat, an idle model at 41.0, a job at 62.0, the tenant at 25.1 and 1.1 foreign. */
function fixture(): MemoryReading {
  const pages = parseVmStat(VM_STAT);
  const gib = (n: number): number => (n * pages.pageBytes) / 1_073_741_824;
  return {
    at: 0,
    totalGiB: 512,
    pageBytes: pages.pageBytes,
    wiredGiB: gib(pages.wired),
    anonymousGiB: gib(pages.anonymous),
    compressorGiB: gib(pages.compressor),
    processes: [
      { pid: 701, ppid: DAEMON, rssGiB: 41, startedAt: START, ucomm: 'llama-server' },
      { pid: 702, ppid: DAEMON, rssGiB: 62, startedAt: START, ucomm: 'Python' },
      { pid: 4_242, ppid: 1, rssGiB: 26_319_258 / KIB, startedAt: START, ucomm: 'llama-server' },
      { pid: 1_078, ppid: 1, rssGiB: 1_153_434 / KIB, startedAt: START, ucomm: 'com.apple.Virtua' },
    ],
  };
}

const EXPECTED = `free 22.8 GiB (accounting 22.8, measured 141.5)
  machine 512 GiB, the system's 4, colima 64, other colima VMs 0
  holders
    model qwen3.8-27b-q8_0 41.0 GiB idle
    job 9f3c2a7b1d4e5f60 354.0 GiB in use
  foreign
    owner-deepseek 25.1 GiB
    com.apple.Virtua 1.1 GiB
  measured: wired 44.1, anonymous 33.8, compressor 0.4
gpu job 9f3c2a7b1d4e5f60 (model_training/train)
jobs
  9f3c2a7b1d4e5f60 training train running attempt 1 step 40 of 150
`;

describe('asha --resources (R33, A22)', () => {
  it("prints the build notes' example character for character", async () => {
    const logger = new RecordingLogger();
    const runner = new FakeRunner().on('lsof -a -p 4242', ok('p4242\nftxt\nn/opt/ds/bin/llama-server\n'));
    const scheduler = new Scheduler({
      reader: { read: () => Promise.resolve(fixture()), readManaged: () => Promise.resolve(fixture()) },
      vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.resolve(new Set()) },
      vmAllocations: () => Promise.resolve({ allocatedGiB: 64, otherVmsGiB: 0 }),
      tenants: () => Promise.resolve([{ name: 'owner-deepseek', path: '/opt/ds/bin/llama-server', claimGiB: 25 }]),
      tenantMatcher: new TenantMatcher(runner, logger),
      evictors: { model: { evict: () => Promise.resolve(true) }, environment: { evict: () => Promise.resolve(true) } },
      daemonPid: DAEMON,
      now: () => 0,
      logger,
    });
    const model = await scheduler.admit({ kind: 'model', name: 'qwen3.8-27b-q8_0', needGiB: 41 });
    const job = await scheduler.admit({ kind: 'job', name: 'job 9f3c2a7b1d4e5f60', needGiB: 354 });
    if (!model.ok || !job.ok) throw new Error('not admitted');
    model.holder.setProcess(701, START);
    model.holder.inUse(false);
    job.holder.setProcess(702, START);
    await scheduler.free();
    const view = {
      ...scheduler.snapshot(),
      gpu: { job: '9f3c2a7b1d4e5f60', pack: 'model_training', command: 'train' },
      jobs: [
        {
          id: '9f3c2a7b1d4e5f60',
          channel: 'training',
          command: 'train',
          state: 'running',
          attempt: 1,
          progress: { step: 40, of: 150 },
        },
      ],
    };
    expect(formatResources(view)).toBe(EXPECTED);
  });

  it('prints `gpu free`, each empty list as `none`, and a job with no progress without it', () => {
    expect(
      formatResources({
        free: null,
        gpu: null,
        jobs: [{ id: 'a1', channel: 'c', command: 'x', state: 'starting', attempt: 2, progress: null }],
      }),
    ).toBe('free: no reading yet\ngpu free\njobs\n  a1 c x starting attempt 2\n');
    const empty = formatResources({
      free: {
        freeGiB: 1,
        accountingGiB: 1,
        measuredGiB: 2,
        terms: {
          machineGiB: 16,
          systemGiB: 4,
          colimaGiB: 11,
          otherVmsGiB: 0,
          holders: [],
          foreign: [],
          wiredGiB: 1,
          anonymousGiB: 1,
          compressorGiB: 0,
        },
      },
      gpu: null,
      jobs: [],
    });
    expect(empty).toBe(
      `free 1.0 GiB (accounting 1.0, measured 2.0)
  machine 16 GiB, the system's 4, colima 11, other colima VMs 0
  holders
    none
  foreign
    none
  measured: wired 1.0, anonymous 1.0, compressor 0.0
gpu free
jobs
  none
`,
    );
  });
});

/**
 * A `ps` that prints whatever columns `-o` asks for, from a table whose one foreign process has the canary in its own
 * title (`comm`) and its arguments (`args`, `command`): a reader that asked for either would carry the canary.
 */
class TitledPs implements CommandRunner {
  static readonly CANARY = 'CANARY-7f3a91';
  private readonly table = [
    {
      pid: '4242',
      ppid: '1',
      rss: String(300 * KIB),
      lstart: START,
      ucomm: 'sleep',
      comm: `x ${TitledPs.CANARY}`,
      args: `/bin/sleep --token=${TitledPs.CANARY}`,
    },
  ];
  run(command: string, args: readonly string[]): Promise<CommandResult> {
    if (command === 'vm_stat') return Promise.resolve(ok(VM_STAT));
    if (command !== 'ps') return Promise.resolve(ok(''));
    const columns = (args[args.indexOf('-o') + 1] ?? '').split(',').map((c) => c.replace(/=$/, ''));
    const value = (row: (typeof this.table)[number], column: string): string =>
      column === 'command' ? row.args : ((row as Record<string, string>)[column] ?? '');
    return Promise.resolve(ok(this.table.map((row) => columns.map((c) => value(row, c)).join(' ')).join('\n')));
  }
  stream(): never {
    throw new Error('not streamed');
  }
}

describe("a foreign process's title and arguments (R33, R34; A22's canary)", () => {
  it('reach no log line, no refusal and no view', async () => {
    const logger = new RecordingLogger();
    const runner = new TitledPs();
    const scheduler = new Scheduler({
      reader: new SystemMemoryReader({ runner, hwMemsizeBytes: () => 512 * 1_073_741_824, now: () => 0, logger }),
      vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.resolve(new Set()) },
      vmAllocations: () => Promise.resolve({ allocatedGiB: 64, otherVmsGiB: 0 }),
      tenants: () => Promise.resolve([{ name: 'sleeper', path: '/bin/sleep', claimGiB: 1 }]),
      tenantMatcher: new TenantMatcher(new FakeRunner().on('lsof', ok('p4242\nftxt\nn/usr/bin/sleep\n')), logger),
      evictors: { model: { evict: () => Promise.resolve(true) }, environment: { evict: () => Promise.resolve(true) } },
      daemonPid: DAEMON,
      now: () => 0,
      logger,
    });
    const refused = await scheduler.admit({ kind: 'model', name: 'm', needGiB: 400 });
    expect(refused.ok).toBe(false);
    // GET /v1/resources answers what the composition root composes (compose.ts: the snapshot, with the store's jobs),
    // here served by the daemon's real server (the review of 6db51e04, R1-SEM-002).
    const h = await serverHarness(
      {},
      { resources: () => Promise.resolve({ ...scheduler.snapshot(), jobs: viewJobs([]) }) },
    );
    let route: string;
    try {
      const answer = await h.request(Routes.resources, { method: 'GET' });
      expect(answer.status).toBe(200);
      route = await answer.text();
    } finally {
      await h.close();
    }
    expect(route).toContain('"name":"sleep"');
    const said = JSON.stringify([
      logger.entries,
      h.logger.entries,
      refused,
      route,
      scheduler.snapshot(),
      formatResources(scheduler.snapshot()),
    ]);
    expect(said).toContain('sleep 300.0 GiB');
    expect(said).not.toContain(TitledPs.CANARY);
  });

  it("reach no log line and no record through the start's sweep, which reads a process's arguments (R26)", async () => {
    vi.useRealTimers();
    const home = await mkdtemp(join(tmpdir(), 'asha-inspect-sweep-'));
    try {
      const logger = new RecordingLogger();
      const store = new JobStore({ home, logger });
      const left = (id: string, pid: number): JobRecord =>
        parseJobRecord(
          'job.json',
          JSON.stringify({
            schema: 1,
            id,
            channel: 'training',
            module: 'model_training',
            env: 'train',
            command: 'train',
            startedBy: { recipe: 'director', handle: 'director-1' },
            argumentsSha256: 'a'.repeat(64),
            peakGiB: 330,
            gpu: true,
            floorGiB: 24,
            timeoutMs: 64_800_000,
            attempt: 1,
            daemon: 'd-0',
            pid,
            pidStartedAt: START,
            state: 'running',
            stopAsked: null,
            startedAt: '2026-11-25T23:40:00.000Z',
            endedAt: null,
            progress: null,
            result: null,
            failure: null,
            outputs: null,
            discarded: false,
          }),
        );
      const matched = '9f3c2a7b1d4e5f60';
      const other = 'aaaaaaaaaaaaaaaa';
      await store.write(left(matched, 41_234));
      await store.write(left(other, 41_235));
      // Both processes' arguments carry the canary: the one the sweep stops, and one whose arguments name no job.
      const ps = new FakeRunner()
        .on('ps -o lstart= -p 41234', ok(`${START}\n`))
        .on('ps -o args= -p 41234', ok(`/b/Python -I -B job.py --job ${matched} --token=${TitledPs.CANARY}\n`))
        .on('ps -o lstart= -p 41235', ok(`${START}\n`))
        .on('ps -o args= -p 41235', ok(`/bin/sleep 300 --token=${TitledPs.CANARY}\n`));
      const signals: number[] = [];
      const runner = new JobRunner({
        launcher: new FakeLauncher(),
        store,
        scheduler: {
          admit: () => Promise.reject(new Error('the sweep admits nothing')),
          freeBeside: () => Promise.reject(new Error('the sweep reads no figure')),
        },
        verify: () => Promise.resolve(),
        renderEntitlements: () => Promise.resolve('<plist/>'),
        freeBytes: () => Promise.resolve(0),
        startedAtOf: () => Promise.resolve(START),
        redactTail: (text) => text,
        servedRunFile: () => undefined,
        identify: psIdentity(ps),
        orphans: {
          signal: (pid) => {
            signals.push(pid);
          },
          isAlive: () => false,
          sleep: () => Promise.resolve(),
          now: () => 0,
        },
        logsDir: join(home, 'logs'),
        daemonId: 'd-1',
        now: () => 0,
        logger,
      });
      await runner.sweep();
      expect(signals).toEqual([41_234]);
      expect(logger.entries.map((e) => e.event).toSorted(byCodeUnit)).toEqual([
        'job.interrupted_found',
        'job.interrupted_found',
        'job.orphan_stopped',
        'job.state',
        'job.state',
      ]);
      const records = await Promise.all(
        (await readdir(join(home, 'jobs', 'training'))).map((id) =>
          readFile(join(home, 'jobs', 'training', id, 'job.json'), 'utf8'),
        ),
      );
      expect(records.map((text) => parseJobRecord('job.json', text).state)).toEqual(['interrupted', 'interrupted']);
      expect(JSON.stringify([logger.entries, records])).not.toContain(TitledPs.CANARY);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("the view's jobs (R33)", () => {
  it('lists each job not discarded, its id, channel, command, state, attempt and progress, in the order given', () => {
    const base = { channel: 'training', command: 'train', attempt: 2, discarded: false };
    const records = [
      {
        ...base,
        id: 'aaaaaaaaaaaaaaaa',
        state: 'running',
        progress: { step: 4, of: 9, at: '2026-11-26T10:00:00.000Z' },
      },
      { ...base, id: 'bbbbbbbbbbbbbbbb', state: 'succeeded', progress: null, discarded: true },
      { ...base, id: 'cccccccccccccccc', state: 'failed', progress: null },
    ] as unknown as JobRecord[];
    expect(viewJobs(records)).toEqual([
      {
        id: 'aaaaaaaaaaaaaaaa',
        channel: 'training',
        command: 'train',
        state: 'running',
        attempt: 2,
        progress: { step: 4, of: 9 },
      },
      { id: 'cccccccccccccccc', channel: 'training', command: 'train', state: 'failed', attempt: 2, progress: null },
    ]);
  });
});
