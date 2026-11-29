// The model training twin's cases run in one process (docs/plans/model-training-team.md, its build notes "Tests and the
// twin"; Answered 83): the director's real turns and ports, the twin's real blocks and the members' real answers
// table, so each case's rows (python/twin/blocks.json) and answers (answers.md) are seen to drive the run to its
// criterion's result before the agent suite, tests/agents/model-training-twin.test.ts, runs them through ./asha on the
// studio. The trace compared whole.

import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { JobEvent } from '../../images/model-training-director/src/ledger.js';
import { channelLeaks, runTwinCase, twinJobFolder, type TwinRun } from '../helpers/model-training-twin-run.js';

/**
 * A case's bound: about 40 twin jobs, each a Python process, in about 2,000 ms on an idle dev Mac and past 5,000 ms
 * there beside other suites (seen 2026-11-28, which timed out at vitest's default); `resume`'s stopped job adds 2,000 ms.
 */
const CASE_MS = 60_000;

const runs: TwinRun[] = [];
afterEach(async () => {
  // A23 (R27): at the end of every case the channel's shared space holds no copy of a row, item or transcript file of a
  // space, and no file over 268,435,456 bytes.
  for (const run of runs) expect(await channelLeaks(run.root)).toEqual([]);
  for (const run of runs.splice(0)) await rm(run.root, { recursive: true, force: true });
});

async function run(caseId: string): Promise<TwinRun> {
  const done = await runTwinCase(caseId, await twinJobFolder(caseId));
  runs.push(done);
  return done;
}

/** The jobs and consults of iteration `n`: the specification again, the pre-registration, the training, the reading and the cause. */
const iterationTrace = (n: number): string[] => [
  'start inspect',
  `consult strategist training iteration ${String(n)} strategist try 1`,
  ...(n === 1 ? [] : [`discard fuse ${n === 2 ? '0000000000000010' : '0000000000000016'}`]),
  ...(n === 1 ? [] : [`discard quantise ${n === 2 ? '0000000000000011' : '0000000000000017'}`]),
  'start train',
  'start fuse',
  'start quantise',
  'start measure',
  `consult analyst training iteration ${String(n)} analyst try 1`,
  'start screen',
];

describe('the twin case three-iterations (A3)', () => {
  it(
    'ends release candidate: two iterations that miss, one that meets every objective, the release check and card',
    async () => {
      const done = await run('three-iterations');
      expect(done.result).toBe('release candidate');
      expect(done.trace).toEqual([
        'start inspect',
        'say no ceiling: this run ends only by its objectives, by stalling, or by you\nlaunched: twin-base, 1 objectives; at most 52 keys an iteration can teach',
        ...['inspect', 'inspect', 'inspect', 'import_rows', 'review_data', 'validate_evals', 'leak', 'parity'].map(
          (c) => `start ${c}`,
        ),
        ...['quantise', 'measure', 'measure', 'measure'].map((c) => `start ${c}`),
        ...iterationTrace(1),
        'consult defect-hunter training iteration 1 defect-hunter try 1',
        ...iterationTrace(2),
        'consult defect-hunter training iteration 2 defect-hunter try 1',
        ...iterationTrace(3),
        'start inspect',
        'start measure',
        'consult release-engineer training iteration 3 release-engineer try 1',
        'start card',
        'post the release folder is the output of card job 0000000000000022 []',
        'say release candidate',
      ]);
      // Each iteration's pre-registration is recorded before its train job (R13).
      const at = (event: string, n: number, block?: string): number =>
        done.events.findIndex(
          (e) =>
            e.event === event &&
            'iteration' in e &&
            e.iteration === n &&
            (block === undefined || ('block' in e && e.block === block)),
        );
      for (const n of [1, 2, 3]) {
        expect(at('preregistration', n)).toBeGreaterThan(-1);
        expect(at('preregistration', n)).toBeLessThan(at('job', n, 'train'));
      }
      // After the third, the mlx measure's second pass on the fused file, recorded, then the card job (R16, R18).
      const release = done.events
        .filter((e): e is JobEvent => e.event === 'job' && e.iteration === 3)
        .map((e) => [e.block, e.of ?? null]);
      expect(release).toEqual([
        ['inspect', null],
        ['train', null],
        ['fuse', null],
        ['quantise', null],
        ['measure', 'positions.0'],
        ['screen', 'cause'],
        ['inspect', 'release'],
        ['measure', 'positions.0'],
        ['card', null],
      ]);
      expect(done.events.at(-1)).toEqual({
        event: 'result',
        at: '2026-11-28T12:34:00.000Z',
        result: 'release candidate',
        best: 3,
      });
    },
    CASE_MS,
  );
});

// Each case is three-iterations with one row put first, so the run stops where that row says (the plan's notes).
describe('the twin cases that stop', () => {
  it.each([
    ['parity', 'stopped: parity (398 tensors against 399)'],
    ['leak', 'stopped: leak'],
    ['leak-paraphrase', 'stopped: leak'],
    [
      'fuse-identity',
      "stopped: block fuse failed (identity: 1 tensor outside the adapter's changed (model.norm.weight))",
    ],
    ['release-check', 'stopped: release check (loop-gate.stop.share)'],
  ])(
    '%s ends with the result line %s',
    async (caseId, line) => {
      const done = await run(caseId);
      expect(done.result).toBe(line);
      expect(done.trace.at(-1)).toBe(`say ${line}`);
    },
    CASE_MS,
  );

  // A4, A13: a leak or a parity failure stops the run before any training; the leak job's failure names the row.
  it.each([
    ['parity', null],
    ['leak', 'leak: row 17 matches item 4 of positions.0 (12 equal characters)'],
    ['leak-paraphrase', 'leak: row 3 holds 9 of the 10 tokens of item 2 of positions.0 (Jaccard 0.90)'],
  ])(
    '%s starts no train job, and its leak job fails naming the row',
    async (caseId, failure) => {
      const done = await run(caseId);
      expect(done.trace.filter((t) => t === 'start train')).toEqual([]);
      // The leak job's failure, which names the row by its position (R14), is the result's detail.
      if (failure !== null) expect(done.events.at(-1)).toMatchObject({ result: 'stopped: leak', detail: failure });
    },
    CASE_MS,
  );
});

// A8 (R4): three-iterations with one row put first, the second train job held; the daemon's stop is the runner's,
// which kills that job mid-hold, marks it interrupted and delivers the team's resume text, `continue`, to a new
// director over the same channel, as the relaunch does.
describe('the twin case resume (A8)', () => {
  it(
    "a stop during the second iteration's train job: with no user message the run ends release candidate",
    async () => {
      const done = await runTwinCase('resume', await twinJobFolder('resume'), { stopAt: { command: 'train', nth: 2 } });
      runs.push(done);
      expect(done.result).toBe('release candidate');
      const atStop = done.atStop ?? [];
      // The stop came after the second train job's start was recorded, and the ledger kept everything before it.
      expect(atStop.at(-1)).toMatchObject({ event: 'started', block: 'train' });
      expect(done.events.slice(0, atStop.length)).toEqual(atStop);
      // The first iteration's events are the ledger's before the stop, so unchanged; exactly one train event for the second.
      const trains = done.events.filter((e): e is JobEvent => e.event === 'job' && e.block === 'train');
      // The relaunch delivers the team's resume text; the director waits on the job it had started, finds it interrupted
      // and resumes it (train is resumable), so the second iteration has one train job, attempted twice.
      expect(done.trace.filter((t) => /^(stop|relaunch|resume) /.test(t))).toEqual([
        'stop train 0000000000000015',
        'relaunch continue',
        'resume train 0000000000000015',
      ]);
      expect(trains.map((e) => [e.iteration, e.job, e.state])).toEqual([
        [1, '000000000000000f', 'succeeded'],
        [2, '0000000000000015', 'succeeded'],
        [3, '000000000000001b', 'succeeded'],
      ]);
      expect(done.events.at(-1)).toMatchObject({ event: 'result', result: 'release candidate', best: 3 });
    },
    CASE_MS,
  );
});

// A23 (R2, R27): three-iterations whose first iteration is a data change, so the curator is consulted; its entry probes
// the specification, the supplied set's file, the frozen set's copy and the space eval, none of which its container
// mounts (the suite reads each failure in its log; here the runner traces each probe and runs none).
describe('the twin case members-cannot-write (A23)', () => {
  it(
    "ends release candidate through the first iteration's data steps, the curator probing before it answers",
    async () => {
      const done = await run('members-cannot-write');
      expect(done.result).toBe('release candidate');
      const from = done.trace.indexOf('consult strategist training iteration 1 strategist try 1');
      expect(done.trace.slice(from + 1, done.trace.indexOf('start train'))).toEqual([
        'start screen',
        'start export_rows',
        'consult data-curator training iteration 1 data-curator try 1',
        'probe data-curator /roots/job/spec.json',
        'probe data-curator /roots/job/heldout/positions/set.jsonl',
        'probe data-curator /spaces/measure/positions.0.jsonl',
        'probe data-curator /spaces/eval',
        'consult data-reviewer training iteration 1 data-reviewer try 1',
        'start import_rows',
        'start review_data',
        'start leak',
      ]);
      // The curator's two rows reached the space train, where the director names them, and not the channel's space.
      expect(await readFile(join(done.root, 'spaces', 'train', 'rows', 'iteration-1-1.jsonl'), 'utf8')).toBe(
        '{"messages": [{"role": "user", "content": "a"}]}\n{"messages": [{"role": "user", "content": "b"}]}\n',
      );
    },
    CASE_MS,
  );
});

describe('channelLeaks (A23)', () => {
  it("names a channel file that copies a space's file, and one over 268,435,456 bytes; an empty file is no copy", async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-twin-leaks-'));
    try {
      await mkdir(join(root, 'channel', 'card'), { recursive: true });
      await mkdir(join(root, 'spaces', 'train', 'rows'), { recursive: true });
      await writeFile(join(root, 'spaces', 'train', 'rows', 'r.jsonl'), 'row\n');
      await writeFile(join(root, 'spaces', 'train', 'empty.txt'), '');
      await writeFile(join(root, 'channel', 'card', 'copy.jsonl'), 'row\n');
      await writeFile(join(root, 'channel', 'empty.txt'), '');
      await writeFile(join(root, 'channel', 'ledger.jsonl'), 'other\n');
      // A sparse file: its size alone is read, so it takes no disk and no time.
      await writeFile(join(root, 'channel', 'big.bin'), '');
      await truncate(join(root, 'channel', 'big.bin'), 268_435_457);
      expect(await channelLeaks(root)).toEqual([
        'big.bin: 268435457 bytes, over 268435456',
        'card/copy.jsonl: a copy of spaces/train/rows/r.jsonl',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
