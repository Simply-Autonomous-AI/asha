// asha signals only what it started (docs/plans/archive/resource-scheduler.md R5, A5; Enforcement's second row): across every
// scheduler and job-runner test scenario, each signal goes to a process the launcher returned, or to the one process
// the start's sweep matched by a record's pid, its start time and `--job <id>`; the sweep leaves a process alone that
// matches on fewer; and under src/daemon/resources/ and src/daemon/jobs/ a `kill(` is made only by the function that
// takes a LaunchedProcess, and the sweep's own signal only by the sweep.

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseJobRecord, type JobRecord } from '../../src/daemon/jobs/record.js';
import { JobRunner } from '../../src/daemon/jobs/runner.js';
import { JobStore } from '../../src/daemon/jobs/store.js';
import { FakeLauncher, RecordingLogger } from '../helpers/fakes.js';
import { LEDGER_RUN_MS, planLedger } from '../helpers/plan-ledger-run.js';
import type { LedgerLine } from '../helpers/plan-ledger.js';
import { machineScheduler } from '../helpers/scheduler.js';

/** This test's bound over the child's: the ledger's reading after it. */
const LEDGER_MARGIN_MS = 10_000;
const REPO = resolve(import.meta.dirname, '..', '..');
/**
 * The scheduler's and the job runner's own unit tests: every scenario of theirs that could signal. The scheduler's own
 * file holds fake evictors that signal nothing; its real evictions — a model unloaded now, stopped at a failed start —
 * run through the model server's (the review of 6db51e04, R1-SEM-001), and its refusals beside a chat call through the
 * gateway's.
 */
const SCENARIOS = [
  'tests/unit/resources-scheduler.test.ts',
  'tests/unit/model-server.test.ts',
  'tests/unit/model-gateway.test.ts',
  'tests/unit/jobs.test.ts',
  'tests/unit/job-service.test.ts',
  'tests/unit/jobs-seal.test.ts',
];
/** The files whose scenarios must each have signalled, so neither area's check is met by the other's alone. */
const SIGNALLING = ['tests/unit/model-server.test.ts', 'tests/unit/jobs.test.ts'];

describe('every signal of every scheduler and job-runner scenario (R5, A5)', () => {
  it(
    "goes to a process the launcher returned, or to the sweep's one match; no test process is signalled",
    async () => {
      const ledger = await planLedger(SCENARIOS);
      const of = <K extends LedgerLine['k']>(k: K): Extract<LedgerLine, { k: K }>[] =>
        ledger.filter((line): line is Extract<LedgerLine, { k: K }> => line.k === k);
      const launched = new Map<string, Set<number | null>>();
      of('launched').forEach((line) => {
        launched.set(line.at, (launched.get(line.at) ?? new Set()).add(line.pid));
      });
      const kills = of('kill');
      const sweeps = of('sweep-signal');
      // The ledger saw the scenarios that signal, in each area: the scheduler's evictions through the model server, the
      // runner's stops, and the sweep's orphans.
      expect([...SIGNALLING.map((file) => kills.some((kill) => kill.at.includes(file))), sweeps.length > 0]).toEqual([
        true,
        true,
        true,
      ]);
      expect(kills.filter((kill) => kill.pid === null || launched.get(kill.at)?.has(kill.pid) !== true)).toEqual([]);
      expect(sweeps.filter((signal) => !signal.match)).toEqual([]);
      // A real signal to a real pid: none, whatever its signal (0 asks only whether a pid is alive).
      expect(of('process.kill').filter((call) => call.signal !== '0')).toEqual([]);
    },
    LEDGER_RUN_MS + LEDGER_MARGIN_MS,
  );
});

describe("the sweep's match (R5, R26)", () => {
  const ID = '9f3c2a7b1d4e5f60';
  const STARTED_AT = 'Wed Nov 25 17:06:02 2026';
  /** The record's pid, an earlier daemon's job. */
  const PID = 41_234;
  /** The build notes' record, left `running` by daemon d-0. */
  const RECORD_JSON = `{"schema": 1, "id": "${ID}", "channel": "training", "module": "model_training", "env": "train",
    "command": "train", "startedBy": {"recipe": "director", "handle": "director-1"},
    "argumentsSha256": "${'a'.repeat(64)}", "peakGiB": 330.0, "gpu": true, "floorGiB": 24, "timeoutMs": 64800000,
    "attempt": 1, "daemon": "d-0", "pid": ${String(PID)}, "pidStartedAt": "${STARTED_AT}", "state": "running",
    "stopAsked": null, "startedAt": "2026-11-25T23:40:00.000Z", "endedAt": null, "progress": null, "result": null,
    "failure": null, "outputs": null, "discarded": false}`;
  const args = (id: string): string =>
    `/models/python-abc/Python-k.app/Python -I -B /packs/job.py --job ${id} --command train --dir /x --attempt 1`;
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'asha-signals-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  /** The pids the sweep signalled, given one record left `running` at pid 41234 and `ps`'s answer for that pid. */
  async function signalled(identity: { readonly startedAt: string; readonly args: string }): Promise<number[]> {
    const logger = new RecordingLogger();
    const store = new JobStore({ home, logger });
    const record: JobRecord = parseJobRecord('job.json', RECORD_JSON);
    await store.write(record);
    const signals: number[] = [];
    const real = machineScheduler();
    const runner = new JobRunner({
      launcher: new FakeLauncher(),
      store,
      scheduler: real.scheduler,
      verify: () => Promise.resolve(),
      renderEntitlements: () => Promise.resolve('<plist/>'),
      freeBytes: () => Promise.resolve(0),
      startedAtOf: () => Promise.resolve(STARTED_AT),
      redactTail: (text) => text,
      servedRunFile: () => undefined,
      identify: (pid) => Promise.resolve(pid === PID ? identity : undefined),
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
    try {
      await runner.sweep();
    } finally {
      await real.scheduler.stop();
    }
    expect((await store.read('training', ID))?.state).toBe('interrupted');
    return signals;
  }

  it("signals the process with the record's pid, its start time and arguments naming --job <id>", async () => {
    expect(await signalled({ startedAt: STARTED_AT, args: args(ID) })).toEqual([PID]);
  });

  it('leaves alone a process with the pid and another start time', async () => {
    expect(await signalled({ startedAt: 'Thu Nov 26 09:00:00 2026', args: args(ID) })).toEqual([]);
  });

  it('leaves alone a process with the pid and the start time whose arguments do not name the job', async () => {
    expect(await signalled({ startedAt: STARTED_AT, args: args('aaaaaaaaaaaaaaaa') })).toEqual([]);
    expect(await signalled({ startedAt: STARTED_AT, args: `/bin/sleep 300 --job-${ID}` })).toEqual([]);
  });
});

/** Each call in `file` whose callee is named `name` (`kill(…)`, `x.kill(…)`), with the function or method around it. */
function callsOf(file: string, text: string, name: string): { readonly file: string; readonly within: string }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: { file: string; within: string }[] = [];
  const named = (node: ts.Node): string => {
    const around = (n: ts.Node | undefined): string => {
      if (n === undefined) return '(module)';
      if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name !== undefined)
        return n.name.getText(source);
      return around(n.parent);
    };
    return around(node.parent);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const property = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
      const calleeName = ts.isIdentifier(callee) ? callee.text : property;
      if (calleeName === name) found.push({ file, within: named(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("the source (R5, Enforcement's second row)", () => {
  it("kill( appears only in signalLaunched, which takes a LaunchedProcess; the orphans' signal only in the sweep", async () => {
    const dirs = ['src/daemon/resources', 'src/daemon/jobs'];
    const files = (
      await Promise.all(
        dirs.map(async (dir) =>
          (await readdir(join(REPO, dir))).filter((f) => f.endsWith('.ts')).map((f) => `${dir}/${f}`),
        ),
      )
    ).flat();
    const texts = await Promise.all(files.map(async (f) => [f, await readFile(join(REPO, f), 'utf8')] as const));
    const kills = texts.flatMap(([f, text]) => callsOf(f, text, 'kill'));
    const signals = texts.flatMap(([f, text]) => callsOf(f, text, 'signal'));
    const sweeps = texts.flatMap(([f, text]) => callsOf(f, text, 'stopOrphan'));
    expect(kills).toEqual([{ file: 'src/daemon/jobs/runner.ts', within: 'signalLaunched' }]);
    expect(signals).toEqual([{ file: 'src/daemon/jobs/runner.ts', within: 'stopOrphan' }]);
    expect(sweeps).toEqual([{ file: 'src/daemon/jobs/runner.ts', within: 'sweep' }]);
    const runner = texts.find(([f]) => f === 'src/daemon/jobs/runner.ts')?.[1] ?? '';
    expect(runner).toContain('function signalLaunched(process: LaunchedProcess, signal: NodeJS.Signals): void {');
  });
});
