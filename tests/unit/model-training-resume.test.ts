// Resuming an interrupted job after a daemon's stop (docs/plans/archive/model-training-team.md R4; Answered 55): a job's start
// is a `started` line of the ledger, and a step re-entered after a stop waits on the job its last started line names
// instead of starting another — a succeeded one taken as it is, an interrupted one started again with `resume` when
// its command is resumable and afresh otherwise, a refused resume ending the run `stopped: block <name> failed (not
// resumable)`. Over the scripted scheduler of tests/helpers/model-training-turns.ts. No container, no daemon.

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { runBlock, type BlockRun } from '../../images/model-training-director/src/director.js';
import { parseLedger, type LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import { argumentsDigest, openStart, recording } from '../../images/model-training-director/src/resume.js';
import { NEXT, Turns } from '../../images/model-training-director/src/turns.js';
import {
  AT,
  BASE,
  common,
  FACTS,
  HOUR,
  id,
  NOW,
  portsOf,
  ScriptedJobs,
  sha,
  succeeded,
  T0,
  view,
} from '../helpers/model-training-turns.js';

const ADOPTED = id(0x77);
const TRAIN_RUN: BlockRun = {
  block: 'train',
  module: 'model_training',
  arguments: { base: BASE, set: id(0xa6), recipe: '/channel/recipes/iteration-1.json' },
  profiles: [BASE],
  resumable: true,
  boundMs: null,
};
const TRAINED = { ...common('train', { set: id(0xa6) }), tokens: 880_000, checkpoints: 3 };
const interrupted = view(ADOPTED, 'train', 'interrupted', T0);
const started = (block: string, job: string, digest: string): LedgerEvent => ({
  event: 'started',
  at: AT,
  block,
  job,
  arguments: digest,
});

describe('model training director: an interrupted job resumed after a daemon stop (R4)', () => {
  it('waits on an adopted job before starting any, taking a succeeded one as it is', async () => {
    const jobs = new ScriptedJobs([], [succeeded(ADOPTED, 'train', { result: TRAINED })]);
    const outcome = await runBlock(jobs, () => T0, { ...TRAIN_RUN, adopt: ADOPTED });
    expect(outcome).toMatchObject({ ok: true, job: { id: ADOPTED }, started: [ADOPTED] });
    expect(jobs.calls).toEqual([`wait ${ADOPTED}`]);
  });

  it('starts an adopted interrupted job again with resume when resumable, and afresh when not', async () => {
    const resumable = new ScriptedJobs([{ result: TRAINED }], [interrupted]);
    expect(await runBlock(resumable, () => T0, { ...TRAIN_RUN, adopt: ADOPTED })).toMatchObject({
      ok: true,
      started: [ADOPTED, 'c000000000000001'],
    });
    expect(resumable.calls.filter((c) => c.startsWith('start '))).toEqual([
      `start train {"base":"${BASE}","set":"${id(0xa6)}","recipe":"/channel/recipes/iteration-1.json"} resume ${ADOPTED}`,
    ]);
    const fresh = new ScriptedJobs([{ result: TRAINED }], [interrupted]);
    await runBlock(fresh, () => T0, { ...TRAIN_RUN, resumable: false, adopt: ADOPTED });
    expect(fresh.calls.filter((c) => c.startsWith('start ')).map((c) => c.endsWith(`resume ${ADOPTED}`))).toEqual([
      false,
    ]);
  });

  it('ends the run stopped: block train failed (not resumable) when the resume is refused, as an eighth attempt is', async () => {
    const jobs = new ScriptedJobs(
      [{ ok: false, reason: 'not_resumable', detail: 'attempt 8 is the last' }],
      [interrupted],
    );
    expect(await runBlock(jobs, () => T0, { ...TRAIN_RUN, adopt: ADOPTED })).toEqual({
      ok: false,
      result: 'stopped: block train failed (not resumable)',
      detail: 'attempt 8 is the last',
      started: [ADOPTED],
    });
  });

  it("finds the step's started job as the last started line ending the ledger, of its block and arguments", () => {
    const digest = argumentsDigest(TRAIN_RUN.arguments);
    expect(digest).toBe(createHash('sha256').update(JSON.stringify(TRAIN_RUN.arguments)).digest('hex'));
    expect(argumentsDigest({ ...TRAIN_RUN.arguments, recipe: '/channel/recipes/iteration-2.json' })).not.toBe(digest);
    const done: LedgerEvent = { event: 'job', at: AT, iteration: 1, block: 'train', job: id(1), state: 'succeeded' };
    expect(openStart([started('train', id(1), digest), started('train', ADOPTED, digest)], 'train', digest)).toBe(
      ADOPTED,
    );
    expect(openStart([started('train', id(1), digest), done], 'train', digest)).toBeNull();
    expect(openStart([started('fuse', ADOPTED, digest)], 'train', digest)).toBeNull();
    expect(openStart([started('train', ADOPTED, sha('0'))], 'train', digest)).toBeNull();
    expect(openStart([], 'train', digest)).toBeNull();
  });

  it('records each start the scheduler answers, and none it refuses', async () => {
    const recorded: string[] = [];
    const jobs = recording(
      new ScriptedJobs([{ result: TRAINED }, { ok: false, reason: 'insufficient_resources', detail: 'no memory' }]),
      (job) => {
        recorded.push(job);
        return Promise.resolve();
      },
    );
    const body = { module: 'model_training', command: 'train', arguments: {} };
    expect(await jobs.start(body)).toEqual({ ok: true, job: 'c000000000000001', state: 'starting' });
    expect(await jobs.start(body)).toEqual({ ok: false, reason: 'insufficient_resources', detail: 'no memory' });
    expect(recorded).toEqual(['c000000000000001']);
  });

  it('reads a started line, and refuses one with no job', () => {
    const line = started('train', ADOPTED, sha('d'));
    expect(parseLedger(`${JSON.stringify(line)}\n`)).toEqual([line]);
    expect(() => parseLedger(`{"event":"started","at":"${AT}","block":"train","arguments":"${sha('d')}"}\n`)).toThrow(
      'ledger line 1: the started event has no job',
    );
  });

  describe('through the turns', () => {
    const PREREG: LedgerEvent = {
      event: 'preregistration',
      at: AT,
      iteration: 1,
      parent: 0,
      kind: 'recipe',
      target: 'rank',
      value: 32,
      actsOn: null,
      predictions: {},
      sweep: null,
      text: 'Wider.',
      trained: { ...FACTS.defaults, recipe: { ...FACTS.defaults.recipe, rank: 32 } },
    };
    /** A ledger at iteration 1's train step. */
    const AT_TRAIN: readonly LedgerEvent[] = [
      { event: 'launch', at: AT, spec: { sha256: sha('e') }, stallIterations: 5, ceiling: null, budget: null },
      { event: 'thresholds', at: AT, values: {} },
      { event: 'job', at: AT, iteration: 0, block: 'import-rows', job: id(0xa6), state: 'succeeded' },
      PREREG,
      { event: 'job', at: AT, iteration: 1, block: 'inspect', job: id(0xb0), state: 'succeeded' },
    ];
    const ROWS = succeeded(id(0xa6), 'import_rows', { result: { tokens: 880_000 } });
    const DIGEST = argumentsDigest(TRAIN_RUN.arguments);

    async function train(ledger: readonly LedgerEvent[], jobs: ScriptedJobs) {
      const held = portsOf({ jobs, ledger, spec: null });
      await new Turns(held.ports, FACTS).turn({ kind: 'next' });
      return held;
    }

    it('records a started line for each job it starts, before its event', async () => {
      const jobs = new ScriptedJobs([{ result: TRAINED }], [ROWS]);
      const { events, calls } = await train(AT_TRAIN, jobs);
      expect(events.slice(AT_TRAIN.length)).toEqual([
        { event: 'started', at: NOW, block: 'train', job: 'c000000000000001', arguments: DIGEST },
        {
          event: 'job',
          at: NOW,
          iteration: 1,
          block: 'train',
          job: 'c000000000000001',
          state: 'succeeded',
          hours: 1,
        },
      ]);
      expect(calls.at(-1)).toBe(`continueWith ${NEXT}`);
    });

    it('takes a job that succeeded while the daemon stopped as it is, starting no train job', async () => {
      const jobs = new ScriptedJobs([], [ROWS, succeeded(ADOPTED, 'train', { result: TRAINED })]);
      const { events } = await train([...AT_TRAIN, started('train', ADOPTED, DIGEST)], jobs);
      expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([]);
      expect(events.at(-1)).toMatchObject({ event: 'job', iteration: 1, block: 'train', job: ADOPTED });
    });

    it('starts the interrupted train job again with resume, and a started line of other arguments afresh', async () => {
      const resumed = new ScriptedJobs([{ result: TRAINED }], [ROWS, interrupted]);
      const { events } = await train([...AT_TRAIN, started('train', ADOPTED, DIGEST)], resumed);
      expect(resumed.calls.filter((c) => c.startsWith('start ')).map((c) => c.split(' ').slice(-2).join(' '))).toEqual([
        `resume ${ADOPTED}`,
      ]);
      expect(events.at(-1)).toMatchObject({ event: 'job', block: 'train', job: 'c000000000000001' });
      const other = new ScriptedJobs([{ result: TRAINED }], [ROWS, interrupted]);
      await train([...AT_TRAIN, started('train', ADOPTED, sha('0'))], other);
      expect(other.calls.filter((c) => c.includes('resume'))).toEqual([]);
      expect(other.calls).not.toContain(`wait ${ADOPTED}`);
    });

    it('ends the run stopped: block train failed (not resumable) on a refused resume', async () => {
      const jobs = new ScriptedJobs(
        [{ ok: false, reason: 'not_resumable', detail: 'attempt 8 is the last' }],
        [ROWS, interrupted],
      );
      const { events } = await train([...AT_TRAIN, started('train', ADOPTED, DIGEST)], jobs);
      expect(events.at(-1)).toEqual({
        event: 'result',
        at: NOW,
        result: 'stopped: block train failed (not resumable)',
        best: 0,
        detail: 'attempt 8 is the last',
      });
      expect(T0 + 2 * HOUR).toBe(Date.parse(NOW));
    });
  });
});
