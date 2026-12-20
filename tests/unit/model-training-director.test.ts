// The director's job-calling half (docs/plans/archive/model-training-team.md R3, R3b, R4, R5, R6, R7; A2, A7, A9 and A24's
// job lines), against a fake job client that answers as resource-scheduler's JobService does (R24, R25, R30) and a
// fake clock. No container, no daemon.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  directorBoundMs,
  discardsOf,
  labNumbers,
  parseStrategist,
  readingPosts,
  verifyChange,
  verifySweep,
  MAX_WAIT_MS,
  measurementOf,
  messageTurn,
  reentryOf,
  runBlock,
  type BlockRun,
  type JobClient,
  type JobRefusal,
  type JobView,
  type StartAnswer,
} from '../../images/model-training-director/src/director.js';
import {
  argumentsOf,
  BLOCK_ARGUMENTS,
  type ArgumentValue,
} from '../../images/model-training-director/src/arguments.js';
import { consultStep, type ConsultTry, type FormRead } from '../../images/model-training-director/src/consults.js';
import { bestIteration, parentOf } from '../../images/model-training-director/src/stall.js';
import { rowsFault, type Block } from '../../images/model-training-director/src/blocks.js';
import {
  blockFailedLine,
  endedWith,
  parseLedger,
  resultLineFault,
  type FrozenEvent,
  type JobEvent,
  type LedgerEvent,
  type PreregistrationEvent,
  type ObjectiveEvent,
} from '../../images/model-training-director/src/ledger.js';
import { parseAnalyst, verdictOf } from '../../images/model-training-director/src/analyst.js';
import { NO_CEILING, renderReport } from '../../images/model-training-director/src/report.js';
import {
  frozenSets,
  fusedRecheckSets,
  inForceOf,
  iterationStartFault,
  meets,
  objectivesAfterUpdate,
  readingsAt,
  releaseNumbers,
  verdictSplit,
  type UpdatedObjective,
} from '../../images/model-training-director/src/sets.js';
import { gapStep } from '../../images/model-training-director/src/gaps.js';
import { parseSpec, type Compare, type Spec } from '../../images/model-training-director/src/spec.js';
import { tooEasy } from '../../images/model-training-director/src/baseline.js';
import {
  iterationStep,
  NEXT,
  SPEC_TARGET,
  strategistAsk,
  tagOf,
  Turns,
  type RunFacts,
  type TurnInput,
  type TurnPorts,
} from '../../images/model-training-director/src/turns.js';
import type { JobRecord } from '../../src/daemon/jobs/record.js';
import { publicJob } from '../../src/daemon/jobs/runner.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { defectPositions, scorePositions } from '../helpers/model-training-turns.js';

/** The defect-hunter's `NONE` for iteration `n`, its turn over (R7, Answered 72). */
const huntedNone = (n: number): LedgerEvent => ({
  event: 'hunt',
  at: '2026-11-26T10:00:00.000Z',
  iteration: n,
  step: 'lab',
  script: null,
  block: null,
  on: null,
  job: null,
});

const T0 = Date.parse('2026-11-26T10:00:00.000Z');
/** The ledger but its `started` lines (R4), which model-training-resume.test.ts asserts: each job's start. */
const kept = (events: readonly LedgerEvent[]): readonly LedgerEvent[] => events.filter((e) => e.event !== 'started');

/** One job the fake runs: it ends `end` (with `failure`, `result`) once the clock reaches `endsAt`. */
interface Planned {
  readonly end: JobView['state'];
  readonly afterMs: number;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly reason?: string;
}

/** A job client whose jobs end as planned, in the order they are started, and whose waits move the clock. */
class FakeJobs implements JobClient {
  now = T0;
  readonly calls: string[] = [];
  private readonly jobs = new Map<string, { view: JobView; endsAt: number; plan: Planned }>();
  private started = 0;
  constructor(
    private readonly plans: readonly (Planned | JobRefusal)[],
    private readonly waitAnswer?: JobRefusal,
  ) {}
  readonly clock = (): number => this.now;

  start(body: Parameters<JobClient['start']>[0]): Promise<StartAnswer> {
    this.calls.push(
      body.resume === undefined ? `start ${body.command}` : `start ${body.command} resume ${body.resume}`,
    );
    const plan = this.plans[this.started];
    this.started += 1;
    if (plan === undefined) throw new Error('FakeJobs: no job planned');
    if ('ok' in plan) return Promise.resolve(plan);
    const id = String(this.started).padStart(2, '0') + '0'.repeat(14);
    this.jobs.set(id, {
      view: view(id, body.command, 'starting', this.now),
      endsAt: this.now + plan.afterMs,
      plan,
    });
    return Promise.resolve({ ok: true, job: id, state: 'starting' });
  }
  status(id: string): Promise<JobView | JobRefusal> {
    this.calls.push(`status ${id}`);
    return Promise.resolve(this.viewOf(id));
  }
  wait(id: string, waitMs: number): Promise<JobView | JobRefusal> {
    this.calls.push(`wait ${id} ${String(waitMs)}`);
    if (this.waitAnswer !== undefined) return Promise.resolve(this.waitAnswer);
    const job = this.jobs.get(id);
    if (job === undefined) throw new Error(`FakeJobs: no job ${id}`);
    this.now = job.view.endedAt === null ? Math.min(this.now + waitMs, Math.max(this.now, job.endsAt)) : this.now;
    return Promise.resolve(this.viewOf(id));
  }
  cancel(id: string): Promise<JobView | JobRefusal> {
    this.calls.push(`cancel ${id}`);
    const job = this.jobs.get(id);
    if (job === undefined) throw new Error(`FakeJobs: no job ${id}`);
    job.view = { ...job.view, state: 'cancelled', endedAt: new Date(this.now).toISOString() };
    return Promise.resolve(job.view);
  }
  collect(id: string): Promise<{ readonly ok: true; readonly paths: readonly string[] } | JobRefusal> {
    this.calls.push(`collect ${id}`);
    return Promise.resolve({ ok: true, paths: [] });
  }
  discard(id: string): Promise<{ readonly ok: true } | JobRefusal> {
    this.calls.push(`discard ${id}`);
    return Promise.resolve({ ok: true });
  }

  private viewOf(id: string): JobView {
    const job = this.jobs.get(id);
    if (job === undefined) throw new Error(`FakeJobs: no job ${id}`);
    if (job.view.endedAt === null && this.now >= job.endsAt) {
      const { plan } = job;
      job.view = {
        ...job.view,
        state: plan.end,
        endedAt: new Date(this.now).toISOString(),
        result: plan.end === 'succeeded' ? (plan.result ?? { numbers: {} }) : null,
        failure: plan.end === 'succeeded' ? null : failureOf(plan.reason, plan.end),
        outputs: plan.end === 'succeeded' ? [{ path: 'result.json', size: 2, sha256: 'a'.repeat(64) }] : null,
      };
    } else if (job.view.endedAt === null) job.view = { ...job.view, state: 'running' };
    return job.view;
  }
}

/**
 * A failed job's failure as the daemon records an exit (src/daemon/jobs/runner.ts): the block's message the last line of
 * its output's tail, the reason the exit alone; with no message, an empty tail and the end as the reason.
 */
function failureOf(message: string | undefined, end: string): NonNullable<JobView['failure']> {
  if (message === undefined) return { exitCode: 1, signal: null, stderrTail: '', reason: end };
  return {
    exitCode: 1,
    signal: null,
    stderrTail: `twin: a block's progress line\n${message}\n`,
    reason: 'exited with code 1, signal null',
  };
}

function view(id: string, command: string, state: JobView['state'], at: number): JobView {
  return {
    id,
    module: 'model_training',
    command,
    state,
    attempt: 1,
    progress: null,
    startedAt: new Date(at).toISOString(),
    endedAt: null,
    result: null,
    failure: null,
    outputs: null,
    discarded: false,
  };
}

const BASE = 'ministral-3-8b-instruct-2512-bf16';
const JOB_X = '0123456789abcdef';
/** Arguments each block's fixtures start it with, each fitting its declaration (Answered 50), checked by runBlock. */
const VALID: Readonly<Partial<Record<Block, Readonly<Record<string, ArgumentValue>>>>> = {
  train: { base: BASE, set: JOB_X, recipe: '/channel/recipe.json' },
  fuse: { base: BASE, adapter: JOB_X },
  parity: { base: BASE },
  leak: { set: JOB_X, frozen: ['fedcba9876543210'] },
  'validate-evals': {
    spec: '/roots/job/spec.json',
    set: 'select',
    version: 0,
    base: BASE,
    dropped: 'space:eval/d.jsonl',
  },
};
const runOf = (block: Block, over: Partial<BlockRun> = {}): BlockRun => ({
  block,
  module: 'model_training',
  arguments: VALID[block] ?? {},
  profiles: [BASE],
  resumable: true,
  boundMs: null,
  ...over,
});
const TRAIN: BlockRun = runOf('train');
const HOUR = 3_600_000;

describe('model training director: a job view is the jobs route answer (R24)', () => {
  it('takes the twelve public fields JobService answers', () => {
    const record: JobRecord = {
      schema: 1,
      id: '9f3c2a7b1d4e5f60',
      channel: 'training',
      module: 'model_training',
      env: 'train',
      command: 'train',
      startedBy: { recipe: 'director', handle: 'director-1' },
      argumentsSha256: 'c'.repeat(64),
      peakGiB: 330,
      gpu: true,
      floorGiB: 24,
      timeoutMs: 600_000,
      attempt: 1,
      daemon: 'd-1',
      pid: 41_234,
      pidStartedAt: 'Thu Nov 26 10:00:00 2026',
      state: 'succeeded',
      stopAsked: null,
      startedAt: '2026-11-26T10:00:00.000Z',
      endedAt: '2026-11-26T11:00:00.000Z',
      progress: null,
      result: { numbers: { 'tool-gate.score': 80.82 } },
      failure: null,
      outputs: [{ path: 'result.json', size: 40, sha256: 'b'.repeat(64) }],
      discarded: false,
    };
    const answered: JobView = publicJob(record);
    expect(Object.keys(answered)).toEqual([
      'id',
      'module',
      'command',
      'state',
      'attempt',
      'progress',
      'startedAt',
      'endedAt',
      'result',
      'failure',
      'outputs',
      'discarded',
    ]);
  });
});

describe('model training director: a result is a measurement only from a fixed block (A2)', () => {
  const succeeded: JobView = {
    ...view('9f3c2a7b1d4e5f60', 'score', 'succeeded', T0),
    endedAt: '2026-11-26T10:10:00.000Z',
    result: { numbers: { 'tool-gate.score': 80.82 }, sha256: 'f'.repeat(64) },
    outputs: [
      { path: 'result.json', size: 60, sha256: 'b'.repeat(64) },
      { path: 'transcripts.jsonl', size: 9000, sha256: 'c'.repeat(64) },
    ],
  };
  const ctx = { started: new Set(['9f3c2a7b1d4e5f60']), labCommands: new Set(['lab']) };

  it('takes the numbers of a succeeded job the director started, and its digests from its outputs alone', () => {
    expect(measurementOf(succeeded, ctx)).toEqual({
      ok: true,
      numbers: { 'tool-gate.score': 80.82 },
      digests: { 'result.json': 'b'.repeat(64), 'transcripts.jsonl': 'c'.repeat(64) },
    });
  });

  it.each(['starting', 'running', 'failed', 'timed_out', 'stopped_low_memory', 'cancelled', 'interrupted'] as const)(
    'refuses the result of a job that is %s, naming the job',
    (state) => {
      expect(measurementOf({ ...succeeded, state }, ctx)).toEqual({
        ok: false,
        refusal: `job 9f3c2a7b1d4e5f60 is ${state}, not succeeded: not a measurement`,
      });
    },
  );

  it('refuses a lab job, naming the job', () => {
    expect(measurementOf({ ...succeeded, command: 'lab' }, ctx)).toEqual({
      ok: false,
      refusal: 'job 9f3c2a7b1d4e5f60 is a lab job: not a measurement',
    });
  });

  it('refuses a job the director did not start, naming the job', () => {
    expect(measurementOf(succeeded, { ...ctx, started: new Set<string>() })).toEqual({
      ok: false,
      refusal: 'job 9f3c2a7b1d4e5f60 was not started by the director: not a measurement',
    });
  });

  it.each([
    ['no numbers', { block: 'score' }],
    ['a string number', { numbers: { 'tool-gate.score': '80.82' } }],
    ['an infinite number', { numbers: { 'tool-gate.score': Infinity } }],
  ])('refuses a result with %s', (_, result) => {
    expect(measurementOf({ ...succeeded, result }, ctx)).toEqual({
      ok: false,
      refusal: 'job 9f3c2a7b1d4e5f60 holds no numbers object of finite numbers: not a measurement',
    });
  });

  it('refuses a succeeded job with no sealed outputs', () => {
    expect(measurementOf({ ...succeeded, outputs: null }, ctx)).toEqual({
      ok: false,
      refusal: 'job 9f3c2a7b1d4e5f60 has no sealed outputs: not a measurement',
    });
  });
});

describe('model training director: a lab result (R7, A2)', () => {
  const lab = (result: Readonly<Record<string, unknown>>): JobView => ({
    ...view('0123456789abcdef', 'lab', 'succeeded', T0),
    result,
  });
  const many = (n: number): Record<string, number> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${String(i).padStart(3, '0')}`, i]));

  it('passes the keys m001 to m256 with finite numbers', () => {
    const numbers = Object.fromEntries(
      Array.from({ length: 256 }, (_, i) => [`m${String(i + 1).padStart(3, '0')}`, i / 2]),
    );
    expect(labNumbers(lab(numbers))).toEqual({ ok: true, numbers });
  });

  it.each([
    ['a string', { m001: 'loops' }, 'm001 is not a finite number'],
    ['a nested object', { m001: { a: 1 } }, 'm001 is not a finite number'],
    ['NaN', { m001: Number.NaN }, 'm001 is not a finite number'],
    ['257 keys', many(257), 'holds 257 keys, more than 256'],
    ['the key tool_gate', { m001: 1, tool_gate: 2 }, 'the key tool_gate is not ^m[0-9]{3}$'],
  ])('fails a result holding %s, passing nothing of it', (_, result, why) => {
    expect(labNumbers(lab(result))).toEqual({ ok: false, reason: `lab job 0123456789abcdef's result: ${why}` });
  });

  it('fails a lab job that did not succeed', () => {
    expect(labNumbers({ ...lab({ m001: 1 }), state: 'failed' })).toEqual({
      ok: false,
      reason: "lab job 0123456789abcdef's result: the job is failed",
    });
  });
});

describe('model training director: the bound of a job (R3b, A7)', () => {
  it("refuses a manifest whose block declares no timeoutMs, naming the block's command (R3b)", async () => {
    const file = join(import.meta.dirname, '..', '..', 'modules', 'suite_model_training', 'module.json');
    const raw = JSON.parse(await readFile(file, 'utf8')) as { commands: Record<string, unknown>[] };
    const train = raw.commands.findIndex((c) => c['name'] === 'train');
    expect(train).toBe(10);
    expect(() => parseModuleManifest(raw, 'module.json', 'suite_model_training')).not.toThrow();
    delete raw.commands[train]?.['timeoutMs'];
    expect(() => parseModuleManifest(raw, 'module.json', 'suite_model_training')).toThrow(
      'module suite_model_training: commands[10].timeoutMs: missing',
    );
  });

  it('gives the first job of a block no bound of its own', () => {
    expect(directorBoundMs('train', 3_000_000, [])).toBeNull();
  });

  it('bounds a train job at 2.5 times its tokens at the slowest rate seen', () => {
    expect(directorBoundMs('train', 3_000_000, [{ block: 'train', work: 1_000_000, ms: 2_000_000 }])).toBe(15_000_000);
  });

  it('bounds a score of 2,000 items after one of 50 in 10 s at 1,000 s', () => {
    expect(directorBoundMs('score', 2000, [{ block: 'score', work: 50, ms: 10_000 }])).toBe(1_000_000);
  });

  it('never bounds below 600,000 ms', () => {
    expect(directorBoundMs('score', 50, [{ block: 'score', work: 2000, ms: 20_000 }])).toBe(600_000);
  });

  it('takes the slowest unit of every succeeded job of the block, and no other block', () => {
    expect(
      directorBoundMs('score', 100, [
        { block: 'score', work: 2000, ms: 20_000 },
        { block: 'score', work: 50, ms: 1_000_000 },
        { block: 'measure', work: 1, ms: 99_000_000 },
      ]),
    ).toBe(5_000_000);
  });

  it.each(['inspect', 'screen', 'adapt-dataset', 'parity', 'fuse', 'quantise', 'delta', 'card', 'lab'])(
    'gives %s no bound of the director, however long the last took',
    (block) => {
      expect(directorBoundMs(block, 10, [{ block, work: 1, ms: 100 * HOUR }])).toBeNull();
    },
  );

  it.each([
    ['measure', 'items'],
    ['defects', 'items'],
    ['validate-evals', 'items'],
    ['export-evals', 'items'],
    ['import-rows', 'rows'],
    ['export-rows', 'rows'],
    ['review-data', 'rows'],
    ['leak', 'rows'],
    ['influence', 'rows'],
  ])('bounds %s by its %s', (block) => {
    expect(directorBoundMs(block, 4, [{ block, work: 1, ms: 300_000 }])).toBe(3_000_000);
  });

  it('refuses work that is not a whole number from 1', () => {
    expect(() => directorBoundMs('train', 0, [])).toThrow(
      'directorBoundMs: work 0 of train is not a whole number from 1',
    );
  });

  it('cancels a train job at its bound of 15,000 s and not before, ending stopped: time (train)', async () => {
    const jobs = new FakeJobs([{ end: 'succeeded', afterMs: 20_000_000 }]);
    const outcome = await runBlock(jobs, jobs.clock, { ...TRAIN, boundMs: 15_000_000 });
    expect(outcome).toEqual({
      ok: false,
      result: 'stopped: time (train)',
      detail: 'job 0100000000000000 passed the director bound of 15000000 ms',
      started: ['0100000000000000'],
    });
    expect(jobs.now - T0).toBe(15_000_000);
    const waits = jobs.calls.filter((c) => c.startsWith('wait'));
    expect(waits).toHaveLength(63);
    expect(waits[0]).toBe(`wait 0100000000000000 ${String(MAX_WAIT_MS)}`);
    expect(waits.at(-1)).toBe('wait 0100000000000000 120000');
    expect(jobs.calls.at(-1)).toBe('cancel 0100000000000000');
    expect(jobs.calls.filter((c) => c.startsWith('start'))).toEqual(['start train']);
  });

  it('lets a job end inside its bound', async () => {
    const jobs = new FakeJobs([{ end: 'succeeded', afterMs: 14_999_000 }]);
    const outcome = await runBlock(jobs, jobs.clock, { ...TRAIN, boundMs: 15_000_000 });
    expect(outcome.ok).toBe(true);
    expect(jobs.calls).not.toContain('cancel 0100000000000000');
  });

  it('ends a job the scheduler ends timed_out stopped: time, starting no second', async () => {
    const jobs = new FakeJobs([{ end: 'timed_out', afterMs: HOUR }]);
    expect(await runBlock(jobs, jobs.clock, TRAIN)).toEqual({
      ok: false,
      result: 'stopped: time (train)',
      detail: 'job 0100000000000000 ended timed_out',
      started: ['0100000000000000'],
    });
    expect(jobs.calls.filter((c) => c.startsWith('start'))).toEqual(['start train']);
  });

  it('waits in calls of at most 240,000 ms with no bound of its own', async () => {
    const jobs = new FakeJobs([{ end: 'succeeded', afterMs: 500_000 }]);
    const outcome = await runBlock(jobs, jobs.clock, TRAIN);
    expect(jobs.calls).toEqual([
      'start train',
      'wait 0100000000000000 240000',
      'wait 0100000000000000 240000',
      'wait 0100000000000000 240000',
    ]);
    expect(outcome).toEqual({
      ok: true,
      job: expect.objectContaining({ id: '0100000000000000', state: 'succeeded' }) as unknown,
      started: ['0100000000000000'],
    });
  });
});

describe('model training director: memory (R6, A9)', () => {
  const DETAIL = 'insufficient resources: train needs 354 GiB and 100 GiB is free (owner-deepseek 305.0 GiB)';

  it('ends the run stopped: insufficient resources on a refused first job, the detail unchanged', async () => {
    const jobs = new FakeJobs([{ ok: false, reason: 'insufficient_resources', detail: DETAIL }]);
    expect(await runBlock(jobs, jobs.clock, TRAIN)).toEqual({
      ok: false,
      result: 'stopped: insufficient resources',
      detail: DETAIL,
      started: [],
    });
    expect(jobs.calls).toEqual(['start train']);
  });

  it('gives the same for a refusal naming the GPU holder', async () => {
    const gpu = 'insufficient resources: the GPU is held by job 9f3c2a7b1d4e5f60 (image_generation/generate)';
    const jobs = new FakeJobs([{ ok: false, reason: 'insufficient_resources', detail: gpu }]);
    expect(await runBlock(jobs, jobs.clock, TRAIN)).toMatchObject({
      result: 'stopped: insufficient resources',
      detail: gpu,
    });
  });

  it('starts a job stopped_low_memory three times a fourth time, each through a new admission', async () => {
    const low: Planned = { end: 'stopped_low_memory', afterMs: 60_000 };
    const jobs = new FakeJobs([low, low, low, { end: 'succeeded', afterMs: 60_000 }]);
    const outcome = await runBlock(jobs, jobs.clock, TRAIN);
    expect(outcome.ok).toBe(true);
    expect(jobs.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start train',
      'start train',
      'start train',
      'start train',
    ]);
    expect(outcome.started).toEqual(['0100000000000000', '0200000000000000', '0300000000000000', '0400000000000000']);
  });

  it('ends stopped: memory at a fourth such stop', async () => {
    const low: Planned = { end: 'stopped_low_memory', afterMs: 60_000 };
    const jobs = new FakeJobs([low, low, low, low]);
    expect(await runBlock(jobs, jobs.clock, TRAIN)).toMatchObject({
      ok: false,
      result: 'stopped: memory',
      detail: 'job 0400000000000000 ended stopped_low_memory, the fourth time for train',
    });
    expect(jobs.calls.filter((c) => c.startsWith('start'))).toHaveLength(4);
  });

  it('ends stopped: insufficient resources when a new admission after a low-memory stop is refused', async () => {
    const jobs = new FakeJobs([
      { end: 'stopped_low_memory', afterMs: 60_000 },
      { ok: false, reason: 'insufficient_resources', detail: DETAIL },
    ]);
    expect(await runBlock(jobs, jobs.clock, TRAIN)).toEqual({
      ok: false,
      result: 'stopped: insufficient resources',
      detail: DETAIL,
      started: ['0100000000000000'],
    });
  });
});

describe('model training director: the result line of a job (R3, R4, A24)', () => {
  it('ends a consult refused for memory at once, one past its bound twice in timeout, and throws on another refusal (R3 result line)', () => {
    const read = (text: string): FormRead<string> =>
      text.startsWith('CAUSE ') ? { ok: true, value: text } : { ok: false, fault: 'no CAUSE line' };
    expect([
      consultStep('analyst', 1, { kind: 'refused', reason: 'insufficient_resources' }, read),
      consultStep('analyst', 1, { kind: 'timeout' }, read),
      consultStep('analyst', 2, { kind: 'timeout' }, read),
      consultStep('analyst', 2, { kind: 'answer', text: 'CAUSE the answer rows' }, read),
    ]).toEqual([
      { next: 'end', result: 'stopped: insufficient resources', detail: 'consult analyst: insufficient_resources' },
      { next: 'ask-again', why: 'the consult passed its bound' },
      { next: 'end', result: 'stopped: consult analyst (timeout)', detail: 'the consult passed its bound twice' },
      { next: 'use', value: 'CAUSE the answer rows' },
    ]);
    expect(() => consultStep('analyst', 1, { kind: 'refused', reason: 'member_unknown' }, read)).toThrow(
      "consult analyst was refused member_unknown: not a run's result (R3)",
    );
  });

  it("asks once more an answer that left files in the channel's shared space, and ends a second (R14 (2))", () => {
    const read = (): FormRead<string> => ({ ok: true, value: 'never read' });
    const left: ConsultTry = { kind: 'left', files: ['notes/a.txt', 'b.txt'] };
    expect([consultStep('eval-writer', 1, left, read), consultStep('eval-writer', 2, left, read)]).toEqual([
      {
        next: 'ask-again',
        why: "it left notes/a.txt and b.txt in the channel's shared space, which the director removed",
      },
      {
        next: 'end',
        result: 'stopped: consult eval-writer (malformed)',
        detail: "it left notes/a.txt and b.txt in the channel's shared space, which the director removed",
      },
    ]);
    expect(consultStep('intake', 1, { kind: 'left', files: ['x'] }, read)).toEqual({
      next: 'ask-again',
      why: "it left x in the channel's shared space, which the director removed",
    });
  });

  it('ends a failed job stopped: block <name> failed, its reason cut to 200 characters', async () => {
    const jobs = new FakeJobs([{ end: 'failed', afterMs: 1000, reason: `identity: ${'x'.repeat(300)}` }]);
    const outcome = await runBlock(jobs, jobs.clock, runOf('fuse'));
    expect(outcome).toMatchObject({ ok: false, result: `stopped: block fuse failed (identity: ${'x'.repeat(190)})` });
  });

  it('ends a failed parity job stopped: parity (<its reason>) and a failed leak job stopped: leak (R10, R14, A13, A4)', async () => {
    const parity = new FakeJobs([{ end: 'failed', afterMs: 1000, reason: '530 tensors against 531' }]);
    const leak = new FakeJobs([{ end: 'failed', afterMs: 1000, reason: 'row 17 matches an item of select.0' }]);
    expect([
      await runBlock(parity, parity.clock, runOf('parity')),
      await runBlock(leak, leak.clock, runOf('leak')),
    ]).toEqual([
      {
        ok: false,
        result: 'stopped: parity (530 tensors against 531)',
        detail: '530 tensors against 531',
        started: ['0100000000000000'],
      },
      {
        ok: false,
        result: 'stopped: leak',
        detail: 'row 17 matches an item of select.0',
        started: ['0100000000000000'],
      },
    ]);
    expect(parity.calls).toEqual(['start parity', 'wait 0100000000000000 240000']);
    expect(leak.calls).toEqual(['start leak', 'wait 0100000000000000 240000']);
  });

  it('starts a block by its manifest command, `_` for `-` (Answered 39)', async () => {
    const jobs = new FakeJobs([{ end: 'succeeded', afterMs: 1000 }]);
    expect(await runBlock(jobs, jobs.clock, runOf('validate-evals'))).toEqual({
      ok: true,
      job: {
        id: '0100000000000000',
        module: 'model_training',
        command: 'validate_evals',
        state: 'succeeded',
        attempt: 1,
        progress: null,
        startedAt: '2026-11-26T10:00:00.000Z',
        endedAt: '2026-11-26T10:00:01.000Z',
        result: { numbers: {} },
        failure: null,
        outputs: [{ path: 'result.json', size: 2, sha256: 'a'.repeat(64) }],
        discarded: false,
      },
      started: ['0100000000000000'],
    });
    expect(jobs.calls).toEqual(['start validate_evals', 'wait 0100000000000000 240000']);
  });

  it('ends a job cancelled by another stopped: block <name> failed (cancelled)', async () => {
    const jobs = new FakeJobs([{ end: 'cancelled', afterMs: 1000 }]);
    expect(await runBlock(jobs, jobs.clock, TRAIN)).toMatchObject({
      result: 'stopped: block train failed (cancelled)',
    });
  });

  it('ends a start refused for another reason stopped: block <name> failed, naming it', async () => {
    const jobs = new FakeJobs([{ ok: false, reason: 'invalid_arguments', detail: 'rows is not a job of import-rows' }]);
    expect(await runBlock(jobs, jobs.clock, TRAIN)).toEqual({
      ok: false,
      result: 'stopped: block train failed (invalid_arguments: rows is not a job of import-rows)',
      detail: 'rows is not a job of import-rows',
      started: [],
    });
  });

  it('ends a wait answered job_unknown stopped: block <name> failed, naming it', async () => {
    const jobs = new FakeJobs([{ end: 'succeeded', afterMs: 1000 }], {
      ok: false,
      reason: 'job_unreadable',
      detail: "job 0100000000000000's record is unreadable",
    });
    expect(await runBlock(jobs, jobs.clock, TRAIN)).toMatchObject({
      result: "stopped: block train failed (job_unreadable: job 0100000000000000's record is unreadable)",
    });
  });

  it('starts an interrupted resumable job again with resume, a new attempt', async () => {
    const jobs = new FakeJobs([
      { end: 'interrupted', afterMs: 1000 },
      { end: 'succeeded', afterMs: 1000 },
    ]);
    expect((await runBlock(jobs, jobs.clock, TRAIN)).ok).toBe(true);
    expect(jobs.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start train',
      'start train resume 0100000000000000',
    ]);
  });

  it('starts an interrupted job of a command that is not resumable afresh', async () => {
    const jobs = new FakeJobs([
      { end: 'interrupted', afterMs: 1000 },
      { end: 'succeeded', afterMs: 1000 },
    ]);
    expect((await runBlock(jobs, jobs.clock, runOf('fuse', { resumable: false }))).ok).toBe(true);
    expect(jobs.calls.filter((c) => c.startsWith('start'))).toEqual(['start fuse', 'start fuse']);
  });

  it('resumes the interrupted job a resume message names, and ends a refused resume not resumable', async () => {
    const jobs = new FakeJobs([{ ok: false, reason: 'not_resumable', detail: 'attempt 8 is the last' }]);
    expect(await runBlock(jobs, jobs.clock, { ...TRAIN, resume: '9f3c2a7b1d4e5f60' })).toEqual({
      ok: false,
      result: 'stopped: block train failed (not resumable)',
      detail: 'attempt 8 is the last',
      started: [],
    });
    expect(jobs.calls).toEqual(['start train resume 9f3c2a7b1d4e5f60']);
  });
});

describe('model training director: what an iteration settled discards (R27, A30 folders)', () => {
  /** Iterations 0 to 3's jobs: the base's parity and quantise, then each iteration's train, fuse and quantise. */
  const JOBS = [
    { iteration: 0, block: 'parity', job: 'p0' },
    { iteration: 0, block: 'quantise', job: 'q0' },
    { iteration: 0, block: 'validate-evals', job: 'v0' },
    ...[1, 2, 3].flatMap((n) => [
      { iteration: n, block: 'train', job: `t${String(n)}` },
      { iteration: n, block: 'fuse', job: `f${String(n)}` },
      { iteration: n, block: 'quantise', job: `q${String(n)}` },
      { iteration: n, block: 'score', job: `s${String(n)}` },
    ]),
    { iteration: 3, block: 'card', job: 'c3' },
  ];
  const settled = { jobs: JOBS, best: 0, pendingParents: new Set<number>(), candidate: null };

  it("discards a counted iteration's fuse and quantise jobs alone, never its train job", () => {
    expect(discardsOf({ ...settled, iteration: 2, standing: 'counted' })).toEqual(['f2', 'q2']);
  });

  it('discards nothing of the best, of a parent of a pending iteration or of the release candidate', () => {
    expect(discardsOf({ ...settled, iteration: 2, standing: 'counted', best: 2 })).toEqual([]);
    expect(discardsOf({ ...settled, iteration: 2, standing: 'counted', pendingParents: new Set([2]) })).toEqual([]);
    expect(discardsOf({ ...settled, iteration: 3, standing: 'counted', candidate: 3 })).toEqual([]);
  });

  it("discards an informative iteration's files once it is settled, and nothing of a pending one", () => {
    expect(discardsOf({ ...settled, iteration: 1, standing: 'informative' })).toEqual(['f1', 'q1']);
    expect(discardsOf({ ...settled, iteration: 1, standing: 'pending' })).toEqual([]);
  });

  it('starts a fuse job with its adapter as an argument of type job, and refuses a path before any start (R27)', async () => {
    class Recording extends FakeJobs {
      readonly bodies: Parameters<JobClient['start']>[0][] = [];
      override start(body: Parameters<JobClient['start']>[0]): Promise<StartAnswer> {
        this.bodies.push(body);
        return super.start(body);
      }
    }
    const jobs = new Recording([{ end: 'succeeded', afterMs: 1_000 }]);
    const outcome = await runBlock(jobs, jobs.clock, runOf('fuse', { resumable: false }));
    expect([outcome.ok, jobs.bodies]).toEqual([
      true,
      [{ module: 'model_training', command: 'fuse', arguments: { base: BASE, adapter: JOB_X } }],
    ]);
    expect(BLOCK_ARGUMENTS.fuse).toEqual({
      arguments: { base: { type: 'enum', values: 'profiles' }, adapter: { type: 'job', command: 'train' } },
      required: ['base', 'adapter'],
    });
    const refused = new Recording([{ end: 'succeeded', afterMs: 1_000 }]);
    const path = runOf('fuse', { arguments: { base: BASE, adapter: '/roots/job/run/adapter' } });
    await expect(runBlock(refused, refused.clock, path)).rejects.toThrow(
      'fuse\'s argument adapter must be a job id, not "/roots/job/run/adapter"',
    );
    expect([refused.bodies, refused.calls]).toEqual([[], []]);
  });

  it("never discards the base's quantised file, a validate-evals job or the card job", () => {
    expect(discardsOf({ ...settled, iteration: 0, standing: 'counted', best: 2 })).toEqual([]);
    expect(discardsOf({ ...settled, iteration: 3, standing: 'counted' })).toEqual(['f3', 'q3']);
  });
});

describe("model training director: the allowance of posts a reading needs (R25, A28's director half)", () => {
  /** Three behaviour sets in force of 266, 200 and 2,000 items, each covered by defects: 1, 1 and 6 chunks at 330 s. */
  const THREE = [266, 200, 2_000].map((items) => ({ runtime: 'served' as const, items, defects: true }));

  it('sizes reading 60 before parity and 20 before each iteration for three served sets', () => {
    expect(readingPosts(THREE, 3, 330_000)).toBe(60);
    expect(readingPosts(THREE, 1, 330_000)).toBe(20);
  });

  it("sizes 20 before a new set of 50 items' readings, the base's three and the best's one", () => {
    expect(readingPosts([{ runtime: 'served', items: 50, defects: true }], 4, 330_000)).toBe(20);
  });

  it('sizes 3 before parity and 1 before an iteration with one mlx set alone', () => {
    const mlx = [{ runtime: 'mlx' as const, items: 266, defects: false }];
    expect(readingPosts(mlx, 3, 330_000)).toBe(3);
    expect(readingPosts(mlx, 1, 330_000)).toBe(1);
  });

  it('counts a served set with no defects as 3 and its chunks', () => {
    expect(readingPosts([{ runtime: 'served', items: 2_000, defects: false }], 1, 330_000)).toBe(9);
  });
});

describe('model training director: one change, pre-registered (R13, A25 one change)', () => {
  const OBJECTIVES = [
    { measure: 'tool-gate.score', set: 'select' },
    { measure: 'defects.looped-pct', set: 'select' },
  ];
  const PREDICT = 'PREDICT tool-gate.score@select up\nPREDICT defects.looped-pct@select same';
  const TRAINED = {
    recipe: {
      learningRate: 0.0001,
      rank: 16,
      alpha: 32,
      dropout: 0,
      epochs: 1,
      stopAfter: 600,
      maxSeqTokens: 4096,
      gradAccum: 1,
    },
    weights: 'attention' as const,
  };

  it('refuses a data change remove-rows:answer-at-start for which import-rows reports rows of another shape changed (rowsFault)', () => {
    const none = { added: 0, removed: 0, replaced: 0 };
    const report = {
      block: 'import-rows' as const,
      version: '1' as const,
      given: {},
      peakGiB: 4,
      rows: 1188,
      tokens: 880_000,
      shapes: {
        call: { added: 0, removed: 0, replaced: 2 },
        'answer-at-start': { added: 0, removed: 12, replaced: 0 },
        'answer-after-result': none,
        'text-and-call': none,
        other: none,
      },
    };
    expect(rowsFault('remove-rows:answer-at-start', report)).toBe(
      'import-rows changed rows of the shape call (replaced), not answer-at-start alone',
    );
    expect(
      rowsFault('remove-rows:answer-at-start', { ...report, shapes: { ...report.shapes, call: none } }),
    ).toBeNull();
  });

  it('reads a change, its finding, a prediction for every objective in force and its reason', () => {
    const answer = `I looked at the numbers.\nCHANGE data add-rows:answer-after-result ON f-2\n${PREDICT}\nThe calls held.`;
    expect(parseStrategist(answer, OBJECTIVES, [])).toEqual({
      ok: true,
      change: { kind: 'data', target: 'add-rows:answer-after-result' },
      actsOn: 'f-2',
      predictions: { 'tool-gate.score@select': 'up', 'defects.looped-pct@select': 'same' },
      text: 'The calls held.',
    });
  });

  // The strategy cases' seventh run (2026-12-02, Status mtC): the misses read past the cause the ledger gave for the
  // shape they chose. With a verdict in the ledger, the line above the change cites one iteration's cause.
  describe('the CAUSE line, once the ledger holds a verdict', () => {
    const LEDGER: readonly LedgerEvent[] = [
      {
        event: 'verdict',
        at: '2026-11-26T10:00:00.000Z',
        iteration: 1,
        numbers: {},
        met: [],
        missed: [],
        better: false,
        finding: null,
        cause: 'One.',
        wallClockHours: 0,
        gpuHours: 0,
      },
      {
        event: 'verdict',
        at: '2026-11-26T10:00:00.000Z',
        iteration: 2,
        numbers: {},
        met: [],
        missed: [],
        better: false,
        finding: null,
        cause: 'Two.',
        wallClockHours: 0,
        gpuHours: 0,
      },
    ];
    const CITED = 'CAUSE 2: "the answer rows cost the calls"; this adds none of them back';

    it('reads a change whose line above cites an iteration of the ledger, a sweep too', () => {
      expect(parseStrategist(`Prose.\n${CITED}\nCHANGE weights mlp\n${PREDICT}\nWhy.`, OBJECTIVES, LEDGER)).toEqual({
        ok: true,
        change: { kind: 'weights', target: 'mlp' },
        actsOn: null,
        predictions: { 'tool-gate.score@select': 'up', 'defects.looped-pct@select': 'same' },
        text: 'Why.',
      });
      expect(parseStrategist(`${CITED}\nSWEEP seed 4\n${PREDICT}\nSeeds.`, OBJECTIVES, LEDGER).ok).toBe(true);
    });

    it('refuses a change with no CAUSE line above it, and one citing no iteration of the ledger', () => {
      const missing =
        'no CAUSE <iteration>: line directly above the change, quoting the cause of the ledger that bears most on its ' +
        'target and saying why the change does not repeat it';
      expect(parseStrategist(`CHANGE weights mlp\n${PREDICT}\nWhy.`, OBJECTIVES, LEDGER)).toEqual({
        ok: false,
        fault: missing,
      });
      expect(parseStrategist(`${CITED}\nProse.\nCHANGE weights mlp\n${PREDICT}\nWhy.`, OBJECTIVES, LEDGER)).toEqual({
        ok: false,
        fault: missing,
      });
      expect(parseStrategist(`CAUSE 2:\nCHANGE weights mlp\n${PREDICT}\nWhy.`, OBJECTIVES, LEDGER)).toEqual({
        ok: false,
        fault: missing,
      });
      expect(parseStrategist(`CAUSE 3: "x"; y\nCHANGE weights mlp\n${PREDICT}\nWhy.`, OBJECTIVES, LEDGER)).toEqual({
        ok: false,
        fault: 'CAUSE 3 names no iteration with a cause in the ledger: 1, 2',
      });
    });

    it('asks for no CAUSE line before the ledger holds a verdict', () => {
      expect(parseStrategist(`CHANGE weights mlp\n${PREDICT}\nWhy.`, OBJECTIVES, []).ok).toBe(true);
    });
  });

  it('reads a recipe change with its value, and no finding', () => {
    expect(parseStrategist(`CHANGE recipe learningRate = 0.00005\n${PREDICT}\nSlower.`, OBJECTIVES, [])).toEqual({
      ok: true,
      change: { kind: 'recipe', target: 'learningRate', value: 0.00005 },
      actsOn: null,
      predictions: { 'tool-gate.score@select': 'up', 'defects.looped-pct@select': 'same' },
      text: 'Slower.',
    });
  });

  it('refuses the target temperature, outside the vocabulary', () => {
    expect(parseStrategist(`CHANGE recipe temperature = 0.2\n${PREDICT}\nHotter.`, OBJECTIVES, [])).toEqual({
      ok: false,
      fault: 'recipe temperature is not of the vocabulary',
    });
  });

  it('refuses two changes, a missing prediction, a prediction of no objective and a missing reason', () => {
    const two = `CHANGE weights mlp\nCHANGE recipe rank = 8\n${PREDICT}\nBoth.`;
    expect(parseStrategist(two, OBJECTIVES, [])).toEqual({ ok: false, fault: 'the answer names 2 changes, not one' });
    expect(parseStrategist('CHANGE weights mlp\nPREDICT tool-gate.score@select up\nOne.', OBJECTIVES, [])).toEqual({
      ok: false,
      fault: 'no PREDICT line for defects.looped-pct@select',
    });
    const stray = `CHANGE weights mlp\n${PREDICT}\nPREDICT behaviour.pass-pct@checkout up\nStray.`;
    expect(parseStrategist(stray, OBJECTIVES, [])).toEqual({
      ok: false,
      fault: 'PREDICT behaviour.pass-pct@checkout names no objective in force',
    });
    expect(parseStrategist(`CHANGE weights mlp\n${PREDICT}`, OBJECTIVES, [])).toEqual({
      ok: false,
      fault: 'the answer ends with no line of reason',
    });
    expect(
      parseStrategist(`CHANGE weights mlp\n${PREDICT}\nPREDICT tool-gate.score@select down\nTwice.`, OBJECTIVES, []),
    ).toEqual({
      ok: false,
      fault: 'PREDICT tool-gate.score@select is given twice',
    });
    expect(parseStrategist(`${PREDICT}\nNothing.`, OBJECTIVES, [])).toEqual({
      ok: false,
      fault: 'the answer names 0 changes, not one',
    });
  });

  it("reads the forms from the answer's last lines alone, prose above them never matching", () => {
    const prose = [
      'CHANGE is needed here, I think.',
      'SWEEP the old ideas away.',
      'PREDICT nothing yet',
      'CHANGE weights mlp',
      PREDICT,
      'The mlp.',
    ].join('\n');
    expect(parseStrategist(prose, OBJECTIVES, [])).toEqual({
      ok: true,
      change: { kind: 'weights', target: 'mlp' },
      actsOn: null,
      predictions: { 'tool-gate.score@select': 'up', 'defects.looped-pct@select': 'same' },
      text: 'The mlp.',
    });
    expect(parseStrategist(`CHANGE weights mlp\nThe mlp.\n${PREDICT}\nAfter.`, OBJECTIVES, [])).toEqual({
      ok: false,
      fault: 'the answer names 0 changes, not one',
    });
  });

  it('reads a seed sweep as the seeds 1 to n, and a field sweep with its values and finding (Answered 48)', () => {
    expect(parseStrategist(`SWEEP seed 12\n${PREDICT}\nSeeds.`, OBJECTIVES, [])).toEqual({
      ok: true,
      change: null,
      sweep: { over: 'seed', values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
      actsOn: null,
      predictions: { 'tool-gate.score@select': 'up', 'defects.looped-pct@select': 'same' },
      text: 'Seeds.',
    });
    expect(
      parseStrategist(`SWEEP learningRate 0.00005,1e-4,0.0002 ON f-2\n${PREDICT}\nRates.`, OBJECTIVES, []),
    ).toEqual({
      ok: true,
      change: null,
      sweep: { over: 'learningRate', values: [0.00005, 0.0001, 0.0002] },
      actsOn: 'f-2',
      predictions: { 'tool-gate.score@select': 'up', 'defects.looped-pct@select': 'same' },
      text: 'Rates.',
    });
  });

  it('refuses a sweep of 33 or 1 arms, of no recipe field, of a value twice or not a number, or beside a change', () => {
    const faultOf = (form: string): string => {
      const a = parseStrategist(`${form}\n${PREDICT}\nWhy.`, OBJECTIVES, []);
      return a.ok ? 'ok' : a.fault;
    };
    expect([
      faultOf('SWEEP seed 33'),
      faultOf('SWEEP seed 1'),
      faultOf('SWEEP seed twelve'),
      faultOf('SWEEP temperature 0.1,0.2'),
      faultOf('SWEEP rank 8,8'),
      faultOf('SWEEP rank 8,0x10'),
      faultOf('SWEEP rank 8'),
      faultOf('SWEEP rank'),
      faultOf('CHANGE weights mlp\nSWEEP rank 8,16'),
      faultOf('SWEEP seed 4\nCHANGE weights mlp'),
    ]).toEqual([
      'SWEEP seed trains 33 arms, not 2 to 32',
      'SWEEP seed trains 1 arms, not 2 to 32',
      'SWEEP seed twelve is not a whole number of arms',
      'SWEEP temperature: temperature is no recipe field',
      'SWEEP rank gives the value 8 twice',
      'SWEEP rank: "0x10" is not a number',
      'SWEEP rank trains 1 arms, not 2 to 32',
      '"SWEEP rank" is not SWEEP seed <n> or SWEEP <recipe field> <v1>,<v2>,… [ON <finding>]',
      'the answer names 2 changes, not one',
      'the answer names 2 changes, not one',
    ]);
  });

  it("verifies a sweep's arms before they train: one a value, the field alone, none the parent's, not tried (R13, Answered 48)", () => {
    const at = (rank: number) => ({ ...TRAINED, recipe: { ...TRAINED.recipe, rank } });
    const rank = { over: 'rank', values: [8, 32] };
    expect([
      verifySweep(rank, TRAINED, [at(8), at(32)], []),
      verifySweep({ over: 'seed', values: [1, 2, 3] }, TRAINED, [TRAINED, TRAINED, TRAINED], []),
      verifySweep(rank, TRAINED, [at(8)], []),
      verifySweep(rank, TRAINED, [at(8), { ...at(32), weights: 'mlp' }], []),
      verifySweep(rank, TRAINED, [at(8), at(64)], []),
      verifySweep({ over: 'rank', values: [16, 32] }, TRAINED, [at(16), at(32)], []),
      verifySweep({ over: 'seed', values: [1, 2] }, TRAINED, [TRAINED, at(8)], []),
      verifySweep(rank, TRAINED, [at(8), at(32)], [{ over: 'rank', values: [32, 8] }]),
    ]).toEqual([
      { ok: true },
      { ok: true },
      { ok: false, fault: 'the sweep passes 1 arms, not 2' },
      { ok: false, fault: 'arm 2 differs from the parent in rank, weights, not rank alone' },
      { ok: false, fault: 'arm 2 passes rank 64, not 32' },
      { ok: false, fault: "the sweep's value 16 is the parent's rank" },
      { ok: false, fault: 'arm 2 differs from the parent in rank, not the seed alone' },
      { ok: false, fault: 'SWEEP rank 8,32 was tried on this parent already' },
    ]);
  });

  it('refuses a malformed CHANGE line and a malformed PREDICT line', () => {
    expect(parseStrategist(`CHANGE weights mlp please\n${PREDICT}\nPlease.`, OBJECTIVES, [])).toEqual({
      ok: false,
      fault: '"CHANGE weights mlp please" is not CHANGE <kind> <target> [= <value>] [ON <finding>]',
    });
    // The strategy cases' third run (2026-12-01, Status mtS3): a data target written with a space for its colon. The
    // fault the one re-ask carries names the target's form.
    expect(parseStrategist(`CHANGE data add-rows answer-after-result\n${PREDICT}\nStop.`, OBJECTIVES, [])).toEqual({
      ok: false,
      fault:
        '"CHANGE data add-rows answer-after-result" is not CHANGE <kind> <target> [= <value>] [ON <finding>]: a data ' +
        'target is one word, <operation>:<shape>',
    });
    // The strategy cases' tenth run (2026-12-02, Status mtF): a seed sweep written as a CHANGE's target, refused as a
    // data target's form. The fault names the sweep's own line.
    for (const head of ['CHANGE data SWEEP seed 4 ON f-3', 'CHANGE SWEEP seed 4'])
      expect(parseStrategist(`${head}\n${PREDICT}\nSeeds.`, OBJECTIVES, [])).toEqual({
        ok: false,
        fault: `"${head}": SWEEP is its own line, not a CHANGE target`,
      });
    const sideways =
      'CHANGE weights mlp\nPREDICT tool-gate.score@select sideways\nPREDICT defects.looped-pct@select same';
    expect(parseStrategist(`${sideways}\nSideways.`, OBJECTIVES, [])).toEqual({
      ok: false,
      fault: '"PREDICT tool-gate.score@select sideways" is not PREDICT <measure>@<set> up, down or same',
    });
  });

  it('refuses a pre-registration changing learningRate whose recipe also differs in rank, before training', () => {
    const passed = { ...TRAINED, recipe: { ...TRAINED.recipe, learningRate: 0.00005, rank: 8 } };
    expect(verifyChange({ kind: 'recipe', target: 'learningRate', value: 0.00005 }, TRAINED, passed, [])).toEqual({
      ok: false,
      fault: 'the recipe passed differs from the parent in learningRate, rank, not learningRate alone',
    });
    const right = { ...TRAINED, recipe: { ...TRAINED.recipe, learningRate: 0.00005 } };
    expect(verifyChange({ kind: 'recipe', target: 'learningRate', value: 0.00005 }, TRAINED, right, [])).toEqual({
      ok: true,
    });
  });

  it('refuses a recipe change to the value the parent has, and a weights change that changes the recipe too', () => {
    expect(verifyChange({ kind: 'recipe', target: 'rank', value: 16 }, TRAINED, TRAINED, [])).toEqual({
      ok: false,
      fault: 'the recipe passed differs from the parent in nothing, not rank alone',
    });
    const both = { recipe: { ...TRAINED.recipe, rank: 8 }, weights: 'mlp' as const };
    expect(verifyChange({ kind: 'weights', target: 'mlp' }, TRAINED, both, [])).toEqual({
      ok: false,
      fault: 'the weights change mlp passes a recipe that differs from the parent in rank',
    });
    expect(verifyChange({ kind: 'weights', target: 'attention' }, TRAINED, TRAINED, [])).toEqual({
      ok: false,
      fault: 'the parent already trains attention',
    });
    expect(verifyChange({ kind: 'weights', target: 'mlp' }, TRAINED, { ...TRAINED, weights: 'mlp' }, [])).toEqual({
      ok: true,
    });
    expect(verifyChange({ kind: 'weights', target: 'mlp' }, TRAINED, TRAINED, [])).toEqual({
      ok: false,
      fault: 'the weights passed are attention, not mlp',
    });
  });

  it("refuses a data change whose recipe is not the parent's, and a recipe passed at another value than the change's", () => {
    const rank8 = { ...TRAINED, recipe: { ...TRAINED.recipe, rank: 8 } };
    expect(verifyChange({ kind: 'data', target: 'remove-rows:answer-at-start' }, TRAINED, rank8, [])).toEqual({
      ok: false,
      fault: 'the data change remove-rows:answer-at-start passes a recipe or weights that differ in rank',
    });
    expect(verifyChange({ kind: 'data', target: 'remove-rows:answer-at-start' }, TRAINED, TRAINED, [])).toEqual({
      ok: true,
    });
    expect(verifyChange({ kind: 'recipe', target: 'rank', value: 4 }, TRAINED, rank8, [])).toEqual({
      ok: false,
      fault: 'the recipe passes rank 8, not 4',
    });
  });

  it('asks once more for a change of the target temperature, outside the vocabulary, then ends the run (R13)', () => {
    const read = (text: string): FormRead<unknown> => {
      const answer = parseStrategist(text, OBJECTIVES, []);
      return answer.ok ? { ok: true, value: answer } : answer;
    };
    const text = `CHANGE recipe temperature = 0.7\n${PREDICT}\nA cooler sampler.`;
    expect([
      consultStep('strategist', 1, { kind: 'answer', text }, read),
      consultStep('strategist', 2, { kind: 'answer', text }, read),
    ]).toEqual([
      { next: 'ask-again', why: 'recipe temperature is not of the vocabulary' },
      {
        next: 'end',
        result: 'stopped: consult strategist (malformed)',
        detail: 'recipe temperature is not of the vocabulary',
      },
    ]);
  });

  it('parents a change on the finding actsOn names when it moved toward its objective, and on the best when away', () => {
    const at = '2026-11-26T00:00:00.000Z';
    const finding = (id: string, moved: number) => ({
      id,
      key: `k-${id}`,
      measure: 'tool-gate.score@select.0',
      moved,
      threshold: 0.5,
    });
    const ledger = parseLedger(
      [
        { event: 'launch', at, spec: { sha256: 'a'.repeat(64) }, stallIterations: 5, ceiling: null, budget: null },
        {
          event: 'objective',
          at,
          measure: 'tool-gate.score',
          set: 'select',
          version: 0,
          compare: 'above',
          value: 80.82,
          tolerance: null,
          threshold: 0.5,
          from: 'job',
        },
        {
          event: 'reading',
          at,
          iteration: 0,
          numbers: { 'tool-gate.score@select.0': 80.82 },
          wallClockHours: 3,
          gpuHours: 3,
        },
        ...(
          [
            [1, 81.0, finding('f-1', 0.18), false, 'add-rows:call'],
            [2, 82.0, null, true, 'remove-rows:call'],
            [3, 79.0, finding('f-3', -1.82), false, 'add-rows:other'],
          ] as const
        ).flatMap(([n, score, f, better, target]) => [
          {
            event: 'preregistration',
            at,
            iteration: n,
            parent: 0,
            kind: 'data',
            target,
            value: null,
            actsOn: null,
            predictions: {},
            sweep: null,
            text: '',
            trained: { recipe: TRAINED.recipe, weights: 'attention' },
          },
          {
            event: 'verdict',
            at,
            iteration: n,
            numbers: { 'tool-gate.score@select.0': score },
            met: [],
            missed: [],
            better,
            finding: f,
            cause: '',
            wallClockHours: 7.5,
            gpuHours: 7.5,
          },
        ]),
      ]
        .map((e) => JSON.stringify(e))
        .join('\n'),
    );
    expect([parentOf(ledger, 'f-1'), parentOf(ledger, 'f-3'), parentOf(ledger, null)]).toEqual([1, 2, 2]);
  });

  it('refuses a change already tried on that parent', () => {
    const tried = [{ kind: 'weights' as const, target: 'mlp' as const }];
    expect(verifyChange({ kind: 'weights', target: 'mlp' }, TRAINED, { ...TRAINED, weights: 'mlp' }, tried)).toEqual({
      ok: false,
      fault: 'weights mlp was tried on this parent already',
    });
    const rate = [{ kind: 'recipe' as const, target: 'learningRate' as const, value: 0.0002 }];
    const passed = { ...TRAINED, recipe: { ...TRAINED.recipe, learningRate: 0.00005 } };
    expect(verifyChange({ kind: 'recipe', target: 'learningRate', value: 0.00005 }, TRAINED, passed, rate)).toEqual({
      ok: true,
    });
  });
});

describe('model training director: continue and resume (R4, R24, A27 continue)', () => {
  const AT = '2026-11-26T10:00:00.000Z';
  const launch: LedgerEvent = {
    event: 'launch',
    at: AT,
    spec: { sha256: 'a'.repeat(64) },
    stallIterations: 5,
    ceiling: null,
    budget: null,
  };
  const ended = (result: string): LedgerEvent[] => [launch, { event: 'result', at: AT, result, best: 2 }];

  it('re-enters each result R24 allows where R24 says, and no other', () => {
    expect(
      [
        'stopped: insufficient resources',
        'stopped: memory',
        'stopped: time (score)',
        'stopped: consult analyst (timeout)',
        'stopped: block serve failed (the run model did not stop)',
        'stopped: block serve failed (unavailable)',
        'stopped: block collect failed (select.0 item 7: timeout)',
        'stopped: block collect failed (checkout.1 item 1999: bad_response)',
        'stopped: block collect failed (select.0 item 7: invalid_arguments)',
        'stopped: block serve failed (invalid_arguments)',
        'stopped: consult strategist (malformed)',
        'stopped: leak',
        'stopped: block train failed (identity)',
        'release candidate',
        'objectives not met: stalled',
      ].map(reentryOf),
    ).toEqual([
      { at: 'unit' },
      { at: 'unit' },
      { at: 'job', block: 'score' },
      { at: 'unit' },
      { at: 'serve' },
      { at: 'serve' },
      { at: 'collect', set: 'select.0' },
      { at: 'collect', set: 'checkout.1' },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('continues a stopped run on the one word continue, from its result', () => {
    expect([
      messageTurn('continue', ended('stopped: block collect failed (select.0 item 7: timeout)'), false),
      messageTurn(' continue\n', ended('stopped: time (score)'), false),
      messageTurn('continue', ended('stopped: block serve failed (the run model did not stop)'), false),
    ]).toEqual([
      {
        turn: 'continue',
        from: 'stopped: block collect failed (select.0 item 7: timeout)',
        at: { at: 'collect', set: 'select.0' },
      },
      { turn: 'continue', from: 'stopped: time (score)', at: { at: 'job', block: 'score' } },
      { turn: 'continue', from: 'stopped: block serve failed (the run model did not stop)', at: { at: 'serve' } },
    ]);
  });

  it('answers continue after any other result, while under way, and any other second message, changing nothing', () => {
    expect([
      messageTurn('continue', ended('release candidate'), false),
      messageTurn('continue', ended('stopped: block collect failed (select.0 item 7: invalid_arguments)'), false),
      messageTurn('continue', [launch], true),
      messageTurn('please go faster', [launch], true),
      messageTurn('please go faster', ended('release candidate'), false),
      messageTurn('continue please', ended('stopped: memory'), false),
    ]).toEqual([
      { turn: 'answer', text: 'this run ended release candidate; launch the team again' },
      {
        turn: 'answer',
        text: 'this run ended stopped: block collect failed (select.0 item 7: invalid_arguments); launch the team again',
      },
      { turn: 'answer', text: 'this run is under way' },
      { turn: 'answer', text: 'this run has its task' },
      { turn: 'answer', text: 'this run has its task' },
      { turn: 'answer', text: 'this run has its task' },
    ]);
  });

  it("starts on the first message of an empty ledger, and resumes an unfinished run on the daemon's resume message (R4)", () => {
    expect([
      messageTurn('train the checkout model', [], false),
      messageTurn('continue', [launch], false),
      messageTurn(
        'continue',
        [...ended('stopped: memory'), { event: 'continued', at: AT, result: 'stopped: memory' }],
        false,
      ),
    ]).toEqual([{ turn: 'start' }, { turn: 'resume' }, { turn: 'resume' }]);
  });

  it('reads a continued run as under way again, and a result after it as its end (endedWith)', () => {
    const again: LedgerEvent[] = [
      ...ended('stopped: memory'),
      { event: 'continued', at: AT, result: 'stopped: memory' },
    ];
    expect(endedWith(again)).toBeNull();
    expect(endedWith([...again, { event: 'result', at: AT, result: 'release candidate', best: 3 }])).toEqual({
      event: 'result',
      at: AT,
      result: 'release candidate',
      best: 3,
    });
    expect(parseLedger(`${JSON.stringify(again[2])}\n`)).toEqual([again[2]]);
    expect(() => parseLedger(`{"event":"continued","at":"${AT}"}\n`)).toThrow(
      'ledger line 1: the continued event has no result',
    );
  });
});

// --- The sets a run reads, and when (sets.ts; R2, R10, R16, R28; A1's director half, A31's update half, A41) ---

const AT = '2026-11-26T10:00:00.000Z';

function frozenAt(set: string, version: number, kind: string, sha256: string, job: string): FrozenEvent {
  return { event: 'frozen', at: AT, set, version, kind, items: 266, sha256, job, written: version === 1 };
}

function objectiveOn(measure: string, set: string, version: number, compare: Compare, value: number): ObjectiveEvent {
  return {
    event: 'objective',
    at: AT,
    measure,
    set,
    version,
    compare,
    value,
    tolerance: null,
    threshold: 0.5,
    from: 'job',
  };
}

/** A41's ledger: objectives on select.0 and checkout.1; support.0 and support.1 frozen and named by none. */
const A41_FROZEN: readonly FrozenEvent[] = [
  frozenAt('select', 0, 'tool-gate', 'a'.repeat(64), 'j-select'),
  frozenAt('support', 0, 'behaviour', 'b'.repeat(64), 'j-support-0'),
  frozenAt('support', 1, 'behaviour', 'c'.repeat(64), 'j-support-1'),
  frozenAt('checkout', 1, 'behaviour', 'd'.repeat(64), 'j-checkout'),
];
const A41_OBJECTIVES: readonly ObjectiveEvent[] = [
  objectiveOn('tool-gate.score', 'select', 0, 'above', 80.82),
  objectiveOn('behaviour.pass-pct', 'checkout', 1, 'at least', 95),
];
const LAUNCH: LedgerEvent = {
  event: 'launch',
  at: AT,
  spec: { sha256: 'e'.repeat(64) },
  stallIterations: 5,
  ceiling: null,
  budget: null,
};

describe('model training director: the sets in force and the reported sets (R16, A41 sets in force)', () => {
  const events: readonly LedgerEvent[] = [LAUNCH, ...A41_FROZEN, ...A41_OBJECTIVES];
  const inForce = inForceOf(events);

  it('reads all four sets three times at parity, defects for select.0 and checkout.1 alone', () => {
    expect(readingsAt('parity', frozenSets(events), inForce)).toEqual([
      { set: 'select.0', kind: 'tool-gate', runtime: 'served', readings: 3, defects: true },
      { set: 'support.0', kind: 'behaviour', runtime: 'served', readings: 3, defects: false },
      { set: 'support.1', kind: 'behaviour', runtime: 'served', readings: 3, defects: false },
      { set: 'checkout.1', kind: 'behaviour', runtime: 'served', readings: 3, defects: true },
    ]);
  });

  it('reads the two sets in force once each at an iteration', () => {
    expect(readingsAt('iteration', frozenSets(events), inForce)).toEqual([
      { set: 'select.0', kind: 'tool-gate', runtime: 'served', readings: 1, defects: true },
      { set: 'checkout.1', kind: 'behaviour', runtime: 'served', readings: 1, defects: true },
    ]);
  });

  it('reads support.0 and support.1 once each at the release check, with no defects', () => {
    expect(readingsAt('release', frozenSets(events), inForce)).toEqual([
      { set: 'support.0', kind: 'behaviour', runtime: 'served', readings: 1, defects: false },
      { set: 'support.1', kind: 'behaviour', runtime: 'served', readings: 1, defects: false },
    ]);
  });

  it('takes again from the fused file only the mlx sets in force', () => {
    const withPositions = [...A41_FROZEN, frozenAt('positions', 0, 'loop-gate', 'f'.repeat(64), 'j-positions')];
    const forced = new Set([...inForce, 'positions.0']);
    expect(fusedRecheckSets(withPositions, forced)).toEqual(['positions.0']);
    expect(fusedRecheckSets(withPositions, inForce)).toEqual([]);
    expect(readingsAt('iteration', withPositions, forced).at(-1)).toEqual({
      set: 'positions.0',
      kind: 'loop-gate',
      runtime: 'mlx',
      readings: 1,
      defects: false,
    });
  });

  it('throws on a frozen set of a kind no block reads', () => {
    expect(() => readingsAt('parity', [frozenAt('x', 0, 'essay', 'a'.repeat(64), 'j')], new Set())).toThrow(
      'the frozen set x.0 is of kind essay, which no block reads',
    );
  });

  it("puts no reported set's number in a verdict's met or missed", () => {
    const numbers = {
      'tool-gate.score@select.0': 81.5,
      'behaviour.pass-pct@checkout.1': 94,
      'behaviour.pass-pct@support.0': 10,
      'behaviour.pass-pct@support.1': 99,
    };
    expect(verdictSplit(numbers, A41_OBJECTIVES)).toEqual({
      met: ['tool-gate.score@select.0'],
      missed: ['behaviour.pass-pct@checkout.1'],
    });
    expect(() => verdictSplit({ 'tool-gate.score@select.0': 81.5 }, A41_OBJECTIVES)).toThrow(
      'the iteration has no number on behaviour.pass-pct@checkout.1, an objective in force',
    );
  });

  it("marks the release candidate's numbers on support.0 and support.1 as reported for its card", () => {
    const verdict: LedgerEvent = {
      event: 'verdict',
      at: AT,
      iteration: 3,
      numbers: { 'tool-gate.score@select.0': 85, 'behaviour.pass-pct@checkout.1': 96 },
      met: ['tool-gate.score@select.0', 'behaviour.pass-pct@checkout.1'],
      missed: [],
      better: true,
      finding: null,
      cause: 'c',
      wallClockHours: 7.5,
      gpuHours: 6.9,
    };
    const reading: LedgerEvent = {
      event: 'reading',
      at: AT,
      iteration: 3,
      numbers: { 'behaviour.pass-pct@support.0': 61.5, 'behaviour.pass-pct@support.1': 58 },
      wallClockHours: 0.5,
      gpuHours: 0.4,
    };
    expect(releaseNumbers([...events, verdict, reading], 3)).toEqual({
      inForce: { 'tool-gate.score@select.0': 85, 'behaviour.pass-pct@checkout.1': 96 },
      reported: { 'behaviour.pass-pct@support.0': 61.5, 'behaviour.pass-pct@support.1': 58 },
    });
  });

  it('meets each comparison at its edge', () => {
    const within: ObjectiveEvent = {
      ...objectiveOn('loop-gate.stop.mean-gap', 'positions', 0, 'within', 0.1),
      tolerance: 0.02,
    };
    expect([
      meets(objectiveOn('m', 's', 0, 'above', 80), 80),
      meets(objectiveOn('m', 's', 0, 'above', 80), 80.01),
      meets(objectiveOn('m', 's', 0, 'at least', 80), 80),
      meets(objectiveOn('m', 's', 0, 'at most', 0.68), 0.68),
      meets(objectiveOn('m', 's', 0, 'at most', 0.68), 0.69),
      meets(within, 0.12),
      meets(within, 0.121),
    ]).toEqual([false, true, true, true, false, true, false]);
  });
});

describe("model training director: an updated set's objective after parity (R28, A31 update)", () => {
  const job: UpdatedObjective = {
    measure: 'behaviour.pass-pct',
    set: 'support',
    compare: 'at least',
    value: 90,
    offset: null,
    tolerance: null,
  };
  const from = (m0: number, m1: number) => ({ update: { 'support.0': m0, 'support.1': m1 } });

  it('moves the objective to support.1 when the base finds it no easier (40.0 against 41.5, thresholds 2.0)', () => {
    const placed = objectivesAfterUpdate({ at: AT, objective: job, medians: [40, 41.5], thresholds: [2, 2] });
    expect(placed).toEqual([
      {
        event: 'objective',
        at: AT,
        measure: 'behaviour.pass-pct',
        set: 'support',
        version: 1,
        compare: 'at least',
        value: 90,
        tolerance: null,
        threshold: 2,
        from: from(40, 41.5),
        moved: true,
      },
    ]);
    const events: readonly LedgerEvent[] = [
      LAUNCH,
      frozenAt('support', 0, 'behaviour', 'b'.repeat(64), 'j0'),
      frozenAt('support', 1, 'behaviour', 'c'.repeat(64), 'j1'),
      ...placed,
    ];
    expect(readingsAt('release', frozenSets(events), inForceOf(events)).map((r) => r.set)).toEqual(['support.0']);
  });

  it('keeps it on support.0 at least 90 and adds above 46.0 on support.1 when version 1 is easier', () => {
    expect(objectivesAfterUpdate({ at: AT, objective: job, medians: [40, 46], thresholds: [2, 2] })).toEqual([
      {
        event: 'objective',
        at: AT,
        measure: 'behaviour.pass-pct',
        set: 'support',
        version: 0,
        compare: 'at least',
        value: 90,
        tolerance: null,
        threshold: 2,
        from: from(40, 46),
        moved: false,
      },
      {
        event: 'objective',
        at: AT,
        measure: 'behaviour.pass-pct',
        set: 'support',
        version: 1,
        compare: 'above',
        value: 46,
        tolerance: null,
        threshold: 2,
        from: from(40, 46),
        moved: false,
      },
    ]);
  });

  it('judges easier by the larger threshold, and an at most objective downwards', () => {
    const exact = objectivesAfterUpdate({ at: AT, objective: job, medians: [40, 43], thresholds: [2, 3] });
    expect(exact.map((o) => [o.version, o.compare, o.value])).toEqual([[1, 'at least', 90]]);
    const atMost: UpdatedObjective = { ...job, measure: 'defects.looped-pct', compare: 'at most', value: 5 };
    const lower = objectivesAfterUpdate({ at: AT, objective: atMost, medians: [9, 6.5], thresholds: [2, 2] });
    expect(lower.map((o) => [o.version, o.compare, o.value, o.threshold])).toEqual([
      [0, 'at most', 5, 2],
      [1, 'at most', 6.5, 2],
    ]);
  });

  it("resolves a base objective's number on the version it lands on, and moves a within objective always", () => {
    const onBase: UpdatedObjective = { ...job, compare: 'above', value: null, offset: 1.5 };
    const moved = objectivesAfterUpdate({ at: AT, objective: onBase, medians: [40, 41], thresholds: [2, 2] });
    expect(moved.map((o) => [o.version, o.compare, o.value])).toEqual([[1, 'above', 42.5]]);
    const beside = objectivesAfterUpdate({ at: AT, objective: onBase, medians: [40, 50], thresholds: [2, 2] });
    expect(beside.map((o) => [o.version, o.compare, o.value])).toEqual([
      [0, 'above', 41.5],
      [1, 'above', 50],
    ]);
    const within: UpdatedObjective = { ...job, compare: 'within', value: null, tolerance: 0.02 };
    const tied = objectivesAfterUpdate({ at: AT, objective: within, medians: [40, 60], thresholds: [2, 2] });
    expect(tied.map((o) => [o.version, o.compare, o.value, o.tolerance])).toEqual([[1, 'within', 60, 0.02]]);
    expect(() =>
      objectivesAfterUpdate({ at: AT, objective: { ...onBase, offset: null }, medians: [1, 2], thresholds: [1, 1] }),
    ).toThrow('the objective behaviour.pass-pct on support has no value and no offset');
  });
});

describe('model training director: a written set too easy for the base (R10, A31)', () => {
  const written = (id: string, maxBasePassPct?: number) => ({
    id,
    systemPrompt: `evals/${id}-system.md`,
    toolSet: `evals/${id}-tools.json`,
    workflow: `evals/${id}-workflow.md`,
    items: 20,
    minItems: 20,
    mix: { call: 60, 'no-call': 20, answer: 20 },
    ...(maxBasePassPct === undefined ? {} : { maxBasePassPct }),
  });
  const specOf = (write: readonly unknown[]): Spec => {
    const parsed = parseSpec({
      base: BASE,
      objectives: [{ measure: 'loop-gate.stop.share', set: 'positions', compare: 'at least', value: 95 }],
      methods: ['lora-sft'],
      evals: {
        supplied: [{ id: 'positions', kind: 'loop-gate', folder: 'heldout/positions' }],
        update: [],
        write,
      },
      data: { train: 'train', licence: 'apache-2.0', publicLicences: [] },
      release: { name: 'twin', licence: 'apache-2.0', branding: null },
    });
    if (!parsed.ok) throw new Error(`${parsed.field}: ${parsed.message}`);
    return parsed.spec;
  };
  const SPEC_E = specOf([written('refunds'), written('checkout', 90)]);
  const medians = (checkout: number): Readonly<Record<string, number>> => ({
    'loop-gate.stop.share@positions.0': 70,
    'behaviour.pass-pct@refunds.1': 99,
    'behaviour.pass-pct@checkout.1': checkout,
    'behaviour.pass-pct@checkout.0': 99,
  });

  it('names the written set whose base median behaviour.pass-pct is above its maxBasePassPct, on its version 1', () => {
    expect(tooEasy(SPEC_E, medians(93))).toBe('checkout');
    expect(tooEasy(SPEC_E, medians(90.1))).toBe('checkout');
  });

  it('passes a median at or under the bar, and a written set that gives no maxBasePassPct whatever its median', () => {
    expect(tooEasy(SPEC_E, medians(90))).toBeNull();
    expect(tooEasy(SPEC_E, medians(40))).toBeNull();
    expect(tooEasy(specOf([written('refunds')]), { 'behaviour.pass-pct@refunds.1': 100 })).toBeNull();
  });

  it('names the first in the order the specification writes them', () => {
    const both = specOf([written('refunds', 50), written('checkout', 90)]);
    expect(tooEasy(both, { ...medians(93), 'behaviour.pass-pct@refunds.1': 51 })).toBe('refunds');
  });

  it('throws when the base has no median on a written set that gives one, a harness defect', () => {
    expect(() => tooEasy(SPEC_E, { 'behaviour.pass-pct@refunds.1': 99 })).toThrow(
      'the base has no median behaviour.pass-pct@checkout.1, which parity reads on every written set',
    );
  });
});

describe("model training director: an iteration's start finds the specification and the frozen sets unchanged (R2, A1)", () => {
  const sha = (c: string): string => c.repeat(64);
  const view = (id: string, over: Partial<JobView> = {}): JobView => ({
    id,
    module: 'model_training',
    command: 'validate_evals',
    state: 'succeeded',
    attempt: 1,
    progress: null,
    startedAt: AT,
    endedAt: AT,
    result: {},
    failure: null,
    outputs: [
      { path: 'dropped.jsonl', size: 10, sha256: sha('9') },
      { path: 'set.jsonl', size: 100, sha256: id === 'j-select' ? sha('a') : sha('b') },
    ],
    discarded: false,
    ...over,
  });
  const events: readonly LedgerEvent[] = [
    LAUNCH,
    frozenAt('select', 0, 'tool-gate', sha('a'), 'j-select'),
    frozenAt('support', 0, 'behaviour', sha('b'), 'j-support'),
  ];
  const statusOf =
    (views: Readonly<Record<string, JobView | JobRefusal>>) =>
    (id: string): Promise<JobView | JobRefusal> =>
      Promise.resolve(views[id] ?? { ok: false, reason: 'job_unknown', detail: `no job ${id}` });

  it('goes on when all is as the ledger recorded it', async () => {
    const status = statusOf({ 'j-select': view('j-select'), 'j-support': view('j-support') });
    expect(await iterationStartFault({ events, specSha256: sha('e'), status })).toBeNull();
  });

  it('ends stopped: specification changed when the specification reads another sha256', async () => {
    const status = statusOf({});
    expect(await iterationStartFault({ events, specSha256: sha('0'), status })).toEqual({
      result: 'stopped: specification changed',
      detail: `spec.json reads ${sha('0')}, not the launch's ${sha('e')}`,
    });
  });

  it('ends stopped: held-out set changed when a frozen set is discarded, unread or not its outputs', async () => {
    const run = (views: Readonly<Record<string, JobView | JobRefusal>>) =>
      iterationStartFault({ events, specSha256: sha('e'), status: statusOf(views) });
    const ok = view('j-select');
    expect(await run({ 'j-select': ok, 'j-support': view('j-support', { discarded: true }) })).toEqual({
      result: 'stopped: held-out set changed',
      detail: 'support.0: its job j-support is discarded',
    });
    expect(await run({ 'j-select': ok })).toEqual({
      result: 'stopped: held-out set changed',
      detail: 'support.0: its job j-support could not be read (job_unknown: no job j-support)',
    });
    const other = view('j-support', { outputs: [{ path: 'set.jsonl', size: 100, sha256: sha('c') }] });
    expect(await run({ 'j-select': ok, 'j-support': other })).toEqual({
      result: 'stopped: held-out set changed',
      detail: `support.0: its job j-support no longer holds the file of sha256 ${sha('b')} in its outputs`,
    });
    expect(await run({ 'j-select': view('j-select', { state: 'failed' }) })).toEqual({
      result: 'stopped: held-out set changed',
      detail: 'select.0: its job j-select is failed',
    });
  });

  it('throws on a ledger with no launch', async () => {
    await expect(iterationStartFault({ events: [], specSha256: sha('e'), status: statusOf({}) })).rejects.toThrow(
      'the ledger has no launch event',
    );
  });
});

describe("model training director: export-evals' and measure's one-of arguments (Answered 50)", () => {
  const out = 'space:eval/working.jsonl';
  it('gives export-evals exactly one of supplied and set', () => {
    expect(argumentsOf('export-evals', { supplied: '/roots/job/heldout/support', out }, [BASE])).toEqual({
      supplied: '/roots/job/heldout/support',
      out,
    });
    expect(argumentsOf('export-evals', { set: JOB_X, out }, [BASE])).toEqual({ set: JOB_X, out });
    const wrong = "export-evals's argument supplied or set must be given, exactly one: a supplied set or a frozen set";
    expect(() => argumentsOf('export-evals', { out }, [BASE])).toThrow(wrong);
    expect(() =>
      argumentsOf('export-evals', { supplied: '/roots/job/heldout/support', set: JOB_X, out }, [BASE]),
    ).toThrow(wrong);
  });

  it('gives measure the base alone, with an adapter, or a fused file, never both', () => {
    expect(argumentsOf('measure', { base: BASE, set: JOB_X }, [BASE])).toEqual({ base: BASE, set: JOB_X });
    expect(argumentsOf('measure', { base: BASE, set: JOB_X, fused: JOB_X }, [BASE])).toEqual({
      base: BASE,
      set: JOB_X,
      fused: JOB_X,
    });
    expect(() => argumentsOf('measure', { base: BASE, set: JOB_X, adapter: JOB_X, fused: JOB_X }, [BASE])).toThrow(
      "measure's argument adapter and fused are not given together: the base with an adapter, or a fused file",
    );
  });
});

// --- The director's turns (turns.ts; R2, R3, R13, R16, R25, R27; A1's director half, A25, A30) ---

describe("model training director's turns", () => {
  const sha = (c: string): string => c.repeat(64);
  const SET_JOB = 'aaaaaaaaaaaaaaaa';
  const SELECT_JOB = 'bbbbbbbbbbbbbbbb';
  const DEFAULTS = {
    recipe: {
      learningRate: 0.0001,
      rank: 16,
      alpha: 32,
      dropout: 0,
      epochs: 1,
      stopAfter: 600,
      maxSeqTokens: 4096,
      gradAccum: 1,
    },
    weights: 'attention' as const,
  };
  const PROFILE = {
    id: BASE,
    chatTemplateSha256: sha('9'),
    toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json' as const, end: null },
    stop: ['</s>'],
    loraTargets: { attention: ['q_proj'], mlp: ['up_proj'] },
    tensors: 531,
    quantisations: ['q8_0'] as [string],
    servedAs: 'q8_0',
  };
  /** A ledger at iteration 1's start: launched, one set frozen, its objective, the thresholds, iteration 0's rows. */
  const START: readonly LedgerEvent[] = [
    LAUNCH,
    frozenAt('select', 0, 'tool-gate', sha('a'), SELECT_JOB),
    objectiveOn('tool-gate.score', 'select', 0, 'above', 80.82),
    { event: 'thresholds', at: AT, values: { 'tool-gate.score@select.0': 0.376 } },
    { event: 'job', at: AT, iteration: 0, block: 'import-rows', job: SET_JOB, state: 'succeeded' },
  ];
  const PREDICT = 'PREDICT tool-gate.score@select up';
  const common = (block: string, given: Readonly<Record<string, string>>) => ({
    block,
    version: '1',
    given,
    peakGiB: 4,
  });

  /** A job of the scripted scheduler: its terminal state, result and sealed outputs, once started. */
  interface Scripted {
    readonly state?: JobView['state'];
    readonly result?: Readonly<Record<string, unknown>>;
    readonly outputs?: JobView['outputs'];
    readonly reason?: string;
  }

  /** Jobs answered at once, in the order started, from `script`; `known` are jobs of earlier deliveries. */
  class ScriptedJobs implements JobClient {
    readonly calls: string[] = [];
    readonly views = new Map<string, JobView>();
    /** A job whose discard is refused, when one is. */
    refuseDiscard: string | null = null;
    private started = 0;
    constructor(
      private readonly script: readonly (Scripted | JobRefusal)[],
      known: readonly JobView[] = [],
    ) {
      known.forEach((v) => this.views.set(v.id, v));
    }
    start(body: Parameters<JobClient['start']>[0]): Promise<StartAnswer> {
      this.calls.push(`start ${body.command} ${JSON.stringify(body.arguments)}`);
      const plan = this.script[this.started];
      this.started += 1;
      if (plan === undefined) throw new Error('ScriptedJobs: no job scripted');
      if ('ok' in plan) return Promise.resolve(plan);
      const id = `c0${String(this.started).padStart(14, '0')}`;
      const state = plan.state ?? 'succeeded';
      this.views.set(id, {
        ...view(id, body.command, state, T0),
        endedAt: new Date(T0 + HOUR).toISOString(),
        result: state === 'succeeded' ? (plan.result ?? null) : null,
        failure:
          state === 'succeeded' ? null : { exitCode: 1, signal: null, stderrTail: '', reason: plan.reason ?? state },
        outputs: plan.outputs ?? null,
      });
      return Promise.resolve({ ok: true, job: id, state: 'starting' });
    }
    status(id: string): Promise<JobView | JobRefusal> {
      this.calls.push(`status ${id}`);
      return Promise.resolve(this.views.get(id) ?? { ok: false, reason: 'job_unknown', detail: `no job ${id}` });
    }
    wait(id: string): Promise<JobView | JobRefusal> {
      this.calls.push(`wait ${id}`);
      return Promise.resolve(this.views.get(id) ?? { ok: false, reason: 'job_unknown', detail: `no job ${id}` });
    }
    cancel(): Promise<JobView | JobRefusal> {
      throw new Error('ScriptedJobs: cancel');
    }
    /** A job whose collect is refused, when one is. */
    refuseCollect: string | null = null;
    collect(id: string): Promise<{ readonly ok: true; readonly paths: readonly string[] } | JobRefusal> {
      this.calls.push(`collect ${id}`);
      if (id === this.refuseCollect)
        return Promise.resolve({ ok: false, reason: 'invalid_arguments', detail: 'space eval' });
      return Promise.resolve({ ok: true, paths: [] });
    }
    discard(id: string): Promise<{ readonly ok: true } | JobRefusal> {
      this.calls.push(`discard ${id}`);
      if (id === this.refuseDiscard)
        return Promise.resolve({ ok: false, reason: 'job_unknown', detail: `no job ${id}` });
      return Promise.resolve({ ok: true });
    }
  }

  const succeeded = (id: string, command: string, over: Partial<JobView> = {}): JobView => ({
    ...view(id, command, 'succeeded', T0),
    endedAt: new Date(T0 + HOUR).toISOString(),
    ...over,
  });
  const KNOWN: readonly JobView[] = [
    succeeded(SET_JOB, 'import_rows', { result: { tokens: 880_000 } }),
    succeeded(SELECT_JOB, 'validate_evals', { outputs: [{ path: 'set.jsonl', size: 100, sha256: sha('a') }] }),
  ];

  /** The ports a test holds: the ledger in memory, and every call the turns make. */
  function portsOf(
    jobs: JobClient,
    ledger: readonly LedgerEvent[],
    consulted: (member: string) => { ok: true } | { ok: false; reason: string } = () => ({ ok: true }),
    spec: unknown = null,
    served: Served = SERVED,
  ) {
    const events: LedgerEvent[] = [...ledger];
    const calls: string[] = [];
    const space = new Map<string, string>(served.space);
    let posts = 0;
    let chats = 0;
    const ports: TurnPorts = {
      jobs,
      clock: () => T0 + 2 * HOUR,
      events: () => Promise.resolve([...events]),
      append: (e) => {
        events.push(e);
        return Promise.resolve();
      },
      writeText: (name, text) => {
        calls.push(`writeText ${name} ${text}`);
        return Promise.resolve(`/channel/${name}`);
      },
      report: (html) => {
        calls.push(`report ${String(html.length > 0)}`);
        return Promise.resolve();
      },
      writeRecipe: (i, trained, arm) => {
        const of = arm === undefined ? '' : ` ${String(arm)}`;
        calls.push(`recipe ${String(i)}${of} ${JSON.stringify(trained)}`);
        const name = arm === undefined ? String(i) : `${String(i)}-arm-${String(arm)}`;
        return Promise.resolve(`/channel/recipes/iteration-${name}.json`);
      },
      consult: (member, text) => {
        calls.push(`consult ${member}\n${text}`);
        return Promise.resolve(consulted(member));
      },
      continueWith: (text) => {
        calls.push(`continueWith ${text}`);
        return Promise.resolve();
      },
      resume: (on) => {
        calls.push(`resume ${String(on)}`);
        return Promise.resolve();
      },
      say: (text) => {
        calls.push(`say ${text}`);
        return Promise.resolve();
      },
      readText: (name) => {
        const text = served.channel?.find(([n]) => n === name)?.[1];
        return text === undefined
          ? Promise.reject(new Error(`readText ${name}: no channel file in this test`))
          : Promise.resolve(text);
      },
      post: (text) => Promise.reject(new Error(`post ${text}: no card in this test`)),
      size: (units) => {
        calls.push(`size ${JSON.stringify(units)}`);
        return Promise.resolve();
      },
      readSpec: (job) => {
        calls.push(`readSpec ${job}`);
        return Promise.resolve(spec);
      },
      specFile: (job, path) => {
        calls.push(`specFile ${job} ${path}`);
        return Promise.resolve(`the text of ${path}`);
      },
      writeSpace: (name, file, text) => {
        calls.push(`writeSpace ${name} ${file} ${text}`);
        return Promise.resolve();
      },
      readSpace: (name, file) => Promise.reject(new Error(`readSpace ${name} ${file}: no space intake in this test`)),
      // R14 (2): nothing is left in the channel's shared space in these tests.
      shared: { mark: () => Promise.resolve(), sweep: () => Promise.resolve(null) },
      datasets: {
        search: (query) => Promise.reject(new Error(`search ${query}: no dataset routes in this test`)),
        stage: (request) => Promise.reject(new Error(`stage ${request.repo}: no dataset routes in this test`)),
      },
      runModels: {
        post: (body) => {
          calls.push(`serve ${JSON.stringify(body)}`);
          const server = served.servers[Math.min(posts, served.servers.length - 1)] as number | JobRefusal;
          posts += 1;
          if (typeof server !== 'number') return Promise.resolve(server);
          return Promise.resolve({ ok: true as const, model: `job ${body.job}/${body.path}`, server });
        },
        delete: (model) => {
          calls.push(`remove ${model}`);
          return Promise.resolve(served.removed);
        },
      },
      gateway: {
        chat: (request) => {
          chats += 1;
          calls.push(`chat ${request.model ?? 'none'} ${String(request.messages.length)}`);
          const server = served.answeredBy(chats);
          return Promise.resolve({
            ok: true,
            text: 'reply',
            toolCalls: [],
            measurement: { finishReason: 'stop', promptTokens: 10, completionTokens: 2, server },
          });
        },
      },
      measure: {
        read: (name) => Promise.resolve(new TextEncoder().encode(space.get(name) ?? '')),
        readText: (name) => Promise.resolve(space.get(name) ?? ''),
        write: (name, text) => {
          calls.push(`write ${name} ${String(text.split('\n').filter((l) => l !== '').length)} lines`);
          space.set(name, text);
          return Promise.resolve();
        },
        remove: (name) => {
          calls.push(`delete ${name}`);
          space.delete(name);
          return Promise.resolve();
        },
      },
    };
    return { ports, events, calls, space };
  }
  /** What R33's routes, the gateway and the space `measure` answer: each POST's server in turn (the last repeated). */
  interface Served {
    readonly servers: readonly (number | JobRefusal)[];
    readonly removed: { readonly ok: true } | JobRefusal;
    readonly answeredBy: (call: number) => number;
    readonly space: readonly (readonly [string, string])[];
    /** The channel space's files a member wrote, by name (a lab script, R7). */
    readonly channel?: readonly (readonly [string, string])[];
  }
  const SERVED: Served = { servers: [3], removed: { ok: true }, answeredBy: () => 3, space: [] };
  const FACTS: RunFacts = {
    module: 'model_training',
    profile: PROFILE,
    profiles: [BASE],
    resumable: (block) => block === 'train',
    defaults: DEFAULTS,
    chatTimeoutMs: 600_000,
    servedPeakGiB: 10.5,
    baseLicence: 'apache-2.0',
    compatible: { 'apache-2.0': { accepts: ['apache-2.0'], attribution: {} } },
  };
  const ENDED = (result: string): string[] => [`say ${result}`, 'resume false'];
  const resultOf = (events: readonly LedgerEvent[]) => endedWith(events);

  describe("an iteration's start (R2, A1's director half)", () => {
    /** R25: one iteration, and one served reading of select.0's 266 items — a serve, two chunks, score, removal, defects. */
    const SIZED = 'size {"iteration":1,"reading":6}';
    const inspected = (specSha: string): Scripted => ({
      result: { ...common('inspect', {}), bytes: 2048, count: 1 },
      outputs: [
        { path: 'result.json', size: 2, sha256: sha('1') },
        { path: 'spec.json', size: 2048, sha256: specSha },
      ],
    });

    it('records the inspect job and hands itself the next step when all is as the ledger recorded it', async () => {
      const jobs = new ScriptedJobs([inspected(sha('e'))], KNOWN);
      const { ports, events, calls } = portsOf(jobs, START);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(jobs.calls).toEqual([
        `start inspect {"spec":"/roots/job","copy":"space:measure/spec"}`,
        'wait c000000000000001',
        `status ${SELECT_JOB}`,
      ]);
      expect(kept(events).slice(START.length)).toEqual([
        {
          event: 'job',
          at: new Date(T0 + 2 * HOUR).toISOString(),
          iteration: 1,
          block: 'inspect',
          job: 'c000000000000001',
          state: 'succeeded',
        },
      ]);
      expect(calls).toEqual([SIZED, `continueWith ${NEXT}`]);
      expect(iterationStep(events, 1, 600_000)).toBe('strategist');
    });

    it('ends the run stopped: specification changed when the specification reads another sha256', async () => {
      const jobs = new ScriptedJobs([inspected(sha('0'))], KNOWN);
      const { ports, events, calls } = portsOf(jobs, START);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(resultOf(events)).toEqual({
        event: 'result',
        at: new Date(T0 + 2 * HOUR).toISOString(),
        result: 'stopped: specification changed',
        best: 0,
      });
      expect(calls).toEqual([SIZED, ...ENDED('stopped: specification changed')]);
    });

    it("ends the run stopped: held-out set changed when a frozen set's job is discarded or its outputs are not the ledger's", async () => {
      for (const changed of [{ discarded: true }, { outputs: [{ path: 'set.jsonl', size: 100, sha256: sha('c') }] }]) {
        const known = [
          KNOWN[0] as JobView,
          succeeded(SELECT_JOB, 'validate_evals', { outputs: KNOWN[1]?.outputs ?? null, ...changed }),
        ];
        const { ports, events, calls } = portsOf(new ScriptedJobs([inspected(sha('e'))], known), START);
        await new Turns(ports, FACTS).turn({ kind: 'next' });
        expect(resultOf(events)?.result).toBe('stopped: held-out set changed');
        expect(calls).toEqual([SIZED, ...ENDED('stopped: held-out set changed')]);
      }
    });

    it('throws when the inspect job sealed no spec.json, a defect and not a result', async () => {
      const jobs = new ScriptedJobs([{ ...inspected(sha('e')), outputs: [] }], KNOWN);
      const { ports } = portsOf(jobs, START);
      await expect(new Turns(ports, FACTS).turn({ kind: 'next' })).rejects.toThrow(
        'inspect job c000000000000001 sealed no spec.json',
      );
    });
  });

  describe('the strategist consulted (R3, R13, A25 one change, A24 result line)', () => {
    const AT_STRATEGIST: readonly LedgerEvent[] = [
      ...START,
      { event: 'job', at: AT, iteration: 1, block: 'inspect', job: 'cccccccccccccccc', state: 'succeeded' },
    ];
    /** The ask's line for the best so far, the base, before any iteration is better (Status mtN). */
    const BEST_0 = 'best so far: 0 (the parent of a change without ON)';
    const ASK1 = [
      'consult strategist',
      'training iteration 1 strategist try 1',
      'Pre-register iteration 1: one change and its predictions.',
      'objective tool-gate.score@select above 80.82, threshold 0.5',
      BEST_0,
    ].join('\n');
    const gather = (attempt: 1 | 2, tried: ConsultTry): TurnInput => ({
      kind: 'gather',
      tag: tagOf(1, 'strategist', attempt),
      tried,
    });

    const TRIED_1: PreregistrationEvent = {
      event: 'preregistration',
      at: AT,
      iteration: 1,
      parent: 0,
      kind: 'weights',
      target: 'mlp',
      value: null,
      actsOn: null,
      predictions: { 'tool-gate.score@select': 'up' },
      sweep: null,
      text: 'MLP.',
      trained: { ...DEFAULTS, weights: 'mlp' },
    };
    const VERDICT_1: LedgerEvent = {
      event: 'verdict',
      at: AT,
      iteration: 1,
      numbers: { 'tool-gate.score@select.0': 70 },
      met: [],
      missed: ['tool-gate.score@select.0'],
      better: false,
      finding: null,
      cause: 'It forgot.',
      wallClockHours: 7,
      gpuHours: 6,
    };
    const INSPECTED_2: LedgerEvent = {
      event: 'job',
      at: AT,
      iteration: 2,
      block: 'inspect',
      job: 'cccccccccccccccc',
      state: 'succeeded',
    };

    it('asks the strategist with its tag line, the objectives and the ledger', async () => {
      const { ports, calls } = portsOf(new ScriptedJobs([], KNOWN), AT_STRATEGIST);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(calls).toEqual([ASK1]);
    });

    it("gives the strategist an imported finding's id and key, marked imported, and nothing else of it (R35, A38)", async () => {
      const imported: LedgerEvent = {
        event: 'imported',
        at: AT,
        finding: {
          id: 'i-1',
          key: 'data/remove-rows:answer-at-start/tool-gate.score@select/up',
          source: { path: 'input/ITERATIONS.md', sha256: 'b'.repeat(64) },
        },
      };
      const [launched, ...rest] = AT_STRATEGIST;
      const { ports, calls } = portsOf(new ScriptedJobs([], KNOWN), [launched as LedgerEvent, imported, ...rest]);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(calls).toEqual([
        ASK1.replace(
          BEST_0,
          `imported finding i-1 data/remove-rows:answer-at-start/tool-gate.score@select/up (imported, not measured)\n${BEST_0}`,
        ),
      ]);
    });

    it('gives the strategist each notes file the notes event gave, by its path and text, and none it withheld (R36, Answered 78)', async () => {
      const notes: LedgerEvent = {
        event: 'notes',
        at: AT,
        files: [
          { path: 'notes.md', given: true },
          { path: 'held.md', given: false, code: 'matches-a-held-out-item' },
        ],
      };
      const spec = 'c0000000000000aa';
      const inspected: LedgerEvent = {
        event: 'job',
        at: AT,
        iteration: 0,
        block: 'inspect',
        job: spec,
        state: 'succeeded',
        of: 'spec',
      };
      const [launched, ...rest] = AT_STRATEGIST;
      const ledger = [inspected, launched as LedgerEvent, ...rest, notes];
      const { ports, calls } = portsOf(new ScriptedJobs([], KNOWN), ledger);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(calls).toEqual([
        `specFile ${spec} notes.md`,
        `${ASK1}\nnotes notes.md, screened against every held-out set; a row-influence figure in it is first order, ` +
          "-(grad loss(row) · grad metric) over the adapter's weights, the metric a mean log probability, so a change " +
          'per unit step, scaled by no learning rate:\nthe text of notes.md',
      ]);
    });

    it('pre-registers a verified recipe change on the best, with what it trains, and goes on', async () => {
      const { ports, events, calls } = portsOf(new ScriptedJobs([], KNOWN), AT_STRATEGIST);
      const answer = `CAUSE 1: "It forgot."; this change is not that one\nCHANGE recipe learningRate = 0.00005\n${PREDICT}\nSlower.`;
      await new Turns(ports, FACTS).turn(gather(1, { kind: 'answer', text: answer }));
      expect(events.slice(AT_STRATEGIST.length)).toEqual([
        {
          event: 'preregistration',
          at: new Date(T0 + 2 * HOUR).toISOString(),
          iteration: 1,
          parent: 0,
          kind: 'recipe',
          target: 'learningRate',
          value: 0.00005,
          actsOn: null,
          predictions: { 'tool-gate.score@select': 'up' },
          sweep: null,
          text: 'Slower.',
          trained: { ...DEFAULTS, recipe: { ...DEFAULTS.recipe, learningRate: 0.00005 } },
        },
      ]);
      expect(calls).toEqual([`continueWith ${NEXT}`]);
    });

    // Every re-ask gives the answer's grammar whole, the sweep's form on a line of its own (the strategy cases' tenth
    // run, Status mtF: a seed sweep was twice written out of its form); the CAUSE line only once the ledger has a cause.
    const FORM_LINES = [
      'CHANGE <kind> <target> [= <value>, for a recipe field] [ON <finding id>]',
      "or, in that line's place and on a line of its own: SWEEP seed <number of arms> [ON <finding id>], or SWEEP " +
        '<recipe field> <v1>,<v2>,… [ON <finding id>]',
      'PREDICT <measure>@<set> <up, down or same>, one line for each objective above',
      '<one line of reason>',
    ];
    const CAUSE_FORM =
      'CAUSE <n>: "<the words of iteration n\'s cause>"; <why the change does not repeat what it blames>';

    it("gives the CAUSE line's form first in a re-ask once the ledger holds a cause", () => {
      const ask = strategistAsk([VERDICT_1], 2, 2, 'the answer ends with no line of reason', []).split('\n');
      const at = ask.findIndex((l) => l.startsWith('Your last answer was refused'));
      expect(ask.slice(at)).toEqual([
        'Your last answer was refused: the answer ends with no line of reason. Answer again in your forms; your last ' +
          'lines are exactly these, each <…> yours to fill:',
        CAUSE_FORM,
        ...FORM_LINES,
      ]);
    });

    it('asks once more when the target is temperature, outside the vocabulary, and a second miss ends the run malformed', async () => {
      const { ports, events, calls } = portsOf(new ScriptedJobs([], KNOWN), AT_STRATEGIST);
      const turns = new Turns(ports, FACTS);
      const wrong = { kind: 'answer' as const, text: `CHANGE recipe temperature = 0.2\n${PREDICT}\nHotter.` };
      await turns.turn(gather(1, wrong));
      expect(calls).toEqual([
        [
          'consult strategist',
          'training iteration 1 strategist try 2',
          'Pre-register iteration 1: one change and its predictions.',
          'objective tool-gate.score@select above 80.82, threshold 0.5',
          'best so far: 0 (the parent of a change without ON)',
          'Your last answer was refused: recipe temperature is not of the vocabulary. Answer again in your forms; ' +
            'your last lines are exactly these, each <…> yours to fill:',
          ...FORM_LINES,
        ].join('\n'),
      ]);
      expect(events).toHaveLength(AT_STRATEGIST.length);
      await turns.turn(gather(2, wrong));
      expect(resultOf(events)?.result).toBe('stopped: consult strategist (malformed)');
      expect(calls.slice(1)).toEqual(ENDED('stopped: consult strategist (malformed)'));
    });

    it('refuses a change already tried on that parent, asking once more', async () => {
      const reordered: readonly LedgerEvent[] = [...START, TRIED_1, VERDICT_1, huntedNone(1), INSPECTED_2];
      const { ports, calls } = portsOf(new ScriptedJobs([], KNOWN), reordered);
      const turn: TurnInput = {
        kind: 'gather',
        tag: tagOf(2, 'strategist', 1),
        tried: {
          kind: 'answer',
          text: `CAUSE 1: "It forgot."; this change is not that one\nCHANGE weights mlp\n${PREDICT}\nMLP again.`,
        },
      };
      await new Turns(ports, FACTS).turn(turn);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('training iteration 2 strategist try 2');
      // Each iteration gives its change, its parent and what it trained (the strategy cases' fifth run, 2026-12-02,
      // Status mtA: with none, a strategist proposed `epochs = 2` as more training of a parent that trained 33).
      expect(calls[0]).toContain(
        'iteration 1: change weights mlp on 0; trained {"learningRate":0.0001,"rank":16,"alpha":32,"dropout":0,' +
          '"epochs":1,"stopAfter":600,"maxSeqTokens":4096,"gradAccum":1} weights mlp; ' +
          '{"tool-gate.score@select.0":70}; not better; no finding; cause: It forgot.',
      );
      expect(calls[0]).toContain('Your last answer was refused: weights mlp was tried on this parent already.');
    });

    // The blind review's finding (2026-12-02, Status mtN): the strategist could not tell which iteration a change
    // without ON trains from. Each objective's threshold, each verdict's better and the best so far, by R3a's own
    // function.
    it("gives each objective's threshold, each verdict's better, and the best so far by bestIteration", () => {
      const verdict = (iteration: number, better: boolean): LedgerEvent => ({ ...VERDICT_1, iteration, better });
      const events: readonly LedgerEvent[] = [
        objectiveOn('tool-gate.score', 'select', 0, 'above', 80),
        verdict(1, false),
        verdict(2, true),
        verdict(3, false),
      ];
      const ask = strategistAsk(events, 4, 1, null, []).split('\n');
      expect(ask.slice(2, 7)).toEqual([
        'objective tool-gate.score@select above 80, threshold 0.5',
        'iteration 1: {"tool-gate.score@select.0":70}; not better; no finding; cause: It forgot.',
        'iteration 2: {"tool-gate.score@select.0":70}; better; no finding; cause: It forgot.',
        'iteration 3: {"tool-gate.score@select.0":70}; not better; no finding; cause: It forgot.',
        'best so far: 2 (the parent of a change without ON)',
      ]);
      expect(bestIteration(events)).toBe(2);
      expect(strategistAsk(events.slice(0, 2), 2, 1, null, []).split('\n')[4]).toBe(
        'best so far: 0 (the parent of a change without ON)',
      );
    });

    // The blind review of after-6 (2026-12-02, Status mtB): a loop-gate share was not defined, the notes' shape words
    // were not the vocabulary's names, and a row-influence figure's units were unsaid.
    it("defines a loop-gate objective's share and mean-gap once, as measure.py takes them", async () => {
      const events: readonly LedgerEvent[] = [
        objectiveOn('loop-gate.stop.share', 'positions', 0, 'at least', 90),
        objectiveOn('loop-gate.v2text.mean-gap', 'positions', 0, 'at least', -0.02),
      ];
      const lines = strategistAsk(events, 1, 1, null, []).split('\n');
      expect(lines.slice(2, 5)).toEqual([
        'objective loop-gate.stop.share@positions at least 90, threshold 0.5',
        'objective loop-gate.v2text.mean-gap@positions at least -0.02, threshold 0.5',
        "a loop-gate group's share is the percent of its positions in the bar, a position in it when its sign times " +
          "the model's reading less the base's is at least -0.02 (stop: P(stop), +1; call: P(call), +1; v2text: " +
          'P(call), -1); its mean-gap is the mean of that signed difference',
      ]);
      expect(strategistAsk([objectiveOn('tool-gate.score', 'select', 0, 'above', 80)], 1, 1, null, [])).not.toContain(
        'share is',
      );
      // The tolerance and the signs are measure.py's own.
      const measure = await readFile(
        join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train', 'blocks', 'measure.py'),
        'utf8',
      );
      expect([measure.includes('\nTOLERANCE = 0.02\n'), measure.includes('"v2text": ("pCall", -1)')]).toEqual([
        true,
        true,
      ]);
    });

    // "text alone" is the influence block's `text` group, which pools both answer shapes (blocks/influence.py
    // `target_shape`): its figure is never one shape's (the lead's order after run 10, Status mtF).
    it("names the vocabulary's shape for a note's shape words, and gives a row-influence figure's units", () => {
      const text =
        'A row of one call alone raises P(call) by +10; a row of text then a call lowers it; a row of text alone lowers it.';
      const lines = strategistAsk([], 1, 1, null, [{ path: 'notes.md', text }]).split('\n');
      const at = lines.findIndex((l) => l.startsWith('notes notes.md'));
      expect(lines.slice(at, at + 2)).toEqual([
        'notes notes.md, screened against every held-out set; a row-influence figure in it is first order, ' +
          "-(grad loss(row) · grad metric) over the adapter's weights, the metric a mean log probability, so a change " +
          'per unit step, scaled by no learning rate:',
        'A row of one call alone (`call`) raises P(call) by +10; a row of text then a call (`text-and-call`) lowers ' +
          'it; a row of text alone (rows of both shapes together, `answer-at-start` and `answer-after-result`; not ' +
          'measured per shape) lowers it.',
      ]);
    });

    it("gives an iteration's recipe value, seed and sweep, and none of its pre-registration's prose", () => {
      const recipe = { ...DEFAULTS.recipe, epochs: 33 };
      const pre = (iteration: number, fields: Partial<PreregistrationEvent>): PreregistrationEvent => ({
        ...TRIED_1,
        iteration,
        parent: iteration - 1,
        text: 'Prose the strategist is not given.',
        ...fields,
      });
      const verdict = (iteration: number): LedgerEvent => ({ ...VERDICT_1, iteration });
      const events: readonly LedgerEvent[] = [
        ...START,
        pre(1, { kind: 'recipe', target: 'epochs', value: 33, trained: { recipe, weights: 'attention', seed: 46 } }),
        {
          event: 'job',
          at: AT,
          iteration: 1,
          block: 'train',
          job: 'a1',
          state: 'succeeded',
          steps: 150,
          stopAfterBound: true,
        },
        verdict(1),
        pre(2, {
          kind: 'seed',
          target: 'seed',
          sweep: { over: 'seed', arms: 4, values: [1, 2, 3, 4] },
          trained: { recipe, weights: 'attention', seed: 46 },
        }),
        verdict(2),
        pre(3, {
          kind: 'recipe',
          target: 'rank',
          sweep: { over: 'rank', arms: 2, values: [4, 32] },
          trained: { recipe, weights: 'attention+mlp' },
        }),
        {
          event: 'job',
          at: AT,
          iteration: 3,
          block: 'train',
          job: 'a3',
          state: 'succeeded',
          steps: 60,
          stopAfterBound: false,
        },
        verdict(3),
      ];
      const lines = strategistAsk(events, 4, 1, null, []).split('\n');
      const json = JSON.stringify(recipe);
      expect(lines.filter((l) => l.startsWith('iteration '))).toEqual([
        `iteration 1: change recipe epochs = 33 on 0; trained ${json} weights attention seed 46, 150 steps (stopAfter bound; epochs inert); {"tool-gate.score@select.0":70}; not better; no finding; cause: It forgot.`,
        `iteration 2: SWEEP seed 4 on 1; trained ${json} weights attention seed 46; {"tool-gate.score@select.0":70}; not better; no finding; cause: It forgot.`,
        `iteration 3: SWEEP rank 4,32 on 2; trained ${json} weights attention+mlp, 60 steps; {"tool-gate.score@select.0":70}; not better; no finding; cause: It forgot.`,
      ]);
      expect(lines.join('\n')).not.toContain('Prose');
    });

    it("settles the previous iteration's standing and ends the run when its budget of iterations is used", async () => {
      const launch: LedgerEvent = {
        event: 'launch',
        at: AT,
        spec: { sha256: sha('e') },
        stallIterations: 5,
        ceiling: null,
        budget: { iterations: 1, wallClockHours: null, gpuHours: null },
      };
      const ledger: readonly LedgerEvent[] = [
        launch,
        ...START.slice(1),
        TRIED_1,
        VERDICT_1,
        huntedNone(1),
        INSPECTED_2,
      ];
      const { ports, events, calls } = portsOf(new ScriptedJobs([], KNOWN), ledger);
      const answer = `CAUSE 1: "It forgot."; this change is not that one\nCHANGE weights attention+mlp\n${PREDICT}\nBoth.`;
      await new Turns(ports, FACTS).turn({
        kind: 'gather',
        tag: tagOf(2, 'strategist', 1),
        tried: { kind: 'answer', text: answer },
      });
      const at = new Date(T0 + 2 * HOUR).toISOString();
      expect(events.slice(ledger.length).map((e) => e.event)).toEqual(['preregistration', 'standing', 'result']);
      expect(events[ledger.length + 1]).toEqual({ event: 'standing', at, iteration: 1, standing: 'counted', by: 2 });
      expect(resultOf(events)).toEqual({
        event: 'result',
        at,
        result: 'objectives not met: budget (iterations)',
        best: 0,
      });
      expect(calls).toEqual(ENDED('objectives not met: budget (iterations); best iteration 0'));
    });

    it('ends the run stopped: insufficient resources when the consult is refused for memory', async () => {
      const refused = () => ({ ok: false as const, reason: 'insufficient_resources' });
      const { ports, events, calls } = portsOf(new ScriptedJobs([], KNOWN), AT_STRATEGIST, refused);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(resultOf(events)?.result).toBe('stopped: insufficient resources');
      expect(calls).toEqual([ASK1, ...ENDED('stopped: insufficient resources')]);
    });

    it('ends the run stopped: consult strategist (timeout) when both tries pass their bound', async () => {
      const { ports, events, calls } = portsOf(new ScriptedJobs([], KNOWN), AT_STRATEGIST);
      const turns = new Turns(ports, FACTS);
      await turns.turn(gather(1, { kind: 'timeout' }));
      expect(calls[0]).toContain('Your last answer was refused: the consult passed its bound.');
      await turns.turn(gather(2, { kind: 'timeout' }));
      expect(resultOf(events)?.result).toBe('stopped: consult strategist (timeout)');
      expect(calls.slice(1)).toEqual(ENDED('stopped: consult strategist (timeout)'));
    });

    it("changes nothing on a gather of another iteration's or another member's consult", async () => {
      const { ports, events, calls } = portsOf(new ScriptedJobs([], KNOWN), AT_STRATEGIST);
      const turns = new Turns(ports, FACTS);
      const answer = {
        kind: 'answer' as const,
        text: `CAUSE 1: "It forgot."; this change is not that one\nCHANGE weights mlp\n${PREDICT}\nMLP.`,
      };
      await turns.turn({ kind: 'gather', tag: tagOf(2, 'strategist', 1), tried: answer });
      await turns.turn({ kind: 'gather', tag: tagOf(1, 'analyst', 1), tried: answer });
      await turns.turn({ kind: 'gather', tag: 'training iteration 1 strategist try 3', tried: answer });
      expect(events).toHaveLength(AT_STRATEGIST.length);
      expect(calls).toEqual([]);
    });
  });

  describe('train, fuse and quantise (R13, R16, R27, A30 folders, A41)', () => {
    const PREREG: LedgerEvent = {
      event: 'preregistration',
      at: AT,
      iteration: 1,
      parent: 0,
      kind: 'weights',
      target: 'mlp',
      value: null,
      actsOn: null,
      predictions: { 'tool-gate.score@select': 'up' },
      sweep: null,
      text: 'MLP.',
      trained: { ...DEFAULTS, weights: 'mlp' },
    };
    const AT_TRAIN: readonly LedgerEvent[] = [
      ...START,
      { event: 'job', at: AT, iteration: 1, block: 'inspect', job: 'cccccccccccccccc', state: 'succeeded' },
      PREREG,
    ];
    const TRAIN_JOB = 'c000000000000001';
    const trained = {
      result: {
        ...common('train', { set: SET_JOB }),
        tokens: 880_000,
        checkpoints: 6,
        steps: 150,
        stopAfterBound: true,
      },
    };
    const fused = (tensors: number) => ({
      result: { ...common('fuse', { adapter: TRAIN_JOB }), tensors, chatTemplateSha256: sha('9') },
    });
    const quantised = (template: string) => ({
      result: {
        ...common('quantise', { fused: TRAIN_JOB }),
        chatTemplateSha256: template,
        quantisation: 'q8_0',
        engine: { id: 'llama.cpp-b8240', commit: '620d2225c' },
      },
    });

    it('starts a train job that passed its bound again with the manifest bound alone once continued (R3b, R24, A27 continue)', async () => {
      const EARLIER = 'c0ffffffffffffff';
      const earlier: LedgerEvent = {
        event: 'job',
        at: AT,
        iteration: 0,
        block: 'train',
        job: EARLIER,
        state: 'succeeded',
      };
      const known = [...KNOWN, succeeded(EARLIER, 'train', { result: { tokens: 1000 } })];
      const bounded = new ScriptedJobs([trained], known);
      await new Turns(portsOf(bounded, [earlier, ...AT_TRAIN]).ports, FACTS).turn({ kind: 'next' });
      // R3b: the director's own bound is read from this run's succeeded train jobs.
      expect(bounded.calls.filter((c) => c === `status ${EARLIER}`)).toEqual([`status ${EARLIER}`]);
      const stopped = 'stopped: time (train)';
      const lifted = new ScriptedJobs([trained], known);
      await new Turns(
        portsOf(lifted, [
          earlier,
          ...AT_TRAIN,
          { event: 'result', at: AT, result: stopped, best: 0 },
          { event: 'continued', at: AT, result: stopped },
        ]).ports,
        FACTS,
      ).turn({ kind: 'next' });
      expect(lifted.calls.filter((c) => c === `status ${EARLIER}`)).toEqual([]);
      expect(lifted.calls.filter((c) => c.startsWith('start'))).toEqual([
        `start train {"base":"${BASE}","set":"${SET_JOB}","recipe":"/channel/recipes/iteration-1.json"}`,
      ]);
      // Once a train job has ended after the continue, the next is bounded by the director again.
      const again = new ScriptedJobs([trained], known);
      await new Turns(
        portsOf(again, [
          { event: 'result', at: AT, result: stopped, best: 0 },
          { event: 'continued', at: AT, result: stopped },
          earlier,
          ...AT_TRAIN,
        ]).ports,
        FACTS,
      ).turn({ kind: 'next' });
      expect(again.calls.filter((c) => c === `status ${EARLIER}`)).toEqual([`status ${EARLIER}`]);
    });

    it('trains the pre-registered recipe on the parent set, fuses its adapter as a job argument, and quantises the fused file', async () => {
      const jobs = new ScriptedJobs([trained, fused(531)], KNOWN);
      const { ports, events, calls } = portsOf(jobs, AT_TRAIN);
      const turns = new Turns(ports, FACTS);
      await turns.turn({ kind: 'next' });
      // The fuse's adapter is the train job's id, a `job` argument (R27), never a path.
      await turns.turn({ kind: 'next' });
      expect(jobs.calls.filter((c) => c.startsWith('start'))).toEqual([
        `start train {"base":"${BASE}","set":"${SET_JOB}","recipe":"/channel/recipes/iteration-1.json"}`,
        `start fuse {"base":"${BASE}","adapter":"${TRAIN_JOB}"}`,
      ]);
      expect(calls).toEqual([
        `recipe 1 ${JSON.stringify({ ...DEFAULTS, weights: 'mlp' })}`,
        `continueWith ${NEXT}`,
        `continueWith ${NEXT}`,
      ]);
      expect(kept(events).slice(AT_TRAIN.length)).toEqual([
        {
          event: 'job',
          at: new Date(T0 + 2 * HOUR).toISOString(),
          iteration: 1,
          block: 'train',
          job: TRAIN_JOB,
          state: 'succeeded',
          hours: 1,
          // What the job trained, from its result, for the strategist's ask (Status mtE).
          steps: 150,
          stopAfterBound: true,
        },
        {
          event: 'job',
          at: new Date(T0 + 2 * HOUR).toISOString(),
          iteration: 1,
          block: 'fuse',
          job: 'c000000000000002',
          state: 'succeeded',
        },
      ]);
      expect(iterationStep(events, 1, 600_000)).toBe('quantise');
    });

    it('ends the run stopped: block fuse failed when the fused file has another tensor count', async () => {
      const jobs = new ScriptedJobs([trained, fused(530)], KNOWN);
      const { ports, events, calls } = portsOf(jobs, AT_TRAIN);
      const turns = new Turns(ports, FACTS);
      await turns.turn({ kind: 'next' });
      await turns.turn({ kind: 'next' });
      expect(resultOf(events)?.result).toBe('stopped: block fuse failed (530 tensors against 531)');
      expect(calls.slice(2)).toEqual(ENDED('stopped: block fuse failed (530 tensors against 531)'));
    });

    it("ends the run stopped: block quantise failed (chat template …) when the GGUF's template is not the profile's", async () => {
      const fuseJob = 'dddddddddddddddd';
      const ledger: readonly LedgerEvent[] = [
        ...AT_TRAIN,
        { event: 'job', at: AT, iteration: 1, block: 'train', job: 'eeeeeeeeeeeeeeee', state: 'succeeded', hours: 1 },
        { event: 'job', at: AT, iteration: 1, block: 'fuse', job: fuseJob, state: 'succeeded' },
      ];
      const q = { result: { ...quantised(sha('1')).result, given: { fused: fuseJob } } };
      const jobs = new ScriptedJobs([q], KNOWN);
      const { ports, events, calls } = portsOf(jobs, ledger);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(jobs.calls[0]).toBe(`start quantise {"fused":"${fuseJob}"}`);
      const line = `stopped: block quantise failed (chat template ${sha('1')} against ${sha('9')})`;
      expect(resultOf(events)?.result).toBe(line);
      expect(calls).toEqual(ENDED(line));
    });

    it("ends the run with the block's line when train's result was given other jobs than the director passed", async () => {
      const wrong = { result: { ...trained.result, given: { set: SELECT_JOB } } };
      const { ports, events } = portsOf(new ScriptedJobs([wrong], KNOWN), AT_TRAIN);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(resultOf(events)?.result).toBe(
        `stopped: block train failed (result: the result was given {"set":"${SELECT_JOB}"}, not {"set":"${SET_JOB}"})`,
      );
    });

    it('ends the run stopped: insufficient resources when the train job is refused admission', async () => {
      const refused: JobRefusal = { ok: false, reason: 'insufficient_resources', detail: 'needs 354 GiB, 120 free' };
      const { ports, events, calls } = portsOf(new ScriptedJobs([refused], KNOWN), AT_TRAIN);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(resultOf(events)?.result).toBe('stopped: insufficient resources');
      expect(calls.slice(1)).toEqual(ENDED('stopped: insufficient resources'));
    });

    it("records a train job's refusal for memory in the ledger, the scheduler's detail unchanged (R6, A9 memory)", async () => {
      const detail = 'insufficient resources: train needs 354 GiB and 100 GiB is free (owner-deepseek 305.0 GiB)';
      const refused: JobRefusal = { ok: false, reason: 'insufficient_resources', detail };
      const jobs = new ScriptedJobs([refused], KNOWN);
      const { ports, events, calls } = portsOf(jobs, AT_TRAIN);
      await new Turns(ports, FACTS).turn({ kind: 'next' });
      expect(resultOf(events)).toEqual({
        event: 'result',
        at: expect.any(String) as unknown,
        result: 'stopped: insufficient resources',
        best: 0,
        detail,
      });
      expect(parseLedger(events.map((e) => JSON.stringify(e)).join('\n')).at(-1)).toEqual(resultOf(events));
      expect(jobs.calls.filter((c) => c.startsWith('start ')).map((c) => c.split(' ')[1])).toEqual(['train']);
      expect(calls.slice(1)).toEqual(ENDED('stopped: insufficient resources'));
    });
  });

  describe('the launch, the rows, the preparation and parity (units 1 to 4, R1, R2, R10, R14, R28, Answered 52)', () => {
    const NOW = new Date(T0 + 2 * HOUR).toISOString();
    const SPEC = {
      base: BASE,
      objectives: [
        { measure: 'loop-gate.stop.share', set: 'positions', compare: 'at least', value: 90 },
        {
          measure: 'loop-gate.stop.mean-gap',
          set: 'positions',
          compare: 'within',
          base: true,
          tolerance: 0.02,
          noise: 0.005,
        },
      ],
      methods: ['lora-sft'],
      evals: {
        supplied: [{ id: 'positions', kind: 'loop-gate', folder: 'heldout/positions' }],
        update: [],
        write: [],
        public: false,
        maxNewSets: 0,
      },
      data: { train: 'train', licence: 'owned', publicLicences: [] },
      release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
      notes: 'notes.md',
    };
    const NONE = { added: 0, removed: 0, replaced: 0 };
    const SHAPES = {
      call: NONE,
      'answer-at-start': NONE,
      'answer-after-result': NONE,
      'text-and-call': NONE,
      other: NONE,
    };
    const id = (n: number): string => `c0${String(n).padStart(14, '0')}`;
    const ROWS = id(5);
    const PARITY = id(10);
    const reading = (share: number, gap: number): Scripted => ({
      result: {
        ...common('measure', { set: id(7) }),
        set: { id: 'positions', version: 0, sha256: sha('d'), items: 400 },
        numbers: { 'loop-gate.stop.share': share, 'loop-gate.stop.mean-gap': gap, 'loop-gate.call.mean-gap': 0.3 },
        positions: scorePositions(400),
      },
    });
    /** The scheduler's answers, one a delivery, in the order the units start them. */
    const SCRIPT: readonly Scripted[] = [
      {
        result: { ...common('inspect', {}), bytes: 2048, count: 1 },
        outputs: [{ path: 'spec.json', size: 2048, sha256: sha('e') }],
      },
      { result: { ...common('inspect', {}), bytes: 9_000_000, count: 1000 } },
      { result: { ...common('inspect', {}), bytes: 80_000, count: 400 } },
      { result: { ...common('inspect', {}), bytes: 0, count: 0 } },
      { result: { ...common('import-rows', {}), rows: 1000, tokens: 880_000, shapes: SHAPES } },
      { result: { ...common('review-data', { set: ROWS }), checked: 1000, refused: 0 } },
      {
        result: {
          ...common('validate-evals', { train: ROWS }),
          set: { id: 'positions', version: 0, kind: 'loop-gate', items: 400 },
          dropped: {},
          assertions: {},
        },
        outputs: [
          { path: 'result.json', size: 10, sha256: sha('1') },
          { path: 'set.jsonl', size: 80_000, sha256: sha('d') },
        ],
      },
      { result: { ...common('leak', { set: ROWS, 'frozen.1': id(7) }), matches: 0 } },
      { result: { ...common('screen', { 'frozen.1': id(7) }), match: false } },
      { result: { ...common('parity', {}), tensors: 531 } },
      {
        result: {
          ...common('quantise', { parity: PARITY }),
          chatTemplateSha256: sha('9'),
          quantisation: 'q8_0',
          engine: { id: 'llama-cpp', commit: '620d2225c' },
        },
      },
      reading(91, 0.1),
      reading(93, 0.12),
      reading(92, 0.11),
    ];

    /** Runs `deliveries` deliveries of the units from `ledger` with `script`; the ports and every ledger on the way. */
    async function run(
      script: readonly (Scripted | JobRefusal)[],
      deliveries: number,
      ledger: readonly LedgerEvent[] = [],
      over: {
        readonly known?: readonly JobView[];
        readonly served?: Served;
        readonly spec?: unknown;
        readonly facts?: RunFacts;
      } = {},
    ) {
      const jobs = new ScriptedJobs(script, over.known);
      const held = portsOf(jobs, ledger, undefined, over.spec ?? SPEC, over.served);
      const turns = new Turns(held.ports, over.facts ?? FACTS);
      const ledgers: (readonly LedgerEvent[])[] = [];
      /** The ledger after delivery `k`, counted from 0. */
      const after = (k: number): readonly LedgerEvent[] => {
        const ledger = ledgers[k];
        if (ledger === undefined) throw new Error(`no delivery ${String(k)} was run`);
        return ledger;
      };
      for (let i = 0; i < deliveries; i += 1) {
        await turns.turn({ kind: 'next' });
        ledgers.push([...held.events]);
      }
      return { ...held, jobs, after };
    }
    const job = (n: number, block: string, extra: Partial<JobEvent> = {}): LedgerEvent => ({
      event: 'job',
      at: NOW,
      iteration: 0,
      block,
      job: id(n),
      state: 'succeeded',
      ...extra,
    });

    it('launches, inspects, imports and reviews the rows, freezes the supplied set, leaks, screens, and reads the base three times', async () => {
      const { jobs, calls, events } = await run(SCRIPT, SCRIPT.length + 2);
      expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
        `start inspect {"spec":"/roots/job","copy":"space:measure/spec"}`,
        'start inspect {"target":"/roots/job/train"}',
        'start inspect {"target":"/roots/job/heldout/positions"}',
        'start inspect {"target":"/roots/job/input","intake":"space:intake/listing"}',
        `start import_rows {"rows":"/roots/job/train","base":"${BASE}"}`,
        `start review_data {"set":"${ROWS}"}`,
        `start validate_evals {"spec":"${SPEC_TARGET}","set":"positions","version":0,"draft":"/roots/job/heldout/positions","train":"${ROWS}","base":"${BASE}","dropped":"space:eval/dropped/positions.0"}`,
        `start leak {"set":"${ROWS}","frozen":["${id(7)}"]}`,
        `start screen {"text":"/roots/job/notes.md","frozen":["${id(7)}"]}`,
        `start parity {"base":"${BASE}"}`,
        `start quantise {"parity":"${PARITY}"}`,
        `start measure {"base":"${BASE}","set":"${id(7)}"}`,
        `start measure {"base":"${BASE}","set":"${id(7)}"}`,
        `start measure {"base":"${BASE}","set":"${id(7)}"}`,
      ]);
      expect(calls.filter((c) => !c.startsWith('continueWith'))).toEqual([
        `readSpec ${id(1)}`,
        `say ${NO_CEILING}\nlaunched: ${BASE}, 2 objectives; at most 104 keys an iteration can teach`,
        'resume true',
        ...Array.from({ length: 6 }, () => `readSpec ${id(1)}`),
        'size {"evalset":1}',
        ...Array.from({ length: 3 }, () => `readSpec ${id(1)}`),
        // The screened notes' text read from the specification's inspect, its size within R36's bound (Answered 78).
        `specFile ${id(1)} notes.md`,
        `readSpec ${id(1)}`,
        'size {"reading":3}',
        ...Array.from({ length: 5 }, () => `readSpec ${id(1)}`),
      ]);
      expect(calls.filter((c) => c === `continueWith ${NEXT}`)).toHaveLength(SCRIPT.length + 2);
      const share = (r: number, x: number, g: number) =>
        job(11 + r, 'measure', {
          of: 'positions.0',
          reading: r,
          numbers: {
            'loop-gate.stop.share@positions.0': x,
            'loop-gate.stop.mean-gap@positions.0': g,
            'loop-gate.call.mean-gap@positions.0': 0.3,
          },
          hours: 1,
        });
      expect(kept(events)).toEqual([
        job(1, 'inspect', { of: 'spec' }),
        { event: 'launch', at: NOW, spec: { sha256: sha('e') }, stallIterations: 5, ceiling: null, budget: null },
        job(2, 'inspect', { of: 'rows' }),
        job(3, 'inspect', { of: 'positions' }),
        job(4, 'inspect', { of: 'input', files: 0 }),
        job(5, 'import-rows', { of: 'rows' }),
        job(6, 'review-data', { of: 'rows' }),
        job(7, 'validate-evals', { of: 'positions.0' }),
        {
          event: 'frozen',
          at: NOW,
          set: 'positions',
          version: 0,
          kind: 'loop-gate',
          items: 400,
          sha256: sha('d'),
          job: id(7),
          written: false,
        },
        { event: 'prepared', at: NOW, sets: ['positions.0'], datasets: [], leftOut: [] },
        job(8, 'leak', { of: 'rows' }),
        job(9, 'screen', { of: 'notes' }),
        { event: 'notes', at: NOW, files: [{ path: 'notes.md', given: true }] },
        job(10, 'parity'),
        job(11, 'quantise'),
        share(1, 91, 0.1),
        share(2, 93, 0.12),
        share(3, 92, 0.11),
        {
          event: 'reading',
          at: NOW,
          iteration: 0,
          numbers: {
            'loop-gate.stop.share@positions.0': 92,
            'loop-gate.stop.mean-gap@positions.0': 0.11,
            'loop-gate.call.mean-gap@positions.0': 0.3,
          },
          wallClockHours: 3,
          gpuHours: 3,
        },
        {
          event: 'objective',
          at: NOW,
          measure: 'loop-gate.stop.share',
          set: 'positions',
          version: 0,
          compare: 'at least',
          value: 90,
          tolerance: null,
          threshold: 2,
          from: 'job',
        },
        {
          event: 'objective',
          at: NOW,
          measure: 'loop-gate.stop.mean-gap',
          set: 'positions',
          version: 0,
          compare: 'within',
          value: 0.11,
          tolerance: 0.02,
          threshold: 0.005,
          from: 'job',
        },
        {
          event: 'thresholds',
          at: NOW,
          values: { 'loop-gate.stop.share@positions.0': 2, 'loop-gate.stop.mean-gap@positions.0': 0.005 },
        },
      ]);
      // The ledger written is the ledger read: every line parses again to the same events.
      expect(parseLedger(events.map((e) => JSON.stringify(e)).join('\n'))).toEqual(events);
    });

    it('refuses a specification R1 refuses, naming the field, and one of another base, recording nothing', async () => {
      const refused = async (spec: unknown) => {
        const jobs = new ScriptedJobs([SCRIPT[0] as Scripted]);
        const held = portsOf(jobs, [], undefined, spec);
        await new Turns(held.ports, FACTS).turn({ kind: 'next' });
        return held;
      };
      const missing = await refused(Object.fromEntries(Object.entries(SPEC).filter(([k]) => k !== 'base')));
      expect(missing.events).toEqual([]);
      expect(missing.calls).toEqual([
        `readSpec ${id(1)}`,
        expect.stringMatching(/^say the specification is refused \(base: /),
      ]);
      // R9: a base with no profile is refused naming the profiles there are, the run's facts' `profiles`.
      const none = await refused({ ...SPEC, base: 'gemma-4-e4b' });
      expect(none.events).toEqual([]);
      expect(none.calls).toEqual([
        `readSpec ${id(1)}`,
        `say the specification is refused (base gemma-4-e4b has no profile; the profiles are ${BASE})`,
      ]);
    });

    it("refuses a base with no profile listing every profile, and a profiled base that is not the run's (R9)", async () => {
      const refusedWith = async (spec: unknown) => {
        const jobs = new ScriptedJobs([SCRIPT[0] as Scripted]);
        const held = portsOf(jobs, [], undefined, spec);
        await new Turns(held.ports, { ...FACTS, profiles: ['qwen3-0.6b-base', BASE] }).turn({ kind: 'next' });
        return held;
      };
      const none = await refusedWith({ ...SPEC, base: 'llama-4' });
      expect([none.events, none.calls]).toEqual([
        [],
        [
          `readSpec ${id(1)}`,
          `say the specification is refused (base llama-4 has no profile; the profiles are ${BASE}, qwen3-0.6b-base)`,
        ],
      ]);
      const other = await refusedWith({ ...SPEC, base: 'qwen3-0.6b-base' });
      expect([other.events, other.calls]).toEqual([
        [],
        [
          `readSpec ${id(1)}`,
          `say the specification is refused (base: qwen3-0.6b-base is not the base this team trains, ${BASE})`,
        ],
      ]);
    });

    it('ends stopped: leak when the training set matches a frozen set, and withholds notes that match one', async () => {
      const { after } = await run(SCRIPT, 9);
      const leaked = await run(
        [{ result: { ...common('leak', { set: ROWS, 'frozen.1': id(7) }), matches: 2 } }],
        1,
        after(7),
      );
      expect(resultOf(leaked.events)?.result).toBe('stopped: leak');
      const screened = await run(
        [{ result: { ...common('screen', { 'frozen.1': id(7) }), match: true } }],
        1,
        after(8),
      );
      expect(screened.events.at(-1)).toEqual({
        event: 'notes',
        at: NOW,
        files: [{ path: 'notes.md', given: false, code: 'matches-a-held-out-item' }],
      });
    });

    it("ends stopped: parity on a fused file of another tensor count or a chat template not the profile's", async () => {
      const { after } = await run(SCRIPT, 11);
      const tensors = await run([{ result: { ...common('parity', {}), tensors: 530 } }], 1, after(9));
      expect(resultOf(tensors.events)?.result).toBe('stopped: parity (530 tensors against 531)');
      const template = await run(
        [{ result: { ...(SCRIPT[10] as Scripted).result, chatTemplateSha256: sha('1') } }],
        1,
        after(10),
      );
      expect(resultOf(template.events)?.result).toBe(`stopped: parity (chat template ${sha('1')} against ${sha('9')})`);
    });

    it('ends the run when validate-evals freezes another set or none of its items, and when measure reads another set', async () => {
      const { after } = await run(SCRIPT, 12);
      const validated = (set: Readonly<Record<string, unknown>>): Scripted => ({
        ...(SCRIPT[6] as Scripted),
        result: { ...(SCRIPT[6] as Scripted).result, set },
      });
      const other = await run([validated({ id: 'positions', version: 0, kind: 'tool-gate', items: 400 })], 1, after(5));
      expect(resultOf(other.events)?.result).toBe(
        'stopped: block validate-evals failed (result: it froze positions.0 of kind tool-gate, not positions.0 of kind loop-gate)',
      );
      const empty = await run([validated({ id: 'positions', version: 0, kind: 'loop-gate', items: 0 })], 1, after(5));
      expect(resultOf(empty.events)?.result).toBe('stopped: preparation (positions has no item)');
      const wrongSet = reading(91, 0.1);
      const measured = await run(
        [{ result: { ...wrongSet.result, set: { id: 'positions', version: 0, sha256: sha('c'), items: 400 } } }],
        1,
        after(11),
      );
      // R3 quotes at most 200 characters of the failure, so the second set's sha256 is cut.
      const why = `result: its set is {"id":"positions","version":0,"sha256":"${sha('c')}","items":400}, not {"id":"positions","version":0,"sha256":"${sha('d')}","items":400}`;
      expect(resultOf(measured.events)?.result).toBe(`stopped: block measure failed (${why.slice(0, 200)})`);
      expect(why.length).toBeGreaterThan(200);
    });

    // The intake (unit 1, R36) is built and tested in model-training-intake.test.ts (Answered 70).
    it("exports an update's working copy after the supplied sets", async () => {
      const toolGate = {
        ...SPEC,
        objectives: [{ measure: 'tool-gate.score', set: 'positions', compare: 'above', base: true, offset: 0 }],
        evals: { ...SPEC.evals, supplied: [{ id: 'positions', kind: 'tool-gate', folder: 'heldout/positions' }] },
      };
      // An update is built (Answered 54): the preparation exports version 0's working copy after the supplied sets.
      const exporting = new ScriptedJobs([{ result: { ...common('export-evals', {}), items: 400 } }]);
      const update = portsOf(exporting, (await run(SCRIPT, 9)).after(6), undefined, {
        ...toolGate,
        evals: { ...toolGate.evals, update: [{ set: 'positions', instruction: 'evals/u.md', maxChangedPct: 20 }] },
      });
      await new Turns(update.ports, FACTS).turn({ kind: 'next' });
      expect(exporting.calls[0]).toBe(
        'start export_evals {"supplied":"/roots/job/heldout/positions","out":"space:eval/updates/positions/working"}',
      );
    });

    describe('a served reading at parity (R10, R15, R33, R34)', () => {
      /** A tool-gate item, its request the Pico V3 tools' canonical one (Answered 89). */
      const ITEM = (n: number): string =>
        JSON.stringify({
          id: `p-${String(n)}`,
          request: {
            systemPrompt: 'sys',
            messages: [{ role: 'user', content: [{ type: 'text', text: `q${String(n)}` }] }],
          },
          reference: { content: [], stopReason: 'end_turn' },
        });
      const COPY = `${ITEM(1)}\n${ITEM(2)}\n`;
      const COPY_SHA = createHash('sha256').update(COPY).digest('hex');
      const TOOL_GATE = {
        ...SPEC,
        objectives: [{ measure: 'tool-gate.score', set: 'positions', compare: 'above', base: true, offset: 0 }],
        evals: { ...SPEC.evals, supplied: [{ id: 'positions', kind: 'tool-gate', folder: 'heldout/positions' }] },
      };
      const GGUF = { path: 'model-q8_0.gguf', size: 9_000_000_000, sha256: sha('8') };
      const QUANTISED = succeeded(id(11), 'quantise', { outputs: [GGUF] });
      const MODEL = `job ${id(11)}/model-q8_0.gguf`;
      const SET = { id: 'positions', version: 0, sha256: COPY_SHA, items: 2 };
      /** The ledger at parity's readings: the set frozen as a tool-gate set of two items, its copy's sha256. */
      async function atReadings(): Promise<readonly LedgerEvent[]> {
        return (await run(SCRIPT, 12))
          .after(11)
          .map((e) => (e.event === 'frozen' ? { ...e, kind: 'tool-gate', items: 2, sha256: COPY_SHA } : e));
      }
      const scored = (x: number): Scripted => ({
        result: {
          ...common('score', { set: id(7) }),
          set: SET,
          numbers: { 'tool-gate.score': x, 'tool-gate.looped-pct': 0, 'tool-gate.text-with-call-pct': 0 },
          positions: scorePositions(2),
        },
        outputs: [{ path: 'transcripts.jsonl', size: 100, sha256: sha('7') }],
      });
      const defected = (score: string): Scripted => ({
        result: {
          ...common('defects', { score, base: id(1) }),
          set: SET,
          numbers: {
            'defects.malformed-pct': 0,
            'defects.looped-pct': 0,
            'defects.at-cap-pct': 0,
            'defects.lost-call-pct': 0,
          },
          byTool: {},
          positions: defectPositions(2),
        },
      });
      const SERVE = `serve {"job":"${id(11)}","path":"model-q8_0.gguf","sha256":"${sha('8')}","size":9000000000,"base":"q8_0","peakGiB":10.5,"chatTemplateSha256":"${sha('9')}"}`;
      const servedWith = (over: Partial<Served>): Served => ({
        ...SERVED,
        space: [['positions.0/set.jsonl', COPY]],
        ...over,
      });
      const known = [QUANTISED];

      it('serves the quantised file, collects each item, scores, removes the model and runs defects, three times', async () => {
        const script = [scored(80), defected(id(1)), scored(82), defected(id(3)), scored(81), defected(id(5))];
        const { jobs, calls, events, space } = await run(script, 16, await atReadings(), {
          known,
          served: servedWith({}),
          spec: TOOL_GATE,
        });
        const transcripts = 'transcripts/0-positions.0-1.jsonl';
        expect(calls.filter((c) => !c.startsWith('readSpec') && !c.startsWith('continueWith')).slice(0, 8)).toEqual([
          SERVE,
          SERVE,
          `chat ${MODEL} 2`,
          `chat ${MODEL} 2`,
          `write ${transcripts} 2 lines`,
          `delete ${transcripts}`,
          `remove ${MODEL}`,
          SERVE,
        ]);
        // A37: the collection's calls make no channel post; the first post of the run comes after the readings.
        const collecting = calls.slice(calls.indexOf(SERVE), calls.indexOf(`remove ${MODEL}`));
        expect(collecting.filter((c) => c.startsWith('say ') || c.startsWith('post '))).toEqual([]);
        expect(jobs.calls.filter((c) => c.startsWith('start ')).slice(0, 2)).toEqual([
          `start score {"base":"${BASE}","set":"${id(7)}","transcripts":"space:measure/${transcripts}"}`,
          `start defects {"score":"${id(1)}","base":"${id(1)}"}`,
        ]);
        expect(jobs.calls.filter((c) => c.startsWith('start defects')).at(-1)).toBe(
          `start defects {"score":"${id(5)}","base":"${id(1)}"}`,
        );
        const of = { iteration: 0, set: 'positions.0', reading: 1 };
        const first = kept(events).slice(kept(events).findIndex((e) => e.event === 'served'));
        expect(first.slice(0, 5)).toEqual([
          {
            event: 'served',
            at: NOW,
            iteration: 0,
            model: MODEL,
            base: 'q8_0',
            sha256: sha('8'),
            server: 3,
            chatTemplateSha256: sha('9'),
            arguments: 'R37',
            set: 'positions.0',
            reading: 1,
          },
          {
            event: 'collected',
            at: NOW,
            iteration: 0,
            set: 'positions.0',
            chunk: 1,
            of: 1,
            from: 1,
            to: 2,
            retried: 0,
            seconds: 0,
            reading: 1,
          },
          job(1, 'score', {
            of: 'positions.0',
            reading: 1,
            numbers: {
              'tool-gate.score@positions.0': 80,
              'tool-gate.looped-pct@positions.0': 0,
              'tool-gate.text-with-call-pct@positions.0': 0,
            },
            hours: 1,
            transcriptsSha256: sha('7'),
          }),
          { event: 'removed', at: NOW, ...of, model: MODEL },
          job(2, 'defects', {
            of: 'positions.0',
            reading: 1,
            numbers: {
              'defects.malformed-pct@positions.0': 0,
              'defects.looped-pct@positions.0': 0,
              'defects.at-cap-pct@positions.0': 0,
              'defects.lost-call-pct@positions.0': 0,
            },
            hours: 1,
          }),
        ]);
        expect(space.has(transcripts)).toBe(false);
        const thresholds = events.at(-1);
        expect(thresholds).toEqual({
          event: 'thresholds',
          at: NOW,
          values: {
            'tool-gate.score@positions.0': 50,
            'tool-gate.looped-pct@positions.0': 50,
            'tool-gate.text-with-call-pct@positions.0': 50,
            'defects.malformed-pct@positions.0': 50,
            'defects.looped-pct@positions.0': 50,
            'defects.at-cap-pct@positions.0': 50,
            'defects.lost-call-pct@positions.0': 50,
          },
        });
        expect(events.at(-2)).toEqual({
          event: 'objective',
          at: NOW,
          measure: 'tool-gate.score',
          set: 'positions',
          version: 0,
          compare: 'above',
          value: 81,
          tolerance: null,
          threshold: 50,
          from: 'job',
        });
        // Six jobs of an hour and three collections of no time (the fake gateway takes none); none loads the GPU.
        expect(events.at(-3)).toMatchObject({ event: 'reading', iteration: 0, wallClockHours: 6, gpuHours: 0 });
      });

      it('ends stopped: insufficient resources or stopped: block serve failed when the serve is refused', async () => {
        const refused = (reason: string) => servedWith({ servers: [{ ok: false, reason, detail: 'no room' }] });
        const memory = await run([], 1, await atReadings(), {
          known,
          served: refused('insufficient_resources'),
          spec: TOOL_GATE,
        });
        expect(resultOf(memory.events)?.result).toBe('stopped: insufficient resources');
        const other = await run([], 1, await atReadings(), {
          known,
          served: refused('invalid_arguments'),
          spec: TOOL_GATE,
        });
        expect(resultOf(other.events)?.result).toBe('stopped: block serve failed (invalid_arguments: no room)');
      });

      it("ends stopped: held-out set changed when the space measure's copy is not the frozen set", async () => {
        const changed = await run([], 2, await atReadings(), {
          known,
          served: servedWith({ space: [['positions.0/set.jsonl', `${ITEM(1)}\n`]] }),
          spec: TOOL_GATE,
        });
        expect(resultOf(changed.events)?.result).toBe('stopped: held-out set changed');
        expect(changed.calls.filter((c) => c.startsWith('chat'))).toEqual([]);
      });

      it('voids a reading whose serve answers another server, or whose call is answered by one, and serves it again', async () => {
        const restarted = await run([], 2, await atReadings(), {
          known,
          served: servedWith({ servers: [3, 4] }),
          spec: TOOL_GATE,
        });
        expect(restarted.events.filter((e) => e.event === 'served').map((e) => e.server)).toEqual([3, 4]);
        expect(restarted.events.some((e) => e.event === 'collected')).toBe(false);
        expect(restarted.calls).toContain('write transcripts/0-positions.0-1.jsonl 0 lines');
        const answered = await run([], 2, await atReadings(), {
          known,
          served: servedWith({ answeredBy: () => 5, servers: [3, 3, 5] }),
          spec: TOOL_GATE,
        });
        expect(answered.events.filter((e) => e.event === 'served').map((e) => e.server)).toEqual([3, 5]);
        expect(answered.events.some((e) => e.event === 'collected')).toBe(false);
      });

      it('re-enters a resumed collection at its first chunk with no event, the lines after it removed', async () => {
        const facts = { ...FACTS, chatTimeoutMs: 129_600_000 };
        const first = await run([], 2, await atReadings(), { known, served: servedWith({}), spec: TOOL_GATE, facts });
        expect(first.events.filter((e) => e.event === 'collected').map((e) => [e.from, e.to])).toEqual([[1, 1]]);
        const stale = `${first.space.get('transcripts/0-positions.0-1.jsonl') ?? ''}{"item":"p-2"}\n`;
        const resumed = await run([], 1, first.events, {
          known,
          served: servedWith({
            space: [
              ['positions.0/set.jsonl', COPY],
              ['transcripts/0-positions.0-1.jsonl', stale],
            ],
          }),
          spec: TOOL_GATE,
          facts,
        });
        expect(resumed.events.filter((e) => e.event === 'collected').map((e) => [e.from, e.to])).toEqual([
          [1, 1],
          [2, 2],
        ]);
        const lines = (resumed.space.get('transcripts/0-positions.0-1.jsonl') ?? '')
          .split('\n')
          .filter((l) => l !== '');
        expect(lines.map((l) => (JSON.parse(l) as { item: string }).item)).toEqual(['p-1', 'p-2']);
        expect(lines[1]).not.toBe('{"item":"p-2"}');
        // A restart of the server between chunks voids the reading: it is collected again from its first chunk.
        const voided = await run([], 2, first.events, {
          known,
          served: servedWith({ servers: [4], answeredBy: () => 4 }),
          spec: TOOL_GATE,
          facts,
        });
        expect(voided.events.filter((e) => e.event === 'collected').map((e) => [e.from, e.to])).toEqual([
          [1, 1],
          [1, 1],
        ]);
      });

      it('re-enters a continued collection after a serve of its own, at its first chunk, its transcripts so far removed (R24, A27 continue)', async () => {
        const facts = { ...FACTS, chatTimeoutMs: 129_600_000 };
        const first = await run([], 2, await atReadings(), { known, served: servedWith({}), spec: TOOL_GATE, facts });
        const stopped = 'stopped: block collect failed (positions.0 item 2: timeout)';
        const ended: readonly LedgerEvent[] = [
          ...first.events,
          { event: 'result', at: AT, result: stopped, best: 0 },
          { event: 'continued', at: AT, result: stopped },
        ];
        const continued = await run([], 2, ended, {
          known,
          served: servedWith({
            space: [
              ['positions.0/set.jsonl', COPY],
              ['transcripts/0-positions.0-1.jsonl', first.space.get('transcripts/0-positions.0-1.jsonl') ?? ''],
            ],
          }),
          spec: TOOL_GATE,
          facts,
        });
        expect(
          continued.events
            .slice(ended.length)
            .flatMap((e) =>
              e.event === 'served' || e.event === 'collected'
                ? [e.event === 'served' ? 'served' : `collected ${String(e.from)}-${String(e.to)}`]
                : [],
            ),
        ).toEqual(['served', 'collected 1-1']);
        const lines = (continued.space.get('transcripts/0-positions.0-1.jsonl') ?? '')
          .split('\n')
          .filter((l) => l !== '');
        expect(lines.map((l) => (JSON.parse(l) as { item: string }).item)).toEqual(['p-1']);
      });

      it('starts the score job again, with no bound of its own, once a run stopped for its time is continued (R24, A27 continue)', async () => {
        const first = await run([{ state: 'timed_out' }], 3, await atReadings(), {
          known,
          served: servedWith({}),
          spec: TOOL_GATE,
        });
        const stopped = 'stopped: time (score)';
        expect(resultOf(first.events)?.result).toBe(stopped);
        const scoreStart = `start score {"base":"${BASE}","set":"${id(7)}","transcripts":"space:measure/transcripts/0-positions.0-1.jsonl"}`;
        expect(first.jobs.calls.filter((c) => c.startsWith('start '))).toEqual([scoreStart]);
        const continued = await run(
          [scored(80)],
          4,
          [...first.events, { event: 'continued', at: AT, result: stopped }],
          {
            known,
            served: servedWith({ space: [...first.space.entries()] }),
            spec: TOOL_GATE,
          },
        );
        // R4's re-entry of the reading: a serve of its own, the set collected again from its first item into the same
        // transcripts, then the score job again, which no bound of the director's holds (R3b bounds train alone).
        const after = continued.events.slice(first.events.length + 1);
        expect(
          after.flatMap((e) =>
            e.event === 'served' || e.event === 'collected'
              ? [e.event === 'served' ? 'served' : `collected ${String(e.from)}-${String(e.to)}`]
              : [],
          ),
        ).toEqual(['served', 'collected 1-2']);
        expect(continued.jobs.calls.filter((c) => c.startsWith('start ')).slice(0, 1)).toEqual([scoreStart]);
        expect(continued.events.findLast((e) => e.event === 'job' && e.block === 'score')).toMatchObject({
          state: 'succeeded',
          numbers: {
            'tool-gate.score@positions.0': 80,
            'tool-gate.looped-pct@positions.0': 0,
            'tool-gate.text-with-call-pct@positions.0': 0,
          },
        });
      });

      it('ends the run when a score seals no transcripts or the run model does not stop, and records one already gone', async () => {
        const ledger = (await run([], 2, await atReadings(), { known, served: servedWith({}), spec: TOOL_GATE }))
          .events;
        const noCopy = await run([{ ...scored(80), outputs: [] }], 1, ledger, {
          known,
          served: servedWith({}),
          spec: TOOL_GATE,
        });
        expect(resultOf(noCopy.events)?.result).toBe(
          'stopped: block score failed (result: it sealed no transcripts.jsonl)',
        );
        const scoredLedger = (await run([scored(80)], 1, ledger, { known, served: servedWith({}), spec: TOOL_GATE }))
          .events;
        const stuck = await run([], 1, scoredLedger, {
          known,
          served: servedWith({ removed: { ok: false, reason: 'unavailable', detail: 'left stopping' } }),
          spec: TOOL_GATE,
        });
        expect(resultOf(stuck.events)?.result).toBe('stopped: block serve failed (the run model did not stop)');
        // R24 (A27 continue): continued, the serve's step that stopped — R33's DELETE — is asked again, and the reading goes on.
        const unstuck = await run(
          [],
          1,
          [
            ...stuck.events,
            { event: 'continued', at: AT, result: 'stopped: block serve failed (the run model did not stop)' },
          ],
          {
            known,
            served: servedWith({}),
            spec: TOOL_GATE,
          },
        );
        expect(unstuck.calls.filter((c) => c.startsWith('remove'))).toEqual([`remove ${MODEL}`]);
        expect(unstuck.events.at(-1)).toMatchObject({ event: 'removed', set: 'positions.0', reading: 1, model: MODEL });
        const gone = await run([], 1, scoredLedger, {
          known,
          served: servedWith({ removed: { ok: false, reason: 'invalid_arguments', detail: 'no run model' } }),
          spec: TOOL_GATE,
        });
        expect(gone.events.at(-1)).toEqual({
          event: 'removed',
          at: NOW,
          iteration: 0,
          set: 'positions.0',
          reading: 1,
          model: MODEL,
        });
      });
    });
  });

  describe("an iteration's readings, its verdict and its discards (unit 5, R3a, R3c, R14, R16, R17, R27)", () => {
    const POS = 'dddddddddddddddd';
    const TRAIN = 'c100000000000001';
    const FUSE = 'c100000000000002';
    const QUANT = 'c100000000000003';
    const KEY = 'loop-gate.stop.share@positions.0';
    const it1 = (block: string, job: string, extra: Partial<JobEvent> = {}): LedgerEvent => ({
      event: 'job',
      at: AT,
      iteration: 1,
      block,
      job,
      state: 'succeeded',
      ...extra,
    });
    /** Iteration 1 trained, fused and quantised, on a loop-gate set whose base reads 85 against a bar of 90. */
    const objective = (value: number): readonly LedgerEvent[] => [
      LAUNCH,
      { event: 'job', at: AT, iteration: 0, block: 'inspect', job: 'eeeeeeeeeeeeeeee', state: 'succeeded', of: 'spec' },
      { ...frozenAt('positions', 0, 'loop-gate', sha('a'), POS), written: false },
      { ...objectiveOn('loop-gate.stop.share', 'positions', 0, 'at least', value), threshold: 2 },
      { event: 'thresholds', at: AT, values: { [KEY]: 2 } },
      { event: 'job', at: AT, iteration: 0, block: 'import-rows', job: SET_JOB, state: 'succeeded' },
      { event: 'reading', at: AT, iteration: 0, numbers: { [KEY]: 85 }, wallClockHours: 0, gpuHours: 0 },
      {
        event: 'preregistration',
        at: AT,
        iteration: 1,
        parent: 0,
        kind: 'recipe',
        target: 'learningRate',
        value: 0.00005,
        actsOn: null,
        predictions: { 'loop-gate.stop.share@positions': 'up' },
        sweep: null,
        text: 'Slower.',
        trained: { ...DEFAULTS, recipe: { ...DEFAULTS.recipe, learningRate: 0.00005 } },
      },
      it1('inspect', 'c100000000000000'),
      it1('train', TRAIN, { hours: 5 }),
      it1('fuse', FUSE),
      it1('quantise', QUANT),
    ];
    const MEASURED = (x: number): Scripted => ({
      result: {
        ...common('measure', { set: POS, adapter: TRAIN }),
        set: { id: 'positions', version: 0, sha256: sha('a'), items: 266 },
        numbers: { 'loop-gate.stop.share': x },
        positions: scorePositions(266),
      },
    });
    const SCREENED = (match: boolean): Scripted => ({
      result: { ...common('screen', { 'frozen.1': POS }), match },
    });
    const SPEC_ONE = {
      base: BASE,
      objectives: [{ measure: 'loop-gate.stop.share', set: 'positions', compare: 'at least', value: 90 }],
      methods: ['lora-sft'],
      evals: {
        supplied: [{ id: 'positions', kind: 'loop-gate', folder: 'heldout/positions' }],
        update: [],
        write: [],
        public: false,
        maxNewSets: 0,
      },
      data: { train: 'train', licence: 'owned', publicLicences: [] },
      release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
    };
    const answered = (text: string, attempt: 1 | 2 = 1): TurnInput => ({
      kind: 'gather',
      tag: tagOf(1, 'analyst', attempt),
      tried: { kind: 'answer', text },
    });

    async function deliver(
      ledger: readonly LedgerEvent[],
      script: readonly Scripted[],
      inputs: readonly TurnInput[],
      spec: unknown = SPEC_ONE,
    ) {
      const jobs = new ScriptedJobs(script, KNOWN);
      const held = portsOf(jobs, ledger, undefined, spec);
      const turns = new Turns(held.ports, FACTS);
      for (const input of inputs) await turns.turn(input);
      return { ...held, jobs };
    }

    it('gives the analyst the notes the notes event gave, after the numbers (R36, Answered 78)', async () => {
      const notes: LedgerEvent = { event: 'notes', at: AT, files: [{ path: 'notes.md', given: true }] };
      const { calls } = await deliver([...objective(90), notes], [MEASURED(88)], [{ kind: 'next' }, { kind: 'next' }]);
      expect(calls.filter((c) => c.startsWith('consult'))).toEqual([
        [
          'consult analyst',
          tagOf(1, 'analyst', 1),
          'Iteration 1 changed recipe learningRate = 0.00005.',
          'predicted loop-gate.stop.share@positions up',
          `measured ${KEY} 88`,
          'notes notes.md, screened against every held-out set; a row-influence figure in it is first order, ' +
            "-(grad loss(row) · grad metric) over the adapter's weights, the metric a mean log probability, so a " +
            'change per unit step, scaled by no learning rate:',
          'the text of notes.md',
          'Answer CAUSE <one line>, optionally followed by GAP <one line>.',
        ].join('\n'),
      ]);
    });

    it('measures each set in force with the adapter, asks the analyst, screens its cause and records the verdict and the report', async () => {
      const { jobs, calls, events } = await deliver(
        objective(90),
        [MEASURED(88), SCREENED(false)],
        [{ kind: 'next' }, { kind: 'next' }, answered('Prose above.\nCAUSE the slower rate kept the stops')],
      );
      expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
        `start measure {"base":"${BASE}","set":"${POS}","adapter":"${TRAIN}"}`,
        `start screen {"text":"/channel/causes/iteration-1.txt","frozen":["${POS}"]}`,
      ]);
      expect(calls.filter((c) => c.startsWith('consult'))).toEqual([
        [
          'consult analyst',
          tagOf(1, 'analyst', 1),
          'Iteration 1 changed recipe learningRate = 0.00005.',
          'predicted loop-gate.stop.share@positions up',
          `measured ${KEY} 88`,
          'Answer CAUSE <one line>, optionally followed by GAP <one line>.',
        ].join('\n'),
      ]);
      expect(calls).toContain('writeText causes/iteration-1.txt the slower rate kept the stops');
      expect(calls).toContain('report true');
      expect(events.at(-1)).toEqual({
        event: 'verdict',
        at: new Date(T0 + 2 * HOUR).toISOString(),
        iteration: 1,
        numbers: { [KEY]: 88 },
        met: [],
        missed: [KEY],
        better: true,
        finding: {
          id: 'f-1',
          key: 'recipe/learningRate/loop-gate.stop.share@positions/up',
          measure: KEY,
          moved: 3,
          threshold: 2,
        },
        cause: 'the slower rate kept the stops',
        // train's 5 hours and measure's 1; both load the base on the GPU.
        wallClockHours: 6,
        gpuHours: 6,
      });
    });

    it('records no finding when nothing moved beyond its threshold, and withholds a cause that matches a held-out item', async () => {
      const { events } = await deliver(
        objective(90),
        [MEASURED(86), SCREENED(true)],
        [{ kind: 'next' }, { kind: 'next' }, answered('CAUSE item p-7 says so')],
      );
      expect(events.at(-1)).toMatchObject({
        event: 'verdict',
        better: false,
        finding: null,
        cause: 'withheld: matches-a-held-out-item',
      });
    });

    it('asks the analyst once more on an answer out of its forms, and ends the run malformed on a second', async () => {
      const { calls, events } = await deliver(
        objective(90),
        [MEASURED(88)],
        [{ kind: 'next' }, { kind: 'next' }, answered('The rate helped.'), answered('GAP checkout misses refunds', 2)],
      );
      expect(calls.filter((c) => c.startsWith('consult')).at(-1)).toContain(
        'Your last answer was refused: the answer does not end CAUSE <one line>, optionally followed by GAP <one line>.',
      );
      expect(resultOf(events)?.result).toBe('stopped: consult analyst (malformed)');
    });

    it("keeps the analyst's gap on its verdict, screened with its cause, and goes to the release check once every objective is met", async () => {
      const gapSpec = {
        ...SPEC_ONE,
        evals: {
          ...SPEC_ONE.evals,
          write: [
            {
              id: 'checkout',
              systemPrompt: 'evals/s.md',
              toolSet: 'evals/t.json',
              workflow: 'evals/w.md',
              items: 200,
              minItems: 150,
              mix: { call: 60, 'no-call': 20, answer: 20 },
            },
          ],
          maxNewSets: 2,
        },
      };
      const gapped = await deliver(
        objective(90),
        [MEASURED(88), SCREENED(false)],
        [{ kind: 'next' }, { kind: 'next' }, answered('CAUSE x\nGAP refunds')],
        gapSpec,
      );
      expect(gapped.calls).toContain('writeText causes/iteration-1.txt x\nrefunds');
      expect(gapped.events.at(-1)).toMatchObject({ event: 'verdict', missed: [KEY], cause: 'x', gap: 'refunds' });
      // A line that matches a held-out item withholds the gap with the cause (R14).
      const withheld = await deliver(
        objective(90),
        [MEASURED(88), SCREENED(true)],
        [{ kind: 'next' }, { kind: 'next' }, answered('CAUSE x\nGAP refunds')],
        gapSpec,
      );
      expect(withheld.events.at(-1)).not.toHaveProperty('gap');
      const met = await deliver(
        objective(87),
        [MEASURED(88), SCREENED(false)],
        [{ kind: 'next' }, { kind: 'next' }, answered('CAUSE it met the bar')],
      );
      expect(met.events.at(-1)).toMatchObject({ event: 'verdict', met: [KEY], missed: [] });
      // The release check (release-turns.ts) reads the shipped files' results first: this test's scheduler holds none.
      await expect(new Turns(met.ports, FACTS).turn({ kind: 'next' })).rejects.toThrow(
        'the fuse job of the release candidate could not be read: job_unknown',
      );
    });

    it("discards a settled counted iteration's fuse and quantise jobs at the next pre-registration, never its train job (A30 folders)", async () => {
      const counted = await deliver(
        objective(90),
        [MEASURED(86), SCREENED(false)],
        [{ kind: 'next' }, { kind: 'next' }, answered('CAUSE nothing moved')],
      );
      const ledger = [...counted.events, huntedNone(1), it1('inspect', 'c100000000000009', { iteration: 2 })];
      const next = await deliver(
        ledger,
        [],
        [
          {
            kind: 'gather',
            tag: tagOf(2, 'strategist', 1),
            tried: {
              kind: 'answer',
              text: 'CAUSE 1: "It forgot."; this change is not that one\nCHANGE weights mlp\nPREDICT loop-gate.stop.share@positions up\nMLP.',
            },
          },
        ],
      );
      expect(next.events.filter((e) => e.event === 'standing')).toEqual([
        { event: 'standing', at: new Date(T0 + 2 * HOUR).toISOString(), iteration: 1, standing: 'counted', by: 2 },
      ]);
      expect(next.jobs.calls.filter((c) => c.startsWith('discard'))).toEqual([`discard ${FUSE}`, `discard ${QUANT}`]);
      // A refused discard is a harness defect, never a run's result.
      const refusing = new ScriptedJobs([], KNOWN);
      refusing.refuseDiscard = FUSE;
      const held = portsOf(refusing, ledger, undefined, SPEC_ONE);
      await expect(
        new Turns(held.ports, FACTS).turn({
          kind: 'gather',
          tag: tagOf(2, 'strategist', 1),
          tried: {
            kind: 'answer',
            text: 'CAUSE 1: "It forgot."; this change is not that one\nCHANGE weights mlp\nPREDICT loop-gate.stop.share@positions up\nMLP.',
          },
        }),
      ).rejects.toThrow(`the discard of job ${FUSE} was refused job_unknown: no job ${FUSE}`);
    });

    describe("a sweep's arms (unit 5, R3a, R13, R25, R27; Answered 63)", () => {
      const NOW = new Date(T0 + 2 * HOUR).toISOString();
      /** The ledger at iteration 1's pre-registration: the base read at 85, the iteration's inspect done. */
      const AT_PREREG: readonly LedgerEvent[] = [...objective(90).slice(0, 7), it1('inspect', 'c100000000000000')];
      const sweepAnswer = (text: string): TurnInput => ({
        kind: 'gather',
        tag: tagOf(1, 'strategist', 1),
        tried: {
          kind: 'answer',
          text: `CAUSE 1: "It forgot."; this change is not that one\n${text}\nPREDICT loop-gate.stop.share@positions up\nRanks.`,
        },
      });
      /** The scheduler's ids, in the order the arms start their jobs: c0…01 onwards. */
      const id = (k: number): string => `c0${String(k).padStart(14, '0')}`;
      const armJobs = (first: number, x: number): Scripted[] => [
        { result: { ...common('train', { set: SET_JOB }), tokens: 880_000, checkpoints: 6 } },
        { result: { ...common('fuse', { adapter: id(first) }), tensors: 531, chatTemplateSha256: sha('9') } },
        {
          result: {
            ...common('quantise', { fused: id(first + 1) }),
            chatTemplateSha256: sha('9'),
            quantisation: 'q8_0',
            engine: { id: 'llama.cpp-b8240', commit: '620d2225c' },
          },
        },
        {
          result: {
            ...common('measure', { set: POS, adapter: id(first) }),
            set: { id: 'positions', version: 0, sha256: sha('a'), items: 266 },
            numbers: { 'loop-gate.stop.share': x },
            positions: scorePositions(266),
          },
        },
      ];

      it('pre-registers a field sweep, sizes its other arms, and trains, fuses, quantises and reads each arm in turn', async () => {
        const { jobs, calls, events } = await deliver(
          AT_PREREG,
          [...armJobs(1, 86), ...armJobs(5, 89), SCREENED(false)],
          [
            sweepAnswer('SWEEP rank 8,32'),
            ...Array.from({ length: 9 }, (): TurnInput => ({ kind: 'next' })),
            answered('CAUSE the larger rank kept the stops'),
          ],
        );
        expect(kept(events).slice(AT_PREREG.length, AT_PREREG.length + 1)).toEqual([
          {
            event: 'preregistration',
            at: NOW,
            iteration: 1,
            parent: 0,
            kind: 'recipe',
            target: 'rank',
            value: null,
            actsOn: null,
            predictions: { 'loop-gate.stop.share@positions': 'up' },
            sweep: { over: 'rank', arms: 2, values: [8, 32] },
            text: 'Ranks.',
            trained: DEFAULTS,
          },
        ]);
        // R25: the iteration's inspect sized one arm; the pre-registration sizes the other, and its one mlx reading.
        expect(calls.filter((c) => c.startsWith('size') || c.startsWith('recipe'))).toEqual([
          'size {"iteration":1,"reading":1}',
          `recipe 1 0 ${JSON.stringify({ ...DEFAULTS, recipe: { ...DEFAULTS.recipe, rank: 8 } })}`,
          `recipe 1 1 ${JSON.stringify({ ...DEFAULTS, recipe: { ...DEFAULTS.recipe, rank: 32 } })}`,
        ]);
        expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
          `start train {"base":"${BASE}","set":"${SET_JOB}","recipe":"/channel/recipes/iteration-1-arm-0.json"}`,
          `start fuse {"base":"${BASE}","adapter":"${id(1)}"}`,
          `start quantise {"fused":"${id(2)}"}`,
          `start measure {"base":"${BASE}","set":"${POS}","adapter":"${id(1)}"}`,
          `start train {"base":"${BASE}","set":"${SET_JOB}","recipe":"/channel/recipes/iteration-1-arm-1.json"}`,
          `start fuse {"base":"${BASE}","adapter":"${id(5)}"}`,
          `start quantise {"fused":"${id(6)}"}`,
          `start measure {"base":"${BASE}","set":"${POS}","adapter":"${id(5)}"}`,
          `start screen {"text":"/channel/causes/iteration-1.txt","frozen":["${POS}"]}`,
        ]);
        // Every job of an arm carries its arm; the iteration's own jobs carry none.
        expect(
          kept(events).flatMap((e) =>
            e.event === 'job' && e.iteration === 1 ? [`${e.block} ${String(e.arm ?? '-')}`] : [],
          ),
        ).toEqual([
          'inspect -',
          'train 0',
          'fuse 0',
          'quantise 0',
          'measure 0',
          'train 1',
          'fuse 1',
          'quantise 1',
          'measure 1',
          'screen -',
        ]);
        // The analyst is given the arm that stands for the sweep: 89, better than the base's 85 by more than 2.
        expect(calls.filter((c) => c.startsWith('consult')).at(-1)).toBe(
          [
            'consult analyst',
            tagOf(1, 'analyst', 1),
            'Iteration 1 swept rank 8,32; arm 1, rank 32, stands for it.',
            'predicted loop-gate.stop.share@positions up',
            `measured ${KEY} 89`,
            'Answer CAUSE <one line>, optionally followed by GAP <one line>.',
          ].join('\n'),
        );
        expect(events.at(-1)).toEqual({
          event: 'verdict',
          at: NOW,
          iteration: 1,
          numbers: { [KEY]: 89 },
          met: [],
          missed: [KEY],
          better: true,
          finding: {
            id: 'f-1',
            key: 'recipe/rank/loop-gate.stop.share@positions/up',
            measure: KEY,
            moved: 4,
            threshold: 2,
          },
          cause: 'the larger rank kept the stops',
          arm: 1,
          // Every arm's hours: each arm's train and measure, one hour each, both on the GPU.
          wallClockHours: 4,
          gpuHours: 4,
        });
        // The child of the best trains its standing arm's rank, 32, with its own change.
        const child = await deliver(
          [...events, huntedNone(1), it1('inspect', 'c100000000000019', { iteration: 2 })],
          [],
          [
            {
              kind: 'gather',
              tag: tagOf(2, 'strategist', 1),
              tried: {
                kind: 'answer',
                text: 'CAUSE 1: "It forgot."; this change is not that one\nCHANGE weights mlp\nPREDICT loop-gate.stop.share@positions up\nMLP.',
              },
            },
          ],
        );
        expect(child.events.findLast((e) => e.event === 'preregistration')).toMatchObject({
          parent: 1,
          trained: { recipe: { ...DEFAULTS.recipe, rank: 32 }, weights: 'mlp' },
        });
      });

      it("trains a seed sweep's arms at the seeds 1 to n, never a finding, its standing arm's seed and files kept for a child", async () => {
        const { calls, events } = await deliver(
          AT_PREREG,
          [...armJobs(1, 88), ...armJobs(5, 89), SCREENED(false)],
          [
            sweepAnswer('SWEEP seed 2'),
            ...Array.from({ length: 9 }, (): TurnInput => ({ kind: 'next' })),
            answered('CAUSE chance'),
          ],
        );
        expect(calls.filter((c) => c.startsWith('recipe'))).toEqual([
          `recipe 1 0 ${JSON.stringify({ ...DEFAULTS, seed: 1 })}`,
          `recipe 1 1 ${JSON.stringify({ ...DEFAULTS, seed: 2 })}`,
        ]);
        // Both arms beat the base's 85 by more than 2, more than half: better; arm 1 leads. A seed changes nothing.
        expect(events.at(-1)).toMatchObject({ event: 'verdict', better: true, finding: null, arm: 1 });
        const child = await deliver(
          [...events, huntedNone(1), it1('inspect', 'c100000000000019', { iteration: 2 })],
          [],
          [
            {
              kind: 'gather',
              tag: tagOf(2, 'strategist', 1),
              tried: {
                kind: 'answer',
                text: 'CAUSE 1: "It forgot."; this change is not that one\nCHANGE weights mlp\nPREDICT loop-gate.stop.share@positions up\nMLP.',
              },
            },
          ],
        );
        // The child of the best trains its standing arm's seed; arm 0's fuse and quantise go, arm 1's are the best's.
        expect(child.events.findLast((e) => e.event === 'preregistration')).toMatchObject({
          iteration: 2,
          parent: 1,
          trained: { ...DEFAULTS, weights: 'mlp', seed: 2 },
        });
        expect(child.jobs.calls.filter((c) => c.startsWith('discard'))).toEqual([
          `discard ${id(2)}`,
          `discard ${id(3)}`,
        ]);
      });

      it("takes the standing arm's fused and quantised files to the release check", async () => {
        const met = await deliver(
          [...objective(88).slice(0, 7), it1('inspect', 'c100000000000000')],
          [...armJobs(1, 86), ...armJobs(5, 89), SCREENED(false)],
          [
            sweepAnswer('SWEEP rank 8,32'),
            ...Array.from({ length: 9 }, (): TurnInput => ({ kind: 'next' })),
            answered('CAUSE the larger rank'),
          ],
        );
        expect(met.events.at(-1)).toMatchObject({ event: 'verdict', met: [KEY], arm: 1 });
        const before = met.jobs.calls.length;
        // The release's inspect is not scripted: the check reads the shipped files' results, then starts it.
        await expect(new Turns(met.ports, FACTS).turn({ kind: 'next' })).rejects.toThrow(
          'ScriptedJobs: no job scripted',
        );
        expect(met.jobs.calls.slice(before).filter((c) => c.startsWith('status'))).toEqual([
          `status ${id(6)}`,
          `status ${id(7)}`,
        ]);
      });

      it("refuses a sweep already tried on its parent, and discards every arm's fuse and quantise once it is counted", async () => {
        const swept = await deliver(
          AT_PREREG,
          [...armJobs(1, 86), ...armJobs(5, 86.5), SCREENED(false)],
          [
            sweepAnswer('SWEEP rank 8,32'),
            ...Array.from({ length: 9 }, (): TurnInput => ({ kind: 'next' })),
            answered('CAUSE nothing moved'),
          ],
        );
        expect(swept.events.at(-1)).toMatchObject({ event: 'verdict', better: false, arm: 1, finding: null });
        const next = await deliver(
          [...swept.events, huntedNone(1), it1('inspect', 'c100000000000019', { iteration: 2 })],
          [],
          [
            {
              kind: 'gather',
              tag: tagOf(2, 'strategist', 1),
              tried: {
                kind: 'answer',
                text: 'CAUSE 1: "It forgot."; this change is not that one\nSWEEP rank 32,8\nPREDICT loop-gate.stop.share@positions up\nAgain.',
              },
            },
            {
              kind: 'gather',
              tag: tagOf(2, 'strategist', 2),
              tried: {
                kind: 'answer',
                text: 'CAUSE 1: "It forgot."; this change is not that one\nCHANGE weights mlp\nPREDICT loop-gate.stop.share@positions up\nMLP.',
              },
            },
          ],
        );
        expect(next.calls.filter((c) => c.startsWith('consult')).at(-1)).toContain(
          'Your last answer was refused: SWEEP rank 8,32 was tried on this parent already.',
        );
        expect(next.jobs.calls.filter((c) => c.startsWith('discard'))).toEqual([
          `discard ${id(2)}`,
          `discard ${id(3)}`,
          `discard ${id(6)}`,
          `discard ${id(7)}`,
        ]);
        // Each arm of a field sweep is a change tried on its parent: rank 8 again is refused.
        const again = await deliver(
          [...swept.events, huntedNone(1), it1('inspect', 'c100000000000019', { iteration: 2 })],
          [],
          [
            {
              kind: 'gather',
              tag: tagOf(2, 'strategist', 1),
              tried: {
                kind: 'answer',
                text: 'CAUSE 1: "It forgot."; this change is not that one\nCHANGE recipe rank = 8\nPREDICT loop-gate.stop.share@positions up\nR8.',
              },
            },
          ],
        );
        expect(again.calls.filter((c) => c.startsWith('consult')).at(-1)).toContain(
          'Your last answer was refused: recipe rank was tried on this parent already.',
        );
        expect(next.events.findLast((e) => e.event === 'preregistration')).toMatchObject({
          iteration: 2,
          parent: 0,
          trained: { ...DEFAULTS, weights: 'mlp' },
        });
      });
    });

    it("finds against the parent's numbers, and counts a collection's hours and only the GPU blocks' as GPU hours", () => {
      const base = objective(90).slice(0, 7);
      const prereg = (iteration: number, parent: number): LedgerEvent => ({
        ...(objective(90)[7] as Extract<LedgerEvent, { event: 'preregistration' }>),
        iteration,
        parent,
      });
      const at2 = (block: string, hours: number, numbers?: Readonly<Record<string, number>>): LedgerEvent => ({
        ...(it1(block, 'c20000000000000' + String(hours)) as JobEvent),
        iteration: 2,
        hours,
        ...(numbers === undefined ? {} : { numbers }),
      });
      const ledger: readonly LedgerEvent[] = [
        ...base,
        prereg(1, 0),
        {
          event: 'verdict',
          at: AT,
          iteration: 1,
          numbers: { [KEY]: 90 },
          met: [KEY],
          missed: [],
          better: true,
          finding: null,
          cause: 'c',
          wallClockHours: 1,
          gpuHours: 1,
        },
        prereg(2, 1),
        at2('train', 4),
        at2('screen', 2),
        at2('measure', 1, { [KEY]: 93 }),
        {
          event: 'collected',
          at: AT,
          iteration: 2,
          set: 'positions.0',
          reading: 1,
          chunk: 1,
          of: 1,
          from: 1,
          to: 1,
          retried: 0,
          seconds: 1_800,
        },
      ];
      expect(verdictOf(ledger, 2, AT)).toEqual({
        event: 'verdict',
        at: AT,
        iteration: 2,
        numbers: { [KEY]: 93 },
        met: [KEY],
        missed: [],
        better: true,
        // 93 against iteration 1's 90, not the base's 85.
        finding: {
          id: 'f-2',
          key: 'recipe/learningRate/loop-gate.stop.share@positions/up',
          measure: KEY,
          moved: 3,
          threshold: 2,
        },
        wallClockHours: 7.5,
        gpuHours: 5.5,
      });
      // A37: the numbers of a job of any block but score, measure and defects are no reading of the iteration.
      const offered = [
        at2('influence', 5, { [KEY]: 10 }),
        at2('delta', 6, { [KEY]: 11 }),
        at2('train', 7, { [KEY]: 12 }),
      ];
      expect(verdictOf([...ledger, ...offered], 2, AT).numbers).toEqual({ [KEY]: 93 });
      expect(verdictOf([...ledger.slice(0, -2), ...offered, ...ledger.slice(-2)], 2, AT).numbers).toEqual({
        [KEY]: 93,
      });
      expect(parseAnalyst('CAUSE a\nGAP refunds')).toEqual({ ok: true, value: { cause: 'a', gap: 'refunds' } });
      expect(parseAnalyst('CAUSE  \nGAP refunds').ok).toBe(false);
    });
  });

  describe('the result line (R3, unit 7, A24 result line)', () => {
    it("follows each objectives not met line with the best iteration's number, and posts any other line alone", async () => {
      const { ports, calls } = portsOf(new ScriptedJobs([]), START);
      await new Turns(ports, FACTS).end('objectives not met: stalled');
      await new Turns(ports, FACTS).end('stopped: leak');
      expect(calls).toEqual([
        'say objectives not met: stalled; best iteration 0',
        'resume false',
        'say stopped: leak',
        'resume false',
      ]);
    });

    it('takes no step once the run has its result, and one again once it is continued', async () => {
      const result: LedgerEvent = { event: 'result', at: AT, result: 'stopped: insufficient resources', best: 0 };
      const ended = portsOf(new ScriptedJobs([]), [...START, result]);
      await expect(new Turns(ended.ports, FACTS).turn({ kind: 'next' })).rejects.toThrow(
        'the run has its result: no step follows it',
      );
      const continued = portsOf(new ScriptedJobs([{ state: 'failed', reason: 'gone' }]), [
        ...START,
        result,
        { event: 'continued', at: AT, result: 'stopped: insufficient resources' },
      ]);
      await new Turns(continued.ports, FACTS).turn({ kind: 'next' });
      expect((continued.ports.jobs as ScriptedJobs).calls[0]).toBe(
        `start inspect {"spec":"/roots/job","copy":"space:measure/spec"}`,
      );
    });

    it("refuses to end a run with any text that is not one of R3's lines, writing and saying nothing", async () => {
      const { ports, calls } = portsOf(new ScriptedJobs([]), START);
      await expect(new Turns(ports, FACTS).end('stopped: something else')).rejects.toThrow(
        'not a result line of R3: "stopped: something else"',
      );
      expect(calls).toEqual([]);
    });
  });

  // R3: a run's result MUST be exactly one of its lines, and no other text ever ends a run (A24 result line).
  describe("R3's result line forms (A24 result line)", () => {
    const failure200 = 'x'.repeat(200);
    it.each([
      'release candidate',
      'objectives not met: stalled',
      'objectives not met: budget (iterations)',
      'objectives not met: budget (wall-clock hours)',
      'objectives not met: budget (GPU hours)',
      'objectives not met: ceiling',
      'stopped: specification changed',
      'stopped: held-out set changed',
      'stopped: preparation (checkout has 149 items of the 150 it needs)',
      'stopped: parity (530 tensors against 531)',
      'stopped: leak',
      'stopped: block import-rows failed (result: it imported 0 rows)',
      `stopped: block collect failed (${failure200})`,
      'stopped: block serve failed (the run model did not stop)',
      'stopped: time (score)',
      'stopped: memory',
      'stopped: insufficient resources',
      'stopped: consult strategist (malformed)',
      'stopped: consult defect-hunter (timeout)',
      'stopped: release check (loop-gate.stop.share)',
      'stopped: release check (chat template)',
    ])('accepts %s', (line) => {
      expect(resultLineFault(line)).toBeNull();
    });

    it.each([
      ['', 'is empty'],
      ['release candidate.', 'is none of its forms'],
      ['objectives not met: budget (days)', 'is none of its forms'],
      ['objectives not met: stalled; best iteration 2', 'is none of its forms'],
      ['stopped: parity ()', 'is none of its forms'],
      ['stopped: preparation (a\nb)', 'is none of its forms'],
      ['stopped: consult strategist (late)', 'is none of its forms'],
      ['stopped: block Train failed (gone)', 'is none of its forms'],
      [`stopped: block collect failed (${failure200}x)`, 'quotes a failure of 201 characters, past 200'],
      ['stopped: time ()', 'is none of its forms'],
    ])('refuses %j: it %s', (line, why) => {
      expect(resultLineFault(line)).toBe(why);
    });

    it('cuts a block failure to 200 characters, so the line it makes is always one of the forms', () => {
      const line = blockFailedLine('import-rows', `result: ${'y'.repeat(300)}`);
      expect(line).toBe(`stopped: block import-rows failed (result: ${'y'.repeat(192)})`);
      expect(resultLineFault(line)).toBeNull();
      // A failure of several lines, as a traceback is, is made one line, so the run still ends on one of R3's forms.
      const traced = blockFailedLine('train', 'Traceback:\r\n  File "lora.py"\n');
      expect(traced).toBe('stopped: block train failed (Traceback: File "lora.py" )');
      expect(resultLineFault(traced)).toBeNull();
    });

    it('refuses a ledger whose result or continued event holds a line outside R3, naming its line', () => {
      const launchLine = JSON.stringify(START[0]);
      expect(() =>
        parseLedger(`${launchLine}\n${JSON.stringify({ event: 'result', at: AT, result: 'done', best: 0 })}\n`),
      ).toThrow('ledger line 2: result "done" is not a result line of R3 (is none of its forms)');
      expect(() =>
        parseLedger(`${launchLine}\n${JSON.stringify({ event: 'continued', at: AT, result: 'stopped: x' })}\n`),
      ).toThrow('ledger line 2: result "stopped: x" is not a result line of R3 (is none of its forms)');
    });
  });
  /** A job event of iteration `iteration`, succeeded, as an earlier delivery appended it. */
  const ev = (iteration: number, block: string, job: string, extra: Partial<JobEvent> = {}): LedgerEvent => ({
    event: 'job',
    at: AT,
    iteration,
    block,
    job,
    state: 'succeeded',
    ...extra,
  });

  describe('a new set written for a gap (unit 5, R32, Answered 57)', () => {
    const POS = 'dddddddddddddddd';
    const BASE_Q = 'c000000000000010';
    const TRAIN = 'c100000000000001';
    const FUSE = 'c100000000000002';
    const QUANT = 'c100000000000003';
    const KEY = 'loop-gate.stop.share@positions.0';
    const GAP_KEY = 'behaviour.pass-pct@gap-1.1';
    const NOW = new Date(T0 + 2 * HOUR).toISOString();
    const ITEM = (n: number): string =>
      JSON.stringify({
        id: `g-${String(n)}`,
        system: 'sys',
        tools: [],
        messages: [{ role: 'user', content: `q${String(n)}` }],
      });
    const COPY = Array.from({ length: 20 }, (_, i) => `${ITEM(i + 1)}\n`).join('');
    const COPY_SHA = createHash('sha256').update(COPY).digest('hex');
    const GGUF = (c: string) => ({ path: 'model-q8_0.gguf', size: 9_000_000_000, sha256: sha(c) });
    const KNOWN_G: readonly JobView[] = [
      ...KNOWN,
      succeeded(BASE_Q, 'quantise', { outputs: [GGUF('8')] }),
      succeeded(QUANT, 'quantise', { outputs: [GGUF('7')] }),
    ];
    const SPEC_G = {
      base: BASE,
      objectives: [{ measure: 'loop-gate.stop.share', set: 'positions', compare: 'at least', value: 90 }],
      methods: ['lora-sft'],
      evals: {
        supplied: [{ id: 'positions', kind: 'loop-gate', folder: 'heldout/positions' }],
        update: [],
        write: [
          {
            id: 'checkout',
            systemPrompt: 'evals/s.md',
            toolSet: 'evals/t.json',
            workflow: 'evals/w.md',
            items: 200,
            minItems: 150,
            mix: { call: 60, 'no-call': 20, answer: 20 },
          },
        ],
        public: false,
        gap: { target: 'checkout', items: 20, minItems: 20 },
        maxNewSets: 2,
      },
      data: { train: 'train', licence: 'owned', publicLicences: [] },
      release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
    };
    const OBJECTIVE = { ...objectiveOn('loop-gate.stop.share', 'positions', 0, 'at least', 90), threshold: 2 };
    /** Iteration 1 measured 88 against a bar of 90, better than the base's 85, its analyst naming a gap. */
    const VERDICT: LedgerEvent = {
      event: 'verdict',
      at: AT,
      iteration: 1,
      numbers: { [KEY]: 88 },
      met: [],
      missed: [KEY],
      better: true,
      finding: null,
      cause: 'the rate',
      gap: 'refunds are not measured',
      wallClockHours: 6,
      gpuHours: 6,
    };
    const G0: readonly LedgerEvent[] = [
      LAUNCH,
      ev(0, 'inspect', 'eeeeeeeeeeeeeeee', { of: 'spec' }),
      ev(0, 'import-rows', SET_JOB, { of: 'rows' }),
      { ...frozenAt('positions', 0, 'loop-gate', sha('a'), POS), written: false },
      ev(0, 'parity', 'c000000000000009'),
      ev(0, 'quantise', BASE_Q),
      OBJECTIVE,
      { event: 'thresholds', at: AT, values: { [KEY]: 2 } },
      { event: 'reading', at: AT, iteration: 0, numbers: { [KEY]: 85 }, wallClockHours: 0, gpuHours: 0 },
      {
        event: 'preregistration',
        at: AT,
        iteration: 1,
        parent: 0,
        kind: 'recipe',
        target: 'learningRate',
        value: 0.00005,
        actsOn: null,
        predictions: { 'loop-gate.stop.share@positions': 'up' },
        sweep: null,
        text: 'Slower.',
        trained: { ...DEFAULTS, recipe: { ...DEFAULTS.recipe, learningRate: 0.00005 } },
      },
      ev(1, 'inspect', 'c100000000000000'),
      ev(1, 'train', TRAIN, { hours: 5 }),
      ev(1, 'fuse', FUSE),
      ev(1, 'quantise', QUANT),
      ev(1, 'measure', 'c100000000000004', { of: 'positions.0', reading: 1, numbers: { [KEY]: 88 }, hours: 1 }),
      ev(1, 'screen', 'c100000000000005', { of: 'cause' }),
      VERDICT,
      huntedNone(1),
    ];
    const screened = (match: boolean): Scripted => ({ result: { ...common('screen', { train: SET_JOB }), match } });
    const validated = (items: number): Scripted => ({
      result: {
        ...common('validate-evals', { 'frozen.1': POS, train: SET_JOB }),
        set: { id: 'gap-1', version: 1, kind: 'behaviour', items },
        dropped: {},
        assertions: {},
      },
      outputs: [{ path: 'set.jsonl', size: COPY.length, sha256: COPY_SHA }],
    });
    const scored = (x: number): Scripted => ({
      result: {
        ...common('score', { set: 'c000000000000002' }),
        set: { id: 'gap-1', version: 1, sha256: COPY_SHA, items: 20 },
        numbers: { 'behaviour.pass-pct': x },
        positions: scorePositions(20),
      },
      outputs: [{ path: 'transcripts.jsonl', size: 100, sha256: sha('6') }],
    });
    const answer = (member: string, text: string): TurnInput => ({
      kind: 'gather',
      tag: tagOf(1, member, 1),
      tried: { kind: 'answer', text },
    });
    const WRITE: readonly TurnInput[] = [
      { kind: 'next' },
      { kind: 'next' },
      answer('eval-writer', 'ITEMS 20 /spaces/eval/drafts/gap-1.1-1.jsonl'),
      { kind: 'next' },
      answer('eval-reviewer', 'ACCEPT 20 REFUSE 0 /spaces/eval/reviews/gap-1.1-1.txt'),
      { kind: 'next' },
    ];
    /** A served reading: its serve, its one chunk, its score and its removal. */
    const READING: readonly TurnInput[] = Array.from({ length: 4 }, () => ({ kind: 'next' }) as const);

    async function deliver(
      ledger: readonly LedgerEvent[],
      script: readonly Scripted[],
      inputs: readonly TurnInput[],
      spec: unknown = SPEC_G,
    ) {
      const jobs = new ScriptedJobs(script, KNOWN_G);
      const held = portsOf(jobs, ledger, undefined, spec, { ...SERVED, space: [['gap-1.1/set.jsonl', COPY]] });
      const turns = new Turns(held.ports, FACTS);
      for (const input of inputs) await turns.turn(input);
      return { ...held, jobs };
    }

    describe("the defect-hunter's turn of iteration 1 (R7, R14, R32; Answered 69 and 72)", () => {
      const MEASURE_1 = 'c100000000000004';
      /** G0 before the hunter's turn, and the measure job's result by position. */
      const H0 = G0.slice(0, -1);
      const KNOWN_H: readonly JobView[] = [
        ...KNOWN_G,
        succeeded(MEASURE_1, 'measure', {
          result: {
            ...common('measure', {}),
            set: { id: 'positions', version: 0, sha256: sha('a'), items: 2 },
            numbers: { 'loop-gate.stop.share': 88 },
            positions: { passed: [1, 0], assertion: [3, 3], tokens: [12, 40], ms: [800, 950] },
          },
        }),
      ];
      const LAB: LedgerEvent = {
        event: 'hunt',
        at: NOW,
        iteration: 1,
        step: 'lab',
        script: 'lab/attn.py',
        block: 'fuse',
        on: 1,
        job: FUSE,
      };
      const RAN: LedgerEvent = {
        event: 'hunt',
        at: NOW,
        iteration: 1,
        step: 'ran',
        job: 'c000000000000001',
        numbers: { m001: 0.25, m002: 3 },
        reason: null,
      };
      const hunter = (attempt: 1 | 2, text: string): TurnInput => ({
        kind: 'gather',
        tag: tagOf(1, 'defect-hunter', attempt),
        tried: { kind: 'answer', text },
      });
      async function hunt(
        ledger: readonly LedgerEvent[],
        script: readonly Scripted[],
        inputs: readonly TurnInput[],
        channel: readonly (readonly [string, string])[] = [],
        verdict: LedgerEvent = VERDICT,
      ) {
        const jobs = new ScriptedJobs(script, KNOWN_H);
        const held = portsOf(
          jobs,
          ledger.map((e) => (e === VERDICT ? verdict : e)),
          undefined,
          SPEC_G,
          {
            ...SERVED,
            channel,
          },
        );
        const turns = new Turns(held.ports, FACTS);
        for (const input of inputs) await turns.turn(input);
        return { ...held, jobs, own: held.events.slice(ledger.length) };
      }
      const labResult = (result: Readonly<Record<string, unknown>>): Scripted => ({ result });
      /** `screen` against every frozen set (R14), as the pattern's screen gives it. */
      const screenedFrozen = (match: boolean): Scripted => ({
        result: { ...common('screen', { 'frozen.1': POS }), match },
      });
      const PATTERN_ASK = [
        'consult defect-hunter',
        tagOf(1, 'defect-hunter', 1),
        "Your lab script's numbers for iteration 1:",
        'm001 0.25',
        'm002 3',
        'Answer PATTERN <one line> or NONE, optionally followed by GAP <one line>, a behaviour the sets do not measure.',
      ].join('\n');

      it('writes the numbers file, asks, runs the lab on the fused job, gives its numbers alone, screens and records the pattern', async () => {
        const { jobs, calls, own } = await hunt(
          H0,
          [labResult({ m001: 0.25, m002: 3 }), screenedFrozen(false)],
          [
            { kind: 'next' },
            hunter(1, 'I will read the fused weights.\nLAB lab/attn.py ON fuse 1'),
            { kind: 'next' },
            { kind: 'next' },
            hunter(1, 'PATTERN long replies lose the call'),
          ],
          [['lab/attn.py', 'print(1)\n']],
        );
        expect(calls).toContain(
          `writeText lab/iteration-1.json ${JSON.stringify({ sets: [{ passed: [1, 0], assertion: [3, 3], tokens: [12, 40], ms: [800, 950] }] })}`,
        );
        expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
          `start lab {"script":"/channel/lab/attn.py","numbers":"/channel/lab/iteration-1.json","fuse":"${FUSE}"}`,
          `start screen {"text":"/channel/lab/pattern-1.txt","frozen":["${POS}"]}`,
        ]);
        const consults = calls.filter((c) => c.startsWith('consult '));
        expect(consults[0]?.split('\n').slice(0, 3)).toEqual([
          'consult defect-hunter',
          tagOf(1, 'defect-hunter', 1),
          "Iteration 1's numbers, by measure and set:",
        ]);
        expect(consults[1]).toBe(PATTERN_ASK);
        expect(calls).toContain('writeText lab/pattern-1.txt long replies lose the call');
        expect(own).toEqual([
          { ...LAB, at: NOW },
          { event: 'started', at: NOW, block: 'lab', job: 'c000000000000001', arguments: expect.any(String) as string },
          RAN,
          {
            event: 'started',
            at: NOW,
            block: 'screen',
            job: 'c000000000000002',
            arguments: expect.any(String) as string,
          },
          {
            event: 'job',
            at: NOW,
            iteration: 1,
            block: 'screen',
            job: 'c000000000000002',
            state: 'succeeded',
            of: 'pattern',
          },
          {
            event: 'hunt',
            at: NOW,
            iteration: 1,
            step: 'pattern',
            pattern: 'long replies lose the call',
            gap: null,
            withheld: false,
          },
        ]);
      });

      it('ends its turn on NONE, and on a lab result of another shape with its reason, never ending the run', async () => {
        const none = await hunt(H0, [], [{ kind: 'next' }, hunter(1, 'NONE')]);
        // Another member's answer is not the defect-hunter's: nothing of it is read.
        const other = await hunt(
          H0,
          [],
          [
            { kind: 'next' },
            { kind: 'gather', tag: tagOf(1, 'strategist', 1), tried: { kind: 'answer', text: 'NONE' } },
          ],
        );
        expect(other.own).toEqual([]);
        expect(none.own).toEqual([
          { event: 'hunt', at: NOW, iteration: 1, step: 'lab', script: null, block: null, on: null, job: null },
        ]);
        expect(none.jobs.calls.filter((c) => c.startsWith('start '))).toEqual([]);
        const bad = await hunt([...H0, LAB], [labResult({ score: 1 })], [{ kind: 'next' }]);
        expect(bad.own.at(-1)).toEqual({
          event: 'hunt',
          at: NOW,
          iteration: 1,
          step: 'ran',
          job: 'c000000000000001',
          numbers: null,
          reason: "lab job c000000000000001's result: the key score is not ^m[0-9]{3}$",
        });
        expect(resultOf(bad.events)).toBeNull();
      });

      it("withholds a pattern and gap that match a held-out item (R14), and records the hunter's gap beside the analyst's not measured", async () => {
        const withheld = await hunt(
          [...H0, LAB, RAN],
          [screenedFrozen(true)],
          [{ kind: 'next' }, hunter(1, 'PATTERN item p-7\nGAP item p-7')],
        );
        expect(withheld.own.at(-1)).toEqual({
          event: 'hunt',
          at: NOW,
          iteration: 1,
          step: 'pattern',
          pattern: null,
          gap: null,
          withheld: true,
        });
        const beside = await hunt(
          [...H0, LAB, RAN],
          [screenedFrozen(false)],
          [{ kind: 'next' }, hunter(1, 'NONE\nGAP long tool results')],
        );
        expect(beside.own.slice(-2)).toEqual([
          {
            event: 'hunt',
            at: NOW,
            iteration: 1,
            step: 'pattern',
            pattern: null,
            gap: 'long tool results',
            withheld: false,
          },
          {
            event: 'gap',
            at: NOW,
            iteration: 1,
            by: 'defect-hunter',
            set: 'none',
            outcome: 'gap not measured: one set an iteration',
            tried: 0,
            of: 2,
          },
        ]);
        // The second gap settles nothing: the analyst's is screened next.
        const next = await hunt(beside.events, [screened(false)], [{ kind: 'next' }]);
        expect(next.jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
          `start screen {"text":"/channel/gaps/iteration-1.txt","train":"${SET_JOB}"}`,
        ]);
        expect(next.calls).toContain('writeText gaps/iteration-1.txt refunds are not measured');
      });

      it("writes the set for the hunter's gap when the analyst named none, by the defect-hunter", async () => {
        const { calls, jobs } = await hunt(
          [...H0, LAB, RAN],
          [screenedFrozen(false), screened(false)],
          [{ kind: 'next' }, hunter(1, 'NONE\nGAP long tool results'), { kind: 'next' }],
          [],
          { ...VERDICT, gap: undefined },
        );
        expect(jobs.calls.filter((c) => c.startsWith('start ')).at(-1)).toBe(
          `start screen {"text":"/channel/gaps/iteration-1.txt","train":"${SET_JOB}"}`,
        );
        expect(calls).toContain('writeText gaps/iteration-1.txt long tool results');
        const matched = await hunt(
          [...H0, LAB, RAN],
          [screenedFrozen(false), screened(true)],
          [{ kind: 'next' }, hunter(1, 'NONE\nGAP long tool results'), { kind: 'next' }],
          [],
          { ...VERDICT, gap: undefined },
        );
        expect(matched.own.at(-1)).toEqual({
          event: 'gap',
          at: NOW,
          iteration: 1,
          by: 'defect-hunter',
          set: 'gap-1',
          outcome: 'gap not measured: gap-1 (its line matches a training row)',
          tried: 1,
          of: 2,
        });
        expect(matched.own.filter((e) => e.event === 'gap')).toHaveLength(1);
      });

      it('asks once more on a script it cannot read, then ends the run malformed on one over 262,144 bytes', async () => {
        const { calls, events } = await hunt(
          H0,
          [],
          [{ kind: 'next' }, hunter(1, 'LAB lab/missing.py ON fuse 1'), hunter(2, 'LAB lab/big.py ON fuse 1')],
          [['lab/big.py', 'x'.repeat(262_145)]],
        );
        expect(
          calls
            .filter((c) => c.startsWith('consult '))
            .at(-1)
            ?.split('\n')
            .at(-1),
        ).toBe(
          "Your last answer was refused: lab/missing.py cannot be read from the channel's space (readText lab/missing.py: no channel file in this test). Answer again in your forms.",
        );
        expect(resultOf(events)).toMatchObject({
          result: 'stopped: consult defect-hunter (malformed)',
          detail: 'lab/big.py is 262145 bytes, over the 262144 a lab script may be',
        });
      });
    });

    it("screens the gap's line against the training set, writes gap-1, reads the base three times and the best once, and joins it above the base's median; no objective moved (A31 update half)", async () => {
      const script = [screened(false), validated(20), scored(40), scored(44), scored(42), scored(46)];
      const { jobs, calls, events, ports } = await deliver(G0, script, [
        ...WRITE,
        ...READING,
        ...READING,
        ...READING,
        ...READING,
        { kind: 'next' },
      ]);
      expect(jobs.calls.filter((c) => c.startsWith('start ')).slice(0, 2)).toEqual([
        `start screen {"text":"/channel/gaps/iteration-1.txt","train":"${SET_JOB}"}`,
        `start validate_evals {"spec":"${SPEC_TARGET}","set":"gap-1","version":1,"draft":"space:eval/drafts/gap-1.1-1.jsonl","refusals":"space:eval/reviews/gap-1.1-1.txt","frozen":["${POS}"],"train":"${SET_JOB}","base":"${BASE}","dropped":"space:eval/dropped/gap-1.1","measure":"space:measure/gap-1.1"}`,
      ]);
      expect(calls).toContain('writeText gaps/iteration-1.txt refunds are not measured');
      expect(calls).toContain('writeSpace eval gaps/gap-1/gap.txt refunds are not measured');
      expect(calls.find((c) => c.startsWith('consult eval-writer'))).toBe(
        [
          'consult eval-writer',
          tagOf(1, 'eval-writer', 1),
          'Write the set gap-1.1: 20 behaviour items, at least 20, the mix call 60, no-call 20, answer 20, for the gap below.',
          'system prompt /spaces/eval/targets/checkout/system-prompt.md',
          'tool set /spaces/eval/targets/checkout/tool-set.json',
          'workflow /spaces/eval/targets/checkout/workflow.md',
          'gap /spaces/eval/gaps/gap-1/gap.txt',
          'Write the items to /spaces/eval/drafts/gap-1.1-1.jsonl and answer ITEMS <n> /spaces/eval/drafts/gap-1.1-1.jsonl.',
        ].join('\n'),
      );
      // R25: the base's three readings and the best's one sized before the first serve: 4 readings of 4 posts.
      expect(calls.filter((c) => c.startsWith('size'))).toEqual(['size {"evalset":1}', 'size {"reading":16}']);
      const serves = calls.filter((c) => c.startsWith('serve '));
      expect(serves.filter((c) => c.includes(`"job":"${BASE_Q}"`))).toHaveLength(6);
      expect(serves.filter((c) => c.includes(`"job":"${QUANT}"`))).toHaveLength(2);
      const tail = events.slice(-4);
      expect(tail).toEqual([
        { event: 'reading', at: NOW, iteration: 0, numbers: { [GAP_KEY]: 42 }, wallClockHours: 3, gpuHours: 0 },
        { event: 'reading', at: NOW, iteration: 1, numbers: { [GAP_KEY]: 46 }, wallClockHours: 1, gpuHours: 0 },
        { event: 'thresholds', at: NOW, values: { [KEY]: 2, [GAP_KEY]: 5 } },
        {
          event: 'objective',
          at: NOW,
          measure: 'behaviour.pass-pct',
          set: 'gap-1',
          version: 1,
          compare: 'above',
          value: 42,
          tolerance: null,
          threshold: 5,
          from: { iteration: 1, gap: 'refunds are not measured' },
          band: [10, 90],
          bestOnIt: 46,
        },
      ]);
      // A join adds one objective beside the job's own and moves or removes none (R32).
      expect(events.filter((e) => e.event === 'objective')).toEqual([OBJECTIVE, tail[3]]);
      expect(parseLedger(events.map((e) => JSON.stringify(e)).join('\n'))).toEqual(events);
      // Then iteration 2 starts: the gap is settled, so the next delivery is its inspect.
      expect(calls.at(-1)).toBe(`continueWith ${NEXT}`);
      await expect(new Turns(ports, FACTS).turn({ kind: 'next' })).rejects.toThrow('ScriptedJobs: no job scripted');
      expect(jobs.calls.at(-1)).toBe(`start inspect {"spec":"/roots/job","copy":"space:measure/spec"}`);
    });

    const gapEvent = (set: string, outcome: string, tried: number, of = 2): Extract<LedgerEvent, { event: 'gap' }> => ({
      event: 'gap',
      at: NOW,
      iteration: 1,
      by: 'analyst',
      set,
      outcome,
      tried,
      of,
    });
    const after = (all: readonly LedgerEvent[]) => all.slice(G0.length).filter((e) => e.event !== 'started');

    it('records gap not measured at the bound of maxNewSets and consults no one (R32)', async () => {
      const tried = gapEvent('gap-1', 'gap not measured: gap-1 (its line matches a training row)', 1, 1);
      const { jobs, calls, events } = await deliver([...G0, { ...tried, iteration: 0 }], [], [{ kind: 'next' }], {
        ...SPEC_G,
        evals: { ...SPEC_G.evals, maxNewSets: 1 },
      });
      expect(after(events)).toEqual([
        { ...tried, iteration: 0 },
        gapEvent('gap-2', 'gap not measured: 1 of 1 new sets written', 1, 1),
      ]);
      expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([]);
      expect(calls.filter((c) => c.startsWith('consult'))).toEqual([]);
    });

    it('withholds a gap whose line matches a training row, and the try counts', async () => {
      const { events, calls } = await deliver(G0, [screened(true)], [{ kind: 'next' }]);
      expect(after(events)).toEqual([
        { ...(ev(1, 'screen', 'c000000000000001', { of: 'gap-1' }) as JobEvent), at: NOW },
        gapEvent('gap-1', 'gap not measured: gap-1 (its line matches a training row)', 1),
      ]);
      expect(calls.filter((c) => c.startsWith('consult'))).toEqual([]);
    });

    it('joins nothing when the set has fewer items than its least count, or its validation fails, and the run goes on', async () => {
      const short = await deliver(G0, [screened(false), validated(19)], WRITE);
      expect(after(short.events).filter((e) => e.event === 'gap' || e.event === 'frozen')).toEqual([
        gapEvent('gap-1', 'gap not measured: gap-1 (it has 19 items of the 20 it needs)', 1),
      ]);
      expect(resultOf(short.events)).toBeNull();
      expect(short.calls.at(-1)).toBe(`continueWith ${NEXT}`);
      const failed = await deliver(G0, [screened(false), { state: 'failed', reason: 'item 3 copies select.0' }], WRITE);
      expect(after(failed.events).filter((e) => e.event === 'gap')).toEqual([
        gapEvent('gap-1', 'gap not measured: gap-1 (its validation failed: item 3 copies select.0)', 1),
      ]);
      expect(resultOf(failed.events)).toBeNull();
    });

    it("joins nothing when the base's median on the set is outside the band, and reads no other iteration on it", async () => {
      const { events, calls } = await deliver(
        G0,
        [screened(false), validated(20), scored(95), scored(96.04), scored(97)],
        [...WRITE, ...READING, ...READING, ...READING, { kind: 'next' }],
      );
      expect(events.at(-1)).toEqual(
        gapEvent('gap-1', 'gap not measured: gap-1 (the base passes 96.0, outside 10 to 90)', 1),
      );
      expect(events.filter((e) => e.event === 'objective' || e.event === 'thresholds')).toEqual(
        G0.filter((e) => e.event === 'objective' || e.event === 'thresholds'),
      );
      expect(calls.filter((c) => c.startsWith('serve ') && c.includes(`"job":"${QUANT}"`))).toEqual([]);
    });

    it('joins nothing when the base passes under the band, and writes no set for an iteration that met every objective', async () => {
      const low = await deliver(
        G0,
        [screened(false), validated(20), scored(4), scored(5), scored(6)],
        [...WRITE, ...READING, ...READING, ...READING, { kind: 'next' }],
      );
      expect(low.events.at(-1)).toEqual(
        gapEvent('gap-1', 'gap not measured: gap-1 (the base passes 5.0, outside 10 to 90)', 1),
      );
      const parsed = parseSpec(SPEC_G);
      if (!parsed.ok) throw new Error(parsed.field);
      const met = G0.map((e) => (e.event === 'verdict' ? { ...e, met: [KEY], missed: [] } : e));
      expect(gapStep(parsed.spec, met, FACTS.chatTimeoutMs)).toBeNull();
      expect(gapStep(parsed.spec, G0, FACTS.chatTimeoutMs)).toEqual({
        step: 'screen',
        id: 'gap-1',
        line: 'refunds are not measured',
      });
    });

    // A35's unit half, the rest of its expectation (R32).
    it('joins nothing when the base passes 4.0, and the run goes on to its next iteration (A35)', async () => {
      const { events, calls } = await deliver(
        G0,
        [screened(false), validated(20), scored(4), scored(4), scored(3)],
        [...WRITE, ...READING, ...READING, ...READING, { kind: 'next' }],
      );
      expect(events.at(-1)).toEqual(
        gapEvent('gap-1', 'gap not measured: gap-1 (the base passes 4.0, outside 10 to 90)', 1),
      );
      expect(resultOf(events)).toBeNull();
      expect(calls.at(-1)).toBe(`continueWith ${NEXT}`);
    });

    it('records a third GAP 2 of 2 new sets written with maxNewSets 2, and consults no eval-writer (A35)', async () => {
      const two = [
        { ...gapEvent('gap-1', 'gap not measured: gap-1 (its line matches a training row)', 1), iteration: 0 },
        { ...gapEvent('gap-2', 'gap not measured: gap-2 (its line matches a training row)', 2), iteration: 0 },
      ];
      const { jobs, calls, events } = await deliver([...G0, ...two], [], [{ kind: 'next' }]);
      expect(after(events)).toEqual([...two, gapEvent('gap-3', 'gap not measured: 2 of 2 new sets written', 2)]);
      expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([]);
      expect(calls.filter((c) => c.startsWith('consult'))).toEqual([]);
      expect(calls.at(-1)).toBe(`continueWith ${NEXT}`);
    });

    it('writes no set with maxNewSets 0, nor with no evals.gap and no set to write (A35)', async () => {
      const none = await deliver(G0, [], [{ kind: 'next' }], { ...SPEC_G, evals: { ...SPEC_G.evals, maxNewSets: 0 } });
      expect(after(none.events)).toEqual([gapEvent('gap-1', 'gap not measured: 0 of 0 new sets written', 0, 0)]);
      expect(none.calls.filter((c) => c.startsWith('consult'))).toEqual([]);
      expect(none.jobs.calls.filter((c) => c.startsWith('start '))).toEqual([]);
      const ungapped = {
        ...SPEC_G,
        evals: { supplied: SPEC_G.evals.supplied, update: [], write: [], public: false },
      };
      const parsed = parseSpec(ungapped);
      if (!parsed.ok) throw new Error(parsed.field);
      expect(gapStep(parsed.spec, G0, FACTS.chatTimeoutMs)).toBeNull();
      // With no gap to write, the next delivery is iteration 2's inspect: no screen, no consult, no gap event.
      const jobs = new ScriptedJobs([], KNOWN_G);
      const held = portsOf(jobs, G0, undefined, ungapped, { ...SERVED, space: [['gap-1.1/set.jsonl', COPY]] });
      await expect(new Turns(held.ports, FACTS).turn({ kind: 'next' })).rejects.toThrow(
        'ScriptedJobs: no job scripted',
      );
      expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
        `start inspect {"spec":"/roots/job","copy":"space:measure/spec"}`,
      ]);
      expect(held.calls.filter((c) => c.startsWith('consult'))).toEqual([]);
      expect(held.events.slice(G0.length).filter((e) => e.event === 'gap')).toEqual([]);
    });

    it('goes to the release check when the iteration met every objective though its analyst answered GAP, and the report names the gap (A35)', async () => {
      const met = G0.map((e) => (e.event === 'verdict' ? { ...e, met: [KEY], missed: [] } : e));
      const jobs = new ScriptedJobs([], KNOWN_G);
      const held = portsOf(jobs, met, undefined, SPEC_G, { ...SERVED, space: [['gap-1.1/set.jsonl', COPY]] });
      await expect(new Turns(held.ports, FACTS).turn({ kind: 'next' })).rejects.toThrow(
        'the fuse job of the release candidate could not be read: job_unknown',
      );
      expect(held.calls.filter((c) => c.startsWith('consult') || c.startsWith('writeText gaps/'))).toEqual([]);
      expect(held.events.filter((e) => e.event === 'gap')).toEqual([]);
      expect(renderReport(held.events, DEFAULTS)).toContain(
        '<li>iteration 1, analyst: gap named and not measured: refunds are not measured (it met every objective)</li>',
      );
    });

    it("moves, removes or re-versions no objective or set, whatever the gap's screen, draft and base readings (A35)", async () => {
      const runs = await Promise.all([
        deliver(G0, [screened(true)], [{ kind: 'next' }]),
        deliver(G0, [screened(false), validated(19)], WRITE),
        deliver(G0, [screened(false), { state: 'failed', reason: 'item 3 copies select.0' }], WRITE),
        deliver(
          G0,
          [screened(false), validated(20), scored(95), scored(96.04), scored(97)],
          [...WRITE, ...READING, ...READING, ...READING, { kind: 'next' }],
        ),
        deliver(
          G0,
          [screened(false), validated(20), scored(40), scored(44), scored(42), scored(46)],
          [...WRITE, ...READING, ...READING, ...READING, ...READING, { kind: 'next' }],
        ),
      ]);
      const jobsOwn = G0.filter((e) => e.event === 'objective');
      for (const { events } of runs) {
        const objectives = events.filter((e) => e.event === 'objective');
        expect(objectives.slice(0, jobsOwn.length)).toEqual(jobsOwn);
        expect(objectives.slice(jobsOwn.length).map((o) => [o.set, o.version, o.compare])).toEqual(
          objectives.length > jobsOwn.length ? [['gap-1', 1, 'above']] : [],
        );
        // After parity a set is frozen only as a new gap set's version 1, never another version of a set.
        const parity = events.findIndex((e) => e.event === 'job' && e.block === 'parity');
        const later = events.slice(parity).flatMap((e) => (e.event === 'frozen' ? [[e.set, e.version]] : []));
        expect(later.filter(([set, version]) => set !== 'gap-1' || version !== 1)).toEqual([]);
      }
      expect(runs.map((r) => r.events.filter((e) => e.event === 'objective').length)).toEqual([1, 1, 1, 1, 2]);
    });
  });

  describe("an iteration's data steps (unit 5, R13, R14, Answered 56)", () => {
    const POS = 'dddddddddddddddd';
    const NOW = new Date(T0 + 2 * HOUR).toISOString();
    const NONE = { added: 0, removed: 0, replaced: 0 };
    const shapes = (shape: string, counts: Partial<typeof NONE>) => ({
      call: NONE,
      'answer-at-start': NONE,
      'answer-after-result': NONE,
      'text-and-call': NONE,
      other: NONE,
      [shape]: { ...NONE, ...counts },
    });
    const SPEC_D = {
      base: BASE,
      objectives: [{ measure: 'loop-gate.stop.share', set: 'positions', compare: 'at least', value: 90 }],
      methods: ['lora-sft'],
      evals: {
        supplied: [{ id: 'positions', kind: 'loop-gate', folder: 'heldout/positions' }],
        update: [],
        write: [],
        public: false,
        maxNewSets: 0,
      },
      data: { train: 'train', licence: 'owned', publicLicences: [] },
      release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
    };
    const prereg = (target: string): LedgerEvent => ({
      event: 'preregistration',
      at: AT,
      iteration: 1,
      parent: 0,
      kind: 'data',
      target,
      value: null,
      actsOn: null,
      predictions: { 'loop-gate.stop.share@positions': 'up' },
      sweep: null,
      text: 'More answers after a result.',
      trained: DEFAULTS,
    });
    const atData = (target: string): readonly LedgerEvent[] => [
      LAUNCH,
      ev(0, 'inspect', 'eeeeeeeeeeeeeeee', { of: 'spec' }),
      ev(0, 'inspect', 'e000000000000001', { of: 'input', files: 0 }),
      ev(0, 'import-rows', SET_JOB, { of: 'rows' }),
      { ...frozenAt('positions', 0, 'loop-gate', sha('a'), POS), written: false },
      { ...objectiveOn('loop-gate.stop.share', 'positions', 0, 'at least', 90), threshold: 2 },
      { event: 'thresholds', at: AT, values: { 'loop-gate.stop.share@positions.0': 2 } },
      prereg(target),
      ev(1, 'inspect', 'c100000000000000'),
    ];
    const ADD = 'add-rows:answer-after-result';
    const screened = (match: boolean): Scripted => ({
      result: { ...common('screen', { 'frozen.1': POS }), match },
    });
    const exported: Scripted = { result: { ...common('export-rows', { set: SET_JOB }), rows: 1000 } };
    const imported = (shape: string, counts: Partial<typeof NONE>): Scripted => ({
      result: {
        ...common('import-rows', { parent: SET_JOB }),
        rows: 1039,
        tokens: 900_000,
        shapes: shapes(shape, counts),
      },
    });
    const answer = (member: string, text: string, attempt: 1 | 2 = 1): TurnInput => ({
      kind: 'gather',
      tag: tagOf(1, member, attempt),
      tried: { kind: 'answer', text },
    });
    async function deliver(
      ledger: readonly LedgerEvent[],
      script: readonly (Scripted | JobRefusal)[],
      inputs: readonly TurnInput[],
    ) {
      const jobs = new ScriptedJobs(script, KNOWN);
      const held = portsOf(jobs, ledger, undefined, SPEC_D);
      const turns = new Turns(held.ports, FACTS);
      for (const input of inputs) await turns.turn(input);
      return { ...held, jobs };
    }
    const consulted = (member: string, round: number, items: number, refused: number | null): LedgerEvent => ({
      event: 'consulted',
      at: NOW,
      iteration: 1,
      member,
      of: 'rows',
      round,
      items,
      refused,
    });

    it("screens the change, exports the parent's rows, consults the curator and the reviewer twice, imports, reviews and leaks before train", async () => {
      const { jobs, calls, events } = await deliver(
        atData(ADD),
        [
          screened(false),
          exported,
          imported('answer-after-result', { added: 39 }),
          { result: { ...common('review-data', { set: 'c000000000000003' }), checked: 39, refused: 0 } },
          { result: { ...common('leak', { set: 'c000000000000003', 'frozen.1': POS }), matches: 0 } },
        ],
        [
          { kind: 'next' },
          { kind: 'next' },
          { kind: 'next' },
          answer('data-curator', 'ROWS 40 /spaces/train/rows/iteration-1-1.jsonl'),
          { kind: 'next' },
          answer('data-reviewer', 'ACCEPT 38 REFUSE 2 /spaces/train/reviews/iteration-1-1.txt'),
          { kind: 'next' },
          answer('data-curator', 'ROWS 40 /spaces/train/rows/iteration-1-2.jsonl'),
          { kind: 'next' },
          answer('data-reviewer', 'ACCEPT 39 REFUSE 1 /spaces/train/reviews/iteration-1-2.txt'),
          { kind: 'next' },
          { kind: 'next' },
          { kind: 'next' },
        ],
      );
      const rows = 'c000000000000003';
      expect(jobs.calls.filter((c) => c.startsWith('start ') || c.startsWith('collect '))).toEqual([
        `start screen {"text":"/channel/changes/iteration-1.txt","frozen":["${POS}"]}`,
        `start export_rows {"set":"${SET_JOB}","out":"space:train/working/iteration-1"}`,
        'collect c000000000000002',
        `start import_rows {"rows":"space:train/rows/iteration-1-2.jsonl","parent":"${SET_JOB}","operation":"add-rows","base":"${BASE}","refusals":"space:train/reviews/iteration-1-2.txt"}`,
        `start review_data {"set":"${rows}"}`,
        `start leak {"set":"${rows}","frozen":["${POS}"]}`,
      ]);
      expect(calls).toContain(
        'writeText changes/iteration-1.txt CHANGE data add-rows:answer-after-result\nMore answers after a result.',
      );
      expect(calls.filter((c) => c.startsWith('consult'))).toEqual([
        [
          'consult data-curator',
          tagOf(1, 'data-curator', 1),
          'Iteration 1 makes the change CHANGE data add-rows:answer-after-result.',
          'Its reason: More answers after a result.',
          'The rows it changes: /spaces/train/working/iteration-1/rows.jsonl.',
          'Write the rows to /spaces/train/rows/iteration-1-1.jsonl and answer ROWS <n> /spaces/train/rows/iteration-1-1.jsonl.',
        ].join('\n'),
        [
          'consult data-reviewer',
          tagOf(1, 'data-reviewer', 1),
          'Review the 40 rows of /spaces/train/rows/iteration-1-1.jsonl for the change CHANGE data add-rows:answer-after-result.',
          'Write one line for each row you refuse, its position and its reason, to /spaces/train/reviews/iteration-1-1.txt, and answer ACCEPT <n> REFUSE <m> /spaces/train/reviews/iteration-1-1.txt.',
        ].join('\n'),
        [
          'consult data-curator',
          tagOf(1, 'data-curator', 1),
          'Iteration 1 makes the change CHANGE data add-rows:answer-after-result.',
          'Its reason: More answers after a result.',
          'The rows it changes: /spaces/train/working/iteration-1/rows.jsonl.',
          'Rewrite the rows the reviewer refused, each listed with its reason in /spaces/train/reviews/iteration-1-1.txt, in /spaces/train/rows/iteration-1-1.jsonl, and write the whole file again.',
          'Write the rows to /spaces/train/rows/iteration-1-2.jsonl and answer ROWS <n> /spaces/train/rows/iteration-1-2.jsonl.',
        ].join('\n'),
        expect.stringContaining('Review the 40 rows of /spaces/train/rows/iteration-1-2.jsonl'),
      ]);
      expect(events.slice(atData(ADD).length).filter((e) => e.event !== 'started')).toEqual([
        { ...(ev(1, 'screen', 'c000000000000001', { of: 'change' }) as JobEvent), at: NOW },
        { ...(ev(1, 'export-rows', 'c000000000000002', { of: 'rows' }) as JobEvent), at: NOW },
        consulted('data-curator', 1, 40, null),
        consulted('data-reviewer', 1, 38, 2),
        consulted('data-curator', 2, 40, null),
        consulted('data-reviewer', 2, 39, 1),
        { ...(ev(1, 'import-rows', rows, { of: 'rows' }) as JobEvent), at: NOW },
        { ...(ev(1, 'review-data', 'c000000000000004', { of: 'rows' }) as JobEvent), at: NOW },
        { ...(ev(1, 'leak', 'c000000000000005', { of: 'rows' }) as JobEvent), at: NOW },
      ]);
      expect(iterationStep(events, 1, FACTS.chatTimeoutMs)).toBe('train');
      expect(parseLedger(events.map((e) => JSON.stringify(e)).join('\n'))).toEqual(events);
    });

    it("withholds the reason of a change whose line matches a held-out item, and asks a removal's ids with no review", async () => {
      const removal = 'remove-rows:answer-at-start';
      const { calls, jobs } = await deliver(
        atData(removal),
        [screened(true), exported, imported('answer-at-start', { removed: 12 })],
        [
          { kind: 'next' },
          { kind: 'next' },
          { kind: 'next' },
          answer('data-curator', 'REMOVE 12 /spaces/train/rows/iteration-1-1.txt'),
          { kind: 'next' },
        ],
      );
      expect(calls.filter((c) => c.startsWith('consult'))).toEqual([
        [
          'consult data-curator',
          tagOf(1, 'data-curator', 1),
          'Iteration 1 makes the change CHANGE data remove-rows:answer-at-start.',
          'The rows it changes: /spaces/train/working/iteration-1/rows.jsonl.',
          'Write the ids of the rows to remove, one a line, to /spaces/train/rows/iteration-1-1.txt and answer REMOVE <n> /spaces/train/rows/iteration-1-1.txt.',
        ].join('\n'),
      ]);
      expect(jobs.calls.filter((c) => c.startsWith('start import_rows'))).toEqual([
        `start import_rows {"rows":"space:train/rows/iteration-1-1.txt","parent":"${SET_JOB}","operation":"remove-rows","base":"${BASE}"}`,
      ]);
    });

    const CURATED: readonly LedgerEvent[] = [
      ...atData(ADD),
      ev(1, 'screen', 'c100000000000006', { of: 'change' }),
      ev(1, 'export-rows', 'c100000000000007', { of: 'rows' }),
      consulted('data-curator', 1, 40, null),
      consulted('data-reviewer', 1, 40, 0),
    ];

    it('ends stopped: block import-rows failed when the rows changed are not the change (R13), and stopped: leak on a match', async () => {
      const other = await deliver(CURATED, [imported('call', { added: 40 })], [{ kind: 'next' }]);
      expect(resultOf(other.events)?.result).toBe(
        'stopped: block import-rows failed (result: import-rows changed rows of the shape call (added), not answer-after-result alone)',
      );
      expect(other.jobs.calls.filter((c) => c.startsWith('start import_rows'))).toEqual([
        `start import_rows {"rows":"space:train/rows/iteration-1-1.jsonl","parent":"${SET_JOB}","operation":"add-rows","base":"${BASE}","refusals":"space:train/reviews/iteration-1-1.txt"}`,
      ]);
      const leaked = await deliver(
        [
          ...CURATED,
          ev(1, 'import-rows', 'c100000000000008', { of: 'rows' }),
          ev(1, 'review-data', 'c100000000000009', { of: 'rows' }),
        ],
        [{ result: { ...common('leak', { set: 'c100000000000008', 'frozen.1': POS }), matches: 3 } }],
        [{ kind: 'next' }],
      );
      expect(resultOf(leaked.events)?.result).toBe('stopped: leak');
    });

    it("gives leak input/ when the run's inspect of input/ listed any file, and not when it listed none (R14 (3))", async () => {
      const imported = [
        ...CURATED,
        ev(1, 'import-rows', 'c100000000000008', { of: 'rows' }),
        ev(1, 'review-data', 'c100000000000009', { of: 'rows' }),
      ];
      const listed = imported.map((e) =>
        e.event === 'job' && e.block === 'inspect' && e.of === 'input' ? { ...e, files: 2 } : e,
      );
      const clean = (given: Readonly<Record<string, string>>): Scripted => ({
        result: { ...common('leak', given), matches: 0 },
      });
      const withInput = await deliver(
        listed,
        [clean({ set: 'c100000000000008', 'frozen.1': POS })],
        [{ kind: 'next' }],
      );
      expect(withInput.jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
        `start leak {"set":"c100000000000008","frozen":["${POS}"],"input":"/roots/job/input"}`,
      ]);
      const without = await deliver(
        imported,
        [clean({ set: 'c100000000000008', 'frozen.1': POS })],
        [{ kind: 'next' }],
      );
      expect(without.jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
        `start leak {"set":"c100000000000008","frozen":["${POS}"]}`,
      ]);
    });

    it("asks the curator once more on another file or a count of 0, ends malformed on a second, and ignores another member's gather", async () => {
      const start = [
        ...atData(ADD),
        ev(1, 'screen', 'c100000000000006', { of: 'change' }),
        ev(1, 'export-rows', 'c100000000000007', { of: 'rows' }),
      ];
      const twice = await deliver(
        start,
        [],
        [
          { kind: 'next' },
          answer('data-reviewer', 'ACCEPT 1 REFUSE 0 /spaces/train/reviews/iteration-1-1.txt'),
          answer('data-curator', 'ROWS 40 /spaces/train/mine.jsonl'),
          answer('data-curator', 'ROWS 0 /spaces/train/rows/iteration-1-1.jsonl', 2),
        ],
      );
      const asks = twice.calls.filter((c) => c.startsWith('consult'));
      expect(asks.map((c) => c.split('\n')[1])).toEqual([tagOf(1, 'data-curator', 1), tagOf(1, 'data-curator', 2)]);
      expect(asks[1]).toContain(
        'Your last answer was refused: ROWS names /spaces/train/mine.jsonl, not /spaces/train/rows/iteration-1-1.jsonl.',
      );
      expect(resultOf(twice.events)?.result).toBe('stopped: consult data-curator (malformed)');
      const review = await deliver(
        [...start, consulted('data-curator', 1, 40, null)],
        [],
        [{ kind: 'next' }, answer('data-reviewer', 'ACCEPT 30 REFUSE 9 /spaces/train/reviews/iteration-1-1.txt')],
      );
      expect(review.calls.filter((c) => c.startsWith('consult')).at(-1)).toContain(
        "ACCEPT 30 REFUSE 9 covers 39 rows, not the curator's 40",
      );
    });
  });

  describe("the preparation's updates and written sets (unit 3, R28 (2) and (3), R31, Answered 54)", () => {
    const SPEC_JOB = 'eeeeeeeeeeeeeeee';
    const SUPPORT = 'b1b1b1b1b1b1b1b1';
    const NOW = new Date(T0 + 2 * HOUR).toISOString();
    const MIX = { call: 60, 'no-call': 20, answer: 20 };
    const SPEC_W = {
      base: BASE,
      objectives: [
        { measure: 'behaviour.pass-pct', set: 'support', compare: 'at least', value: 90 },
        { measure: 'behaviour.pass-pct', set: 'checkout', compare: 'at least', value: 95 },
      ],
      methods: ['lora-sft'],
      evals: {
        supplied: [{ id: 'support', kind: 'behaviour', folder: 'heldout/support' }],
        update: [{ set: 'support', instruction: 'evals/support-update.md', maxChangedPct: 20 }],
        write: [
          {
            id: 'checkout',
            systemPrompt: 'evals/checkout-system.md',
            toolSet: 'evals/checkout-tools.json',
            workflow: 'evals/checkout-workflow.md',
            items: 200,
            minItems: 150,
            mix: MIX,
          },
        ],
        public: false,
        maxNewSets: 0,
      },
      data: { train: 'train', licence: 'owned', publicLicences: [] },
      release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
    };
    const at0 = (block: string, job: string, extra: Partial<JobEvent> = {}): LedgerEvent => ({
      event: 'job',
      at: AT,
      iteration: 0,
      block,
      job,
      state: 'succeeded',
      ...extra,
    });
    /** A ledger whose supplied set support is frozen at version 0, the rows imported and reviewed. */
    const SUPPLIED: readonly LedgerEvent[] = [
      LAUNCH,
      at0('inspect', SPEC_JOB, { of: 'spec' }),
      at0('inspect', 'c000000000000002', { of: 'rows' }),
      at0('inspect', 'c000000000000003', { of: 'support' }),
      at0('inspect', 'c000000000000004', { of: 'input', files: 0 }),
      at0('import-rows', SET_JOB, { of: 'rows' }),
      at0('review-data', 'c000000000000006', { of: 'rows' }),
      at0('validate-evals', SUPPORT, { of: 'support.0' }),
      { ...frozenAt('support', 0, 'behaviour', sha('b'), SUPPORT), items: 100 },
    ];
    const consulted = (member: string, of: string, round: number, items: number, refused: number | null) => ({
      event: 'consulted' as const,
      at: NOW,
      iteration: 0,
      member,
      of,
      round,
      items,
      refused,
    });
    const answer = (member: string, text: string, attempt: 1 | 2 = 1): TurnInput => ({
      kind: 'gather',
      tag: tagOf(0, member, attempt),
      tried: { kind: 'answer', text },
    });
    const validated = (
      id: string,
      version: number,
      items: number,
      given: Readonly<Record<string, string>> = { 'frozen.1': SUPPORT, 'frozen.2': 'c000000000000012', train: SET_JOB },
    ): Scripted => ({
      result: {
        ...common('validate-evals', given),
        set: { id, version, kind: 'behaviour', items },
        dropped: {},
        assertions: {},
      },
      outputs: [{ path: 'set.jsonl', size: 100, sha256: sha('f') }],
    });

    async function deliver(
      ledger: readonly LedgerEvent[],
      script: readonly Scripted[],
      inputs: readonly TurnInput[],
      consult?: (member: string) => { ok: true } | { ok: false; reason: string },
    ) {
      const jobs = new ScriptedJobs(script, KNOWN);
      const held = portsOf(jobs, ledger, consult, SPEC_W);
      const turns = new Turns(held.ports, FACTS);
      for (const input of inputs) await turns.turn(input);
      return { ...held, jobs };
    }

    it('updates a supplied set: its working copy exported, the writer and the reviewer twice, frozen as version 1 revising version 0', async () => {
      const { jobs, calls, events } = await deliver(
        SUPPLIED,
        [
          { result: { ...common('export-evals', {}), items: 100 } },
          validated('support', 1, 98, { revises: SUPPORT, train: SET_JOB }),
        ],
        [
          { kind: 'next' },
          { kind: 'next' },
          answer('eval-writer', 'Drafted.\nITEMS 104 /spaces/eval/drafts/support.1-1.jsonl'),
          { kind: 'next' },
          answer('eval-reviewer', 'ACCEPT 100 REFUSE 4 /spaces/eval/reviews/support.1-1.txt'),
          { kind: 'next' },
          answer('eval-writer', 'ITEMS 104 /spaces/eval/drafts/support.1-2.jsonl'),
          { kind: 'next' },
          answer('eval-reviewer', 'ACCEPT 103 REFUSE 1 /spaces/eval/reviews/support.1-2.txt'),
          { kind: 'next' },
        ],
      );
      const exported = 'c000000000000001';
      expect(jobs.calls.filter((c) => c.startsWith('start ') || c.startsWith('collect '))).toEqual([
        'start export_evals {"supplied":"/roots/job/heldout/support","out":"space:eval/updates/support/working"}',
        `collect ${exported}`,
        `start validate_evals {"spec":"${SPEC_TARGET}","set":"support","version":1,"draft":"space:eval/drafts/support.1-2.jsonl","refusals":"space:eval/reviews/support.1-2.txt","revises":"${SUPPORT}","train":"${SET_JOB}","base":"${BASE}","dropped":"space:eval/dropped/support.1","measure":"space:measure/support.1"}`,
        `collect c000000000000002`,
      ]);
      const instruction = `writeSpace eval updates/support/instruction.md the text of evals/support-update.md`;
      expect(
        calls.filter((c) => c.startsWith('consult') || c.startsWith('writeSpace') || c.startsWith('spec')),
      ).toEqual([
        `specFile ${SPEC_JOB} evals/support-update.md`,
        instruction,
        [
          'consult eval-writer',
          tagOf(0, 'eval-writer', 1),
          'Update the set support (behaviour) as support.1, from its working copy /spaces/eval/updates/support/working/set.jsonl by the instruction, changing, adding and removing at most 20% of its items.',
          'instruction /spaces/eval/updates/support/instruction.md',
          'Write the items to /spaces/eval/drafts/support.1-1.jsonl and answer ITEMS <n> /spaces/eval/drafts/support.1-1.jsonl.',
        ].join('\n'),
        `specFile ${SPEC_JOB} evals/support-update.md`,
        instruction,
        [
          'consult eval-reviewer',
          tagOf(0, 'eval-reviewer', 1),
          'Review the draft /spaces/eval/drafts/support.1-1.jsonl of the set support.1, 104 items.',
          'instruction /spaces/eval/updates/support/instruction.md',
          'Write one line for each item you refuse, its id and one reason of wrong-expectation, ambiguous, not-the-workflow, duplicate or unanswerable, to /spaces/eval/reviews/support.1-1.txt, and answer ACCEPT <n> REFUSE <m> /spaces/eval/reviews/support.1-1.txt.',
        ].join('\n'),
        `specFile ${SPEC_JOB} evals/support-update.md`,
        instruction,
        [
          'consult eval-writer',
          tagOf(0, 'eval-writer', 1),
          'Update the set support (behaviour) as support.1, from its working copy /spaces/eval/updates/support/working/set.jsonl by the instruction, changing, adding and removing at most 20% of its items.',
          'instruction /spaces/eval/updates/support/instruction.md',
          'Rewrite the items the reviewer refused, each listed with its reason in /spaces/eval/reviews/support.1-1.txt, in the draft /spaces/eval/drafts/support.1-1.jsonl, and write the whole draft again.',
          'Write the items to /spaces/eval/drafts/support.1-2.jsonl and answer ITEMS <n> /spaces/eval/drafts/support.1-2.jsonl.',
        ].join('\n'),
        `specFile ${SPEC_JOB} evals/support-update.md`,
        instruction,
        expect.stringContaining(
          'Review the draft /spaces/eval/drafts/support.1-2.jsonl of the set support.1, 104 items.',
        ),
      ]);
      expect(calls).toContain('size {"evalset":2}');
      expect(kept(events).slice(SUPPLIED.length)).toEqual([
        {
          event: 'job',
          at: NOW,
          iteration: 0,
          block: 'export-evals',
          job: exported,
          state: 'succeeded',
          of: 'support.1',
        },
        consulted('eval-writer', 'support.1', 1, 104, null),
        consulted('eval-reviewer', 'support.1', 1, 100, 4),
        consulted('eval-writer', 'support.1', 2, 104, null),
        consulted('eval-reviewer', 'support.1', 2, 103, 1),
        {
          event: 'job',
          at: NOW,
          iteration: 0,
          block: 'validate-evals',
          job: 'c000000000000002',
          state: 'succeeded',
          of: 'support.1',
        },
        {
          event: 'frozen',
          at: NOW,
          set: 'support',
          version: 1,
          kind: 'behaviour',
          items: 98,
          sha256: sha('f'),
          job: 'c000000000000002',
          written: true,
        },
      ]);
      // Every event the turns append reads back by its form.
      expect(parseLedger(events.map((e) => JSON.stringify(e)).join('\n'))).toEqual(events);
    });

    const UPDATED: readonly LedgerEvent[] = [
      ...SUPPLIED,
      at0('export-evals', 'c000000000000011', { of: 'support.1' }),
      consulted('eval-writer', 'support.1', 1, 100, null),
      consulted('eval-reviewer', 'support.1', 1, 100, 0),
      at0('validate-evals', 'c000000000000012', { of: 'support.1' }),
      { ...frozenAt('support', 1, 'behaviour', sha('c'), 'c000000000000012'), items: 100 },
    ];

    it('writes a set for its target from its three texts, one round when the reviewer refuses nothing, frozen against every set', async () => {
      const { jobs, calls, events } = await deliver(
        UPDATED,
        [validated('checkout', 1, 196)],
        [
          { kind: 'next' },
          answer('eval-writer', 'ITEMS 200 /spaces/eval/drafts/checkout.1-1.jsonl'),
          { kind: 'next' },
          answer('eval-reviewer', 'ACCEPT 200 REFUSE 0 /spaces/eval/reviews/checkout.1-1.txt'),
          { kind: 'next' },
          { kind: 'next' },
        ],
      );
      expect(calls.filter((c) => c.startsWith('writeSpace')).slice(0, 3)).toEqual([
        'writeSpace eval targets/checkout/system-prompt.md the text of evals/checkout-system.md',
        'writeSpace eval targets/checkout/tool-set.json the text of evals/checkout-tools.json',
        'writeSpace eval targets/checkout/workflow.md the text of evals/checkout-workflow.md',
      ]);
      expect(calls.find((c) => c.startsWith('consult eval-writer'))).toBe(
        [
          'consult eval-writer',
          tagOf(0, 'eval-writer', 1),
          'Write the set checkout.1: 200 behaviour items, at least 150, the mix call 60, no-call 20, answer 20.',
          'system prompt /spaces/eval/targets/checkout/system-prompt.md',
          'tool set /spaces/eval/targets/checkout/tool-set.json',
          'workflow /spaces/eval/targets/checkout/workflow.md',
          'Write the items to /spaces/eval/drafts/checkout.1-1.jsonl and answer ITEMS <n> /spaces/eval/drafts/checkout.1-1.jsonl.',
        ].join('\n'),
      );
      expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
        `start validate_evals {"spec":"${SPEC_TARGET}","set":"checkout","version":1,"draft":"space:eval/drafts/checkout.1-1.jsonl","refusals":"space:eval/reviews/checkout.1-1.txt","frozen":["${SUPPORT}","c000000000000012"],"train":"${SET_JOB}","base":"${BASE}","dropped":"space:eval/dropped/checkout.1","measure":"space:measure/checkout.1"}`,
      ]);
      expect(events.filter((e) => e.event === 'frozen').at(-1)).toMatchObject({
        set: 'checkout',
        version: 1,
        items: 196,
        written: true,
      });
      // The preparation then ends: every set frozen.
      expect(events.at(-1)).toEqual({
        event: 'prepared',
        at: NOW,
        sets: ['support.0', 'support.1', 'checkout.1'],
        datasets: [],
        leftOut: [],
      });
    });

    const DRAFTED: readonly LedgerEvent[] = [
      ...UPDATED,
      consulted('eval-writer', 'checkout.1', 1, 200, null),
      consulted('eval-reviewer', 'checkout.1', 1, 149, 51),
      consulted('eval-writer', 'checkout.1', 2, 200, null),
      consulted('eval-reviewer', 'checkout.1', 2, 149, 51),
    ];

    it('ends stopped: preparation (checkout has 149 items of the 150 it needs) for a written set short of its minItems after two rounds (A24 result line)', async () => {
      const { events, calls } = await deliver(DRAFTED, [validated('checkout', 1, 149)], [{ kind: 'next' }]);
      expect(resultOf(events)?.result).toBe('stopped: preparation (checkout has 149 items of the 150 it needs)');
      expect(calls.slice(-2)).toEqual(ENDED('stopped: preparation (checkout has 149 items of the 150 it needs)'));
      expect(events.filter((e) => e.event === 'frozen')).toHaveLength(2);
      const full = await deliver(DRAFTED, [validated('checkout', 1, 150)], [{ kind: 'next' }]);
      expect(full.events.at(-1)).toMatchObject({ event: 'frozen', set: 'checkout', items: 150 });
    });

    it('ends a validation that fails stopped: preparation (<key>: <its failure>), and one refused for memory stopped: insufficient resources', async () => {
      const failed = await deliver(
        [
          ...SUPPLIED,
          at0('export-evals', 'c000000000000011', { of: 'support.1' }),
          consulted('eval-writer', 'support.1', 1, 100, null),
          consulted('eval-reviewer', 'support.1', 1, 100, 0),
        ],
        [{ state: 'failed', reason: 'changes 25 of 100 items, over its 20%' }],
        [{ kind: 'next' }],
      );
      expect(resultOf(failed.events)?.result).toBe(
        'stopped: preparation (support.1: changes 25 of 100 items, over its 20%)',
      );
      const held = portsOf(
        new (class extends ScriptedJobs {
          override start(): Promise<StartAnswer> {
            return Promise.resolve({ ok: false, reason: 'insufficient_resources', detail: 'needs 4 GiB' });
          }
        })([], KNOWN),
        DRAFTED,
        undefined,
        SPEC_W,
      );
      await new Turns(held.ports, FACTS).turn({ kind: 'next' });
      expect(resultOf(held.events)?.result).toBe('stopped: insufficient resources');
    });

    it("asks once more for an answer out of its forms — another file, a count of 0, a review that covers another count — then ends malformed, and ignores another member's gather", async () => {
      const start = [...UPDATED];
      const wrongFile = await deliver(
        start,
        [],
        [{ kind: 'next' }, answer('eval-writer', 'ITEMS 200 /spaces/eval/drafts/mine.jsonl')],
      );
      expect(wrongFile.calls.filter((c) => c.startsWith('consult')).at(-1)).toContain(
        'Your last answer was refused: ITEMS names /spaces/eval/drafts/mine.jsonl, not the draft /spaces/eval/drafts/checkout.1-1.jsonl. Answer again in your forms.',
      );
      expect(wrongFile.calls.filter((c) => c.startsWith('consult')).at(-1)).toContain(tagOf(0, 'eval-writer', 2));
      const twice = await deliver(
        start,
        [],
        [
          { kind: 'next' },
          answer('eval-writer', 'ITEMS 0 /spaces/eval/drafts/checkout.1-1.jsonl'),
          answer('eval-writer', 'I wrote them.', 2),
        ],
      );
      expect(twice.calls.filter((c) => c.startsWith('consult')).at(-1)).toContain(
        'ITEMS 0 is not a whole number of items from 1',
      );
      expect(resultOf(twice.events)?.result).toBe('stopped: consult eval-writer (malformed)');
      const review = await deliver(
        [...start, consulted('eval-writer', 'checkout.1', 1, 200, null)],
        [],
        [
          { kind: 'next' },
          answer('eval-writer', 'ITEMS 200 /spaces/eval/drafts/checkout.1-1.jsonl'),
          answer('eval-reviewer', 'ACCEPT 150 REFUSE 49 /spaces/eval/reviews/checkout.1-1.txt'),
        ],
      );
      // The writer's gather answers nothing the ledger waits for; the reviewer's covers 199 of 200.
      expect(review.events.filter((e) => e.event === 'consulted')).toHaveLength(3);
      expect(
        review.calls.filter((c) => c.startsWith('consult')).map((c) => c.split('\n').slice(0, 2).join(' ')),
      ).toEqual([
        `consult eval-reviewer ${tagOf(0, 'eval-reviewer', 1)}`,
        `consult eval-reviewer ${tagOf(0, 'eval-reviewer', 2)}`,
      ]);
      expect(review.calls.filter((c) => c.startsWith('consult')).at(-1)).toContain(
        "ACCEPT 150 REFUSE 49 covers 199 items, not the draft's 200",
      );
      const elsewhere = await deliver(
        [...start, consulted('eval-writer', 'checkout.1', 1, 200, null)],
        [],
        [{ kind: 'next' }, answer('eval-reviewer', 'ACCEPT 200 REFUSE 0 /spaces/eval/reviews/x.txt')],
      );
      expect(elsewhere.calls.filter((c) => c.startsWith('consult')).at(-1)).toContain(
        'ACCEPT names /spaces/eval/reviews/x.txt, not the refusals file /spaces/eval/reviews/checkout.1-1.txt',
      );
      const memory = await deliver(start, [], [{ kind: 'next' }], () => ({
        ok: false,
        reason: 'insufficient_resources',
      }));
      expect(resultOf(memory.events)?.result).toBe('stopped: insufficient resources');
      const timeout = await deliver(
        start,
        [],
        [
          { kind: 'next' },
          { kind: 'gather', tag: tagOf(0, 'eval-writer', 1), tried: { kind: 'timeout' } },
          { kind: 'gather', tag: tagOf(0, 'eval-writer', 2), tried: { kind: 'timeout' } },
        ],
      );
      expect(resultOf(timeout.events)?.result).toBe('stopped: consult eval-writer (timeout)');
    });

    it('throws on a refused collect of the working copy, a harness defect', async () => {
      const jobs = new ScriptedJobs([{ result: { ...common('export-evals', {}), items: 100 } }], KNOWN);
      jobs.refuseCollect = 'c000000000000001';
      const held = portsOf(jobs, SUPPLIED, undefined, SPEC_W);
      await expect(new Turns(held.ports, FACTS).turn({ kind: 'next' })).rejects.toThrow(
        'the collect of job c000000000000001 was refused invalid_arguments: space eval',
      );
    });
  });
});
