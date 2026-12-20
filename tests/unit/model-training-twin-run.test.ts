// The model training twin's cases run in one process (docs/plans/archive/model-training-team.md, its build notes "Tests and the
// twin"; Answered 83): the director's real turns and ports, the twin's real blocks and the members' real answers
// table, so each case's rows (python/twin/blocks.json) and answers (answers.md) are seen to drive the run to its
// criterion's result before the agent suite, tests/agents/model-training-twin.test.ts, runs them through ./asha on the
// studio. The trace compared whole.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { parseRunFacts } from '../../images/model-training-director/src/facts.js';
import type { JobEvent } from '../../images/model-training-director/src/ledger.js';
import { standings } from '../../images/model-training-director/src/stall.js';
import { MAX_AGENT_POSTS_PER_CONVERSATION } from '../../src/daemon/compose.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  channelLeaks,
  ledgerLines,
  ledgerNotYetWritten,
  runTwinCase,
  TWIN_DATASET_BASE,
  twinJobFolder,
  twinReturnRefusal,
  writtenFolder,
  type TwinRun,
} from '../helpers/model-training-twin-run.js';
import { TWIN_ALLOWANCE, TwinAllowance } from '../helpers/model-training-twin-allowance.js';

/**
 * A case's bound: about 40 twin jobs, each a Python process, in about 2,000 ms on an idle dev Mac and past 5,000 ms
 * there beside other suites (seen 2026-11-28, which timed out at vitest's default); `resume`'s stopped job adds 2,000 ms.
 */
const CASE_MS = 60_000;
/** forty-iterations: forty iterations of seven jobs each, about 300 twin jobs, seven times the cases above. */
const FORTY = 40;
const FORTY_MS = 300_000;
const TWIN_PACK = join(import.meta.dirname, '..', '..', 'modules', 'suite_model_training');
/** The twin director's chatTimeoutMs (director.json), which parseRunFacts is given. */
const TWIN_CHAT_MS = 2_220_000;

/** The card's small files the director posts, copied to the channel's top level (agent-files R12). */
const CARD_POSTED = ['release-README.md', 'release-LICENSE', 'release-NOTICE'];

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

// A reply's files are held to the daemon's own rule (agent-files R12, `returnPathRule` of src/daemon/files), imported,
// never copied: the gate's director posted `/channel/card/release`, which the daemon refused `file_refused` while this
// runner, with no rule, passed it (2026-11-30).
describe("the twin runner's returned files (agent-files R12)", () => {
  it("refuses a path two folders deep, a folder and a missing file with the daemon's rule, and passes a file at the top", async () => {
    const root = await mkdtemp(join(tmpdir(), 'twin-return-'));
    try {
      const channel = join(root, 'channel');
      await mkdir(join(channel, 'card', 'release'), { recursive: true });
      await writeFile(join(channel, 'card', 'release', 'README.md'), '# twin\n');
      await writeFile(join(channel, 'release-README.md'), '# twin\n');
      await mkdir(join(channel, 'release'));
      expect(await twinReturnRefusal(channel, [join(channel, 'card', 'release')])).toEqual({
        file: '/channel/card/release',
        rule: "a file in a folder that is not an upload's (/channel/upload-<16 hex>/<name>)",
      });
      expect(await twinReturnRefusal(channel, [join(channel, 'card', 'release', 'README.md')])).toEqual({
        file: '/channel/card/release/README.md',
        rule: 'a path more than one folder deep',
      });
      expect(await twinReturnRefusal(channel, [join(root, 'elsewhere.md')])).toEqual({
        file: join(root, 'elsewhere.md'),
        rule: 'not a path in /channel',
      });
      expect(await twinReturnRefusal(channel, [join(channel, 'release')])).toEqual({
        file: '/channel/release',
        rule: 'release: not a regular file',
      });
      expect(await twinReturnRefusal(channel, [join(channel, 'gone.md')])).toEqual({
        file: '/channel/gone.md',
        rule: 'no such file in the space',
      });
      expect(await twinReturnRefusal(channel, [join(channel, 'release-README.md')])).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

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
        `post the release folder is the output of card job 0000000000000022 ${JSON.stringify(CARD_POSTED.map((f) => join(done.root, 'channel', f)))}`,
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
      // The card's write path, collected into the channel: its small files, as the twin's card writes them (Answered 87).
      const card = join(done.root, 'channel', 'card', 'release');
      expect(await Promise.all(['README.md', 'LICENSE', 'NOTICE'].map((f) => readFile(join(card, f), 'utf8')))).toEqual(
        ['# twin\n', '# Licences of twin\n', 'twin\n'],
      );
      // And their copies at the channel's top level, the files the director posts (agent-files R12).
      const posted = CARD_POSTED.map((f) => join(done.root, 'channel', f));
      expect(await Promise.all(posted.map((f) => readFile(f, 'utf8')))).toEqual([
        '# twin\n',
        '# Licences of twin\n',
        'twin\n',
      ]);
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

// A26: a fuse that changes an untrained tensor starts no quantise job of a trained iteration (the base's, iteration 0,
// is the preparation's); a release check that misses starts no card job.
describe('the twin cases A26 stops before a later block', () => {
  it.each([
    ['fuse-identity', 'quantise'],
    ['release-check', 'card'],
  ])(
    '%s records no %s job of a trained iteration',
    async (caseId, block) => {
      const done = await run(caseId);
      expect(done.events.filter((e) => e.event === 'job' && e.block === block && e.iteration > 0)).toEqual([]);
    },
    CASE_MS,
  );
});

// A8 (R4): three-iterations with one row put first, the second train job held; the daemon's stop is the runner's, in
// the daemon's order: it kills that job's blocks.py mid-hold, drains the director for the image's DIRECTOR_DRAIN_MS
// while the job runs, then marks the job interrupted and delivers the team's resume text, `continue`, to a new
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
      // The director's drain decided nothing: the ledger when its process ended is the ledger at the SIGTERM (R4).
      expect(done.atExit).toEqual(atStop);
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
        'probe data-curator /spaces/measure/positions.0/set.jsonl',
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

// A27's one-process half (R24): three-iterations with the scheduler refusing the second iteration's train job; the
// user's `continue` re-enters that iteration at train and the run ends release candidate; `continue` again is answered
// that the run has ended, and any other message that the run has its task.
describe('the twin case continue (A27)', () => {
  it(
    'stops for resources at the second train job, is continued there, and answers the two messages after',
    async () => {
      const done = await runTwinCase('continue', await twinJobFolder('continue'), {
        refuse: { command: 'train', nth: 2 },
        messages: ['continue', 'continue', 'how is it going?'],
      });
      runs.push(done);
      const results = done.events.flatMap((e) => (e.event === 'result' ? [e.result] : []));
      expect(results).toEqual(['stopped: insufficient resources', 'release candidate']);
      const refused = done.trace.indexOf('refuse train');
      expect(done.trace.slice(refused, refused + 4)).toEqual([
        'refuse train',
        'say stopped: insufficient resources',
        'message continue',
        'start train',
      ]);
      expect(done.events.filter((e) => e.event === 'continued')).toEqual([
        { event: 'continued', at: expect.any(String) as string, result: 'stopped: insufficient resources' },
      ]);
      // The second iteration was not planned again: one strategist consult and one train job event of it.
      expect(done.trace.filter((t) => t.startsWith('consult strategist training iteration 2'))).toHaveLength(1);
      expect(done.events.filter((e) => e.event === 'job' && e.iteration === 2 && e.block === 'train')).toHaveLength(1);
      expect(done.trace.slice(-5)).toEqual([
        'say release candidate',
        'message continue',
        'say this run ended release candidate; launch the team again',
        'message how is it going?',
        'say this run has its task',
      ]);
    },
    CASE_MS,
  );
});

// A34's suite half (R31): the specification writes the set checkout; the scripted reviewer refuses three of the
// writer's 20 items as ambiguous, the writer rewrites them once, and the second draft is accepted; the set's
// validate-evals job and its frozen event come before parity, which stops the run. The writer is given the target's
// texts, never a file of the space train or a training row.
describe('the twin case eval-writing (A34)', () => {
  it(
    'writes the set in two rounds, three items refused as ambiguous, frozen before parity',
    async () => {
      const done = await run('eval-writing');
      expect(done.result).toBe('stopped: parity (398 tensors against 399)');
      const from = done.trace.indexOf('start review_data');
      expect(done.trace.slice(from + 1)).toEqual([
        'start validate_evals',
        'consult eval-writer training iteration 0 eval-writer try 1',
        'consult eval-reviewer training iteration 0 eval-reviewer try 1',
        'consult eval-writer training iteration 0 eval-writer try 1',
        'consult eval-reviewer training iteration 0 eval-reviewer try 1',
        'start validate_evals',
        'start leak',
        'start parity',
        'say stopped: parity (398 tensors against 399)',
      ]);
      const written = done.events.flatMap((e) =>
        e.event === 'consulted' ? [[e.member, e.of, e.round, e.items, e.refused]] : [],
      );
      expect(written).toEqual([
        ['eval-writer', 'checkout.1', 1, 20, null],
        ['eval-reviewer', 'checkout.1', 1, 17, 3],
        ['eval-writer', 'checkout.1', 2, 20, null],
        ['eval-reviewer', 'checkout.1', 2, 20, 0],
      ]);
      const frozen = done.events.findIndex((e) => e.event === 'frozen' && e.set === 'checkout');
      const validated = done.events.findIndex((e) => e.event === 'job' && e.of === 'checkout.1');
      const parity = done.events.findIndex((e) => e.event === 'started' && e.block === 'parity');
      expect([validated < frozen, frozen < parity]).toEqual([true, true]);
      expect(done.events.find((e) => e.event === 'frozen' && e.set === 'checkout')).toMatchObject({
        version: 1,
        kind: 'behaviour',
        items: 20,
      });
      expect(await readFile(join(done.root, 'spaces', 'eval', 'reviews', 'checkout.1-1.txt'), 'utf8')).toBe(
        'checkout-4 ambiguous\ncheckout-9 ambiguous\ncheckout-15 ambiguous\n',
      );
      const writer = done.asked.filter(([member]) => member === 'eval-writer').map(([, text]) => text);
      expect(writer).toHaveLength(2);
      expect(writer[1]).toContain(
        'Rewrite the items the reviewer refused, each listed with its reason in /spaces/eval/reviews/checkout.1-1.txt',
      );
      expect(writer.filter((text) => text.includes('/spaces/train') || text.includes('"messages"'))).toEqual([]);
    },
    CASE_MS,
  );
});

// A32's one-process half (R14 (2), R29): eval-writing whose writer, on its first try, probes the space train its
// container does not mount (the suite reads the failure in its log; here the runner traces the probe) and leaves a file
// in the channel's shared space; the director removes that file, treats the consult as malformed and asks again, and
// the writer's second try is answered only when its ask says why (the table's `when`).
describe('the twin case spaces (A32)', () => {
  it(
    "removes the file the eval-writer left in the channel's shared space and asks it again, then writes the set as eval-writing does",
    async () => {
      const done = await run('spaces');
      expect(done.result).toBe('stopped: parity (398 tensors against 399)');
      const from = done.trace.indexOf('start review_data');
      expect(done.trace.slice(from + 1)).toEqual([
        'start validate_evals',
        'consult eval-writer training iteration 0 eval-writer try 1',
        'probe eval-writer /spaces/train',
        'consult eval-writer training iteration 0 eval-writer try 2',
        'consult eval-reviewer training iteration 0 eval-reviewer try 1',
        'consult eval-writer training iteration 0 eval-writer try 1',
        'consult eval-reviewer training iteration 0 eval-reviewer try 1',
        'start validate_evals',
        'start leak',
        'start parity',
        'say stopped: parity (398 tensors against 399)',
      ]);
      const writer = done.asked.filter(([member]) => member === 'eval-writer').map(([, text]) => text);
      expect(writer).toHaveLength(3);
      expect(writer[1]).toContain(
        "Your last answer was refused: it left notes/for-the-reviewer.txt in the channel's shared space, which the director removed. Answer again in your forms.",
      );
      expect(writer.filter((text) => text.includes('shared space'))).toHaveLength(1);
      // The file is gone: the channel's shared space holds the ledger alone.
      expect(await readdir(join(done.root, 'channel'), { recursive: true })).toEqual(['ledger.jsonl']);
      expect(
        done.events.flatMap((e) => (e.event === 'consulted' ? [[e.member, e.of, e.round, e.items, e.refused]] : [])),
      ).toEqual([
        ['eval-writer', 'checkout.1', 1, 20, null],
        ['eval-reviewer', 'checkout.1', 1, 17, 3],
        ['eval-writer', 'checkout.1', 2, 20, null],
        ['eval-reviewer', 'checkout.1', 2, 20, 0],
      ]);
    },
    CASE_MS,
  );
});

// A36's and A40's one-process half (R33, R34, R37; Answered 93): three-iterations with a supplied tool-gate set `select`
// of three items, which is `served`. The twin's quantise copies the base's GGUF it is given (`--model`); each reading of
// `select` serves that file, collects its three items through the gateway on that server, scores them, removes the run
// model and takes `defects` against the base's first score. The runner's fakes answer R33's routes and the gateway as
// the daemon does: a new server for each serve of a file no run model holds, the same one while it is held.
describe('the twin case served (A36, A40)', () => {
  it(
    'serves the quantised GGUF for each reading of the tool-gate set, a server of its own each, and ends release candidate',
    async () => {
      const done = await run('served');
      expect(done.result).toBe('release candidate');
      const served = done.events.filter((e) => e.event === 'served');
      // Each reading of select follows a served event of its own, with a server of its own (A40): the base's three at
      // parity and one for each iteration, as select is in force (its objective); the release check reads none.
      expect(served.map((e) => [e.iteration, e.set, e.reading, e.server])).toEqual([
        [0, 'select.0', 1, 1],
        [0, 'select.0', 2, 2],
        [0, 'select.0', 3, 3],
        [1, 'select.0', 1, 4],
        [2, 'select.0', 1, 5],
        [3, 'select.0', 1, 6],
      ]);
      const quantised = done.events.flatMap((e) => (e.event === 'job' && e.block === 'quantise' ? [e.job] : []));
      const model = (n: number): string => `job ${quantised[n] ?? ''}/model-q4_k_m.gguf`;
      expect(served.map((e) => e.model)).toEqual([0, 0, 0, 1, 2, 3].map(model));
      expect(new Set(served.map((e) => e.base))).toEqual(new Set(['qwen3-8b-q4_k_m']));
      // One reading in the trace: its serve, the collection's serve again on the same server and its three calls, the
      // score, the removal, then defects.
      const reading = (n: number, server: number): string[] => [
        `serve ${model(n)} ${String(server)}`,
        `serve ${model(n)} ${String(server)}`,
        ...Array.from({ length: 3 }, () => `chat ${model(n)} ${String(server)}`),
        'start score',
        `remove ${model(n)}`,
        'start defects',
      ];
      const kept = /^(serve|chat|remove) |^start (score|defects)$/;
      expect(done.trace.filter((t) => kept.test(t))).toEqual([
        ...reading(0, 1),
        ...reading(0, 2),
        ...reading(0, 3),
        ...reading(1, 4),
        ...reading(2, 5),
        ...reading(3, 6),
      ]);
      // Each quantised GGUF is the base's file the twin was given (`--model`), copied whole into its job's output, and
      // each serve names it by that file's sha256.
      const given = await readFile(join(done.root, 'models', 'qwen3-8b-q4_k_m', 'Qwen3-8B-Q4_K_M.gguf'));
      for (const job of quantised)
        expect(await readFile(join(done.root, 'sealed', job, 'model-q4_k_m.gguf'))).toEqual(given);
      expect(new Set(served.map((e) => e.sha256))).toEqual(new Set([createHash('sha256').update(given).digest('hex')]));
      // Each reading's defects job, against the base's first score (R15).
      expect(
        done.events.flatMap((e) => (e.event === 'job' && e.block === 'defects' ? [[e.iteration, e.reading]] : [])),
      ).toEqual([
        [0, 1],
        [0, 2],
        [0, 3],
        [1, 1],
        [2, 1],
        [3, 1],
      ]);
      // No run model is left held: every serve has its removal.
      expect(done.events.filter((e) => e.event === 'removed').map((e) => e.model)).toEqual(served.map((e) => e.model));
    },
    CASE_MS,
  );
});

// A35's one-process half (R32): three-iterations with the bar at 95 and a gap target of the specification's own files
// (20 items, one new set at most); its quantise copies the GGUF as served's does, since a gap set is read served. The
// scripted analyst ends iteration 1's answer `GAP refunds are not measured`; iteration 1 is better than the base and
// misses the bar, so before iteration 2 the director screens the line, has gap-1 written and reviewed, validates and
// freezes it, reads it three times with the base and once with iteration 1, the best, and joins it; iteration 2 reads it.
// A23's eval-writer half: the writer, consulted for gap-1.1, first probes the specification, the supplied set's file and
// the frozen set's copy, none of which its container mounts (the suite reads each failure in its log).
describe('the twin case new-set (A35)', () => {
  it(
    "writes, freezes and reads gap-1 for the analyst's GAP, joins it as an objective, and only then reads another adapter on it",
    async () => {
      const done = await run('new-set');
      expect(done.result).toBe('release candidate');
      const GAP = 'behaviour.pass-pct@gap-1.1';
      // The ledger from the gap's screen to iteration 2's reading of gap-1.1, each event by what it is.
      const at = done.events.findIndex((e) => e.event === 'job' && e.block === 'screen' && e.of === 'gap-1');
      const shown = ledgerLines(done.events.slice(at));
      const second = shown.indexOf('job 2 score gap-1.1 1');
      expect(shown.slice(0, second + 1)).toEqual([
        'job 1 screen gap-1',
        'consulted eval-writer gap-1.1 round 1 20',
        'consulted eval-reviewer gap-1.1 round 1 20',
        'job 1 validate-evals gap-1.1',
        'frozen gap-1.1 behaviour 20',
        'job 0 score gap-1.1 1',
        'job 0 score gap-1.1 2',
        'job 0 score gap-1.1 3',
        'job 1 score gap-1.1 1',
        `reading 0 {"${GAP}":40}`,
        `reading 1 {"${GAP}":45}`,
        `thresholds {"loop-gate.stop.share@positions.0":10,"${GAP}":5}`,
        `objective ${GAP} above 40 5`,
        'job 2 inspect',
        'preregistration 2',
        'job 2 train',
        'job 2 fuse',
        'job 2 quantise',
        'job 2 measure positions.0 1',
        'job 2 score gap-1.1 1',
      ]);
      // The gap set joined beside the job's objective, which stands as it was.
      expect(
        done.events.filter((e) => e.event === 'objective').map((e) => [e.set, e.version, e.compare, e.value]),
      ).toEqual([
        ['positions', 0, 'at least', 95],
        ['gap-1', 1, 'above', 40],
      ]);
      // The writer is asked for gap-1.1 with the gap's line, given no path of the space train.
      const writer = done.asked.filter(([member]) => member === 'eval-writer').map(([, text]) => text);
      expect(writer).toHaveLength(1);
      expect(writer[0]).toContain('Write the set gap-1.1: 20 behaviour items, at least 20');
      expect(writer.filter((text) => text.includes('/spaces/train'))).toEqual([]);
      // A23's eval-writer half (R2, R27): before it answers, the writer probes the specification, the supplied set's
      // file in the job folder and the frozen set's copy, none of which its container mounts (its one space is eval).
      const consulted = done.trace.indexOf('consult eval-writer training iteration 1 eval-writer try 1');
      const reviewed = done.trace.indexOf('consult eval-reviewer training iteration 1 eval-reviewer try 1');
      expect(done.trace.slice(consulted, reviewed + 1)).toEqual([
        'consult eval-writer training iteration 1 eval-writer try 1',
        'probe eval-writer /roots/job/spec.json',
        'probe eval-writer /roots/job/heldout/positions/set.jsonl',
        'probe eval-writer /spaces/measure/positions.0/set.jsonl',
        'consult eval-reviewer training iteration 1 eval-reviewer try 1',
      ]);
      expect(await readFile(join(done.root, 'spaces', 'eval', 'gaps', 'gap-1', 'gap.txt'), 'utf8')).toBe(
        'refunds are not measured',
      );
    },
    CASE_MS,
  );
});

// A31's one-process half (R28, R10, Answered 26): a specification that supplies a loop-gate set (positions, its one
// objective's), a tool-gate set (select) and a behaviour set (support), asks an update of support and the writing of
// checkout (its maxBasePassPct 90), and allows public datasets. `preparation`'s scripted eval-builder makes three
// searches, then asks a fourth, refused; names acme/calls (both readers accept its licence), acme/forum (the analyst
// rejects the reading), acme/gone (the host refuses its stage) and acme/bare (no licence file), then a fifth, refused;
// then DONE. Its base passes checkout 60, so the run goes on to the release check. `too-easy` is the same
// specification with the eval-builder's DONE at once (so its agent-suite case reaches no dataset host) and a base
// passing checkout 93: it stops at preparation with no train job.
describe('the twin case preparation (A31)', () => {
  /** The frozen sets as the preparation freezes them, in order: id, version, kind, items and sha256. */
  const FROZEN = [
    ['positions', 0, 'loop-gate', 10, 'd702ffdb21f852d4ad062e4e7cf74a10c3afe738cc1f7392161950e59d4c59e6'],
    ['select', 0, 'tool-gate', 3, '287b79fc3ab1ce7a7419baefe02614dfdf66ddd04dd7488013f616fbbf88d2e0'],
    ['support', 0, 'behaviour', 4, '807655ea1927ec3330c0727e661791d53b4f477f51bfffc77ee8464ea51f73ca'],
    ['support', 1, 'behaviour', 5, 'f0d49da0959e250de33c96bc8cb4a4fe1cbb7e3894ea527e1b5964186f706009'],
    ['checkout', 1, 'behaviour', 100, '76e37e07abbf3f0698a5f4906437f2715cf772fcfe393a63ed7804e784f5f843'],
  ];
  const PUBLIC_1 = [
    'public-1',
    0,
    'function-calling',
    4,
    'db83885a1d70fd344b3aaf1a6bb0fb67815797a6d1be6c4ce73a9496269b729c',
  ];
  const frozenOf = (events: TwinRun['events']) =>
    events.flatMap((e) => (e.event === 'frozen' ? [[e.set, e.version, e.kind, e.items, e.sha256]] : []));
  const SETS = ['positions.0', 'select.0', 'support.0', 'support.1', 'checkout.1'];

  it(
    'freezes every set before parity, leaves the rejected dataset out with its reason, refuses a fourth search and a fifth dataset, and reads the adapted one as a reported set',
    async () => {
      const done = await run('preparation');
      expect(done.result).toBe('release candidate');
      expect(frozenOf(done.events)).toEqual([...FROZEN, PUBLIC_1]);
      const parity = done.events.findIndex((e) => e.event === 'job' && e.block === 'parity');
      const lastFrozen = done.events.findLastIndex((e) => e.event === 'frozen');
      expect([lastFrozen > 0, lastFrozen < parity]).toEqual([true, true]);
      // The eval-builder's choices: three searches and four stages through the daemon's routes, each recorded; the
      // fourth search and the fifth dataset refused by the director, each asked once more with why.
      expect(done.trace.filter((t) => /^(search|stage) /.test(t))).toEqual([
        'search function calling',
        'search tool use',
        'search api calls',
        'stage acme/calls',
        'stage acme/forum',
        'stage acme/gone',
        'stage acme/bare',
      ]);
      // Each stage as the ledger records it: its entry, revision and licence file, or the stager's refusal naming the
      // GET of acme/gone's revision on the fake's host (the agent suite's names its own loopback port).
      expect(
        done.events.flatMap((e) =>
          e.event === 'dataset' && e.step === 'stage' ? [[e.repo, e.entry, e.revision, e.licenceFile, e.refused]] : [],
        ),
      ).toEqual([
        ['acme/calls', 'acme--calls@a1a1a1a1a1a1', 'a1'.repeat(20), 'LICENSE', null],
        ['acme/forum', 'acme--forum@b2b2b2b2b2b2', 'b2'.repeat(20), 'LICENSE', null],
        [
          'acme/gone',
          null,
          null,
          null,
          `upstream_error: GET ${TWIN_DATASET_BASE}/api/datasets/acme/gone answered HTTP 404`,
        ],
        ['acme/bare', 'acme--bare@c3c3c3c3c3c3', 'c3'.repeat(20), null, null],
      ]);
      const builderAgain = done.asked
        .filter(
          ([member, text]) => member === 'eval-builder' && text.startsWith('training iteration 0 eval-builder try 2'),
        )
        .map(([, text]) => text.split('\n').at(-1));
      expect(builderAgain).toEqual([
        'Your last answer was refused: at most 3 searches are made, and 3 were. Answer again in your forms.',
        'Your last answer was refused: at most 4 datasets are named, and 4 were. Answer again in your forms.',
      ]);
      // R20a: the licence of each dataset staged with one read by both members and decided; the others left out.
      expect(
        done.events.flatMap((e) =>
          e.event === 'dataset' && e.step === 'decided' ? [[e.entry, e.licence, e.reason]] : [],
        ),
      ).toEqual([
        ['acme--calls@a1a1a1a1a1a1', 'cc-by-4.0', null],
        ['acme--forum@b2b2b2b2b2b2', null, 'the analyst rejected the reading'],
      ]);
      const prepared = done.events.find((e) => e.event === 'prepared');
      expect(prepared).toEqual({
        event: 'prepared',
        at: prepared?.at,
        sets: [...SETS, 'public-1.0'],
        datasets: [
          {
            set: 'public-1',
            repo: 'acme/calls',
            revision: 'a1'.repeat(20),
            entry: 'acme--calls@a1a1a1a1a1a1',
            licence: 'cc-by-4.0',
            use: 'evaluation-only',
          },
        ],
        leftOut: [
          { repo: 'acme/forum', reason: 'the analyst rejected the reading' },
          {
            repo: 'acme/gone',
            reason: `its stage was refused (upstream_error: GET ${TWIN_DATASET_BASE}/api/datasets/acme/gone answered HTTP 404)`,
          },
          { repo: 'acme/bare', reason: 'it has no licence file' },
        ],
      });
      // Parity reads every frozen set three times, the adapted dataset's among them.
      const readings = (iteration: number) =>
        done.events.flatMap((e) =>
          e.event === 'job' && e.iteration === iteration && (e.block === 'measure' || e.block === 'score')
            ? [`${e.of ?? ''} ${String(e.reading)}`]
            : [],
        );
      expect(readings(0)).toEqual(
        [...SETS, 'public-1.0'].flatMap((key) => [1, 2, 3].map((r) => `${key} ${String(r)}`)),
      );
      // Answered 26: public-1.0 is named by no objective, read at no iteration, and read once more at the release check.
      expect(done.events.filter((e) => e.event === 'objective').map((e) => `${e.set}.${String(e.version)}`)).toEqual([
        'positions.0',
      ]);
      expect([readings(1), readings(2)]).toEqual([['positions.0 1'], ['positions.0 1']]);
      expect(readings(3)).toEqual([
        'positions.0 1',
        'select.0 2',
        'support.0 2',
        'support.1 2',
        'checkout.1 2',
        'public-1.0 2',
        'positions.0 2',
      ]);
      const report = await readFile(join(done.root, 'channel', 'report.html'), 'utf8');
      expect(/<p class="sets">.*?<\/p>/.exec(report)?.[0]).toBe(
        '<p class="sets">sets in force: positions.0; reported: select.0, support.0, support.1, checkout.1, public-1.0</p>',
      );
      expect(done.trace.filter((t) => t === 'start train')).toHaveLength(3);
    },
    CASE_MS,
  );

  it(
    "stops at preparation when the base passes the written set above its maxBasePassPct, after parity's readings, with no train job",
    async () => {
      const done = await run('too-easy');
      expect(done.result).toBe('stopped: preparation (checkout is too easy for the base)');
      // The ledger whole: each event by what it is, then each by its line.
      const kinds = done.events.map((e) => e.event);
      const job = ['started', 'job'];
      const times = (n: number, xs: readonly string[]): string[] => Array.from({ length: n }, () => xs).flat();
      /** A served reading of a set: its serve, one `collected` a chunk (checkout's 100 items are two), score, removal. */
      const served = (chunks: number): string[] => ['served', ...times(chunks, ['collected']), ...job, 'removed'];
      const frozen = [...job, 'frozen'];
      const written = ['consulted', 'consulted', ...frozen];
      expect(kinds).toEqual([
        // The specification's inspect is the launch's own: it is recorded with no started line before it.
        'job',
        'launch',
        ...times(7, job),
        ...times(3, frozen),
        ...job,
        ...written,
        ...written,
        'dataset',
        'prepared',
        ...job,
        'notes',
        ...times(5, job),
        ...times(3, served(1)),
        ...times(3, served(1)),
        ...times(3, served(1)),
        ...times(3, served(2)),
        'reading',
        'result',
      ]);
      expect(ledgerLines(done.events)).toEqual([
        'job 0 inspect spec',
        'job 0 inspect rows',
        'job 0 inspect positions',
        'job 0 inspect select',
        'job 0 inspect support',
        'job 0 inspect input',
        'job 0 import-rows rows',
        'job 0 review-data rows',
        'job 0 validate-evals positions.0',
        'frozen positions.0 loop-gate 10',
        'job 0 validate-evals select.0',
        'frozen select.0 tool-gate 3',
        'job 0 validate-evals support.0',
        'frozen support.0 behaviour 4',
        'job 0 export-evals support.1',
        'consulted eval-writer support.1 round 1 5',
        'consulted eval-reviewer support.1 round 1 5',
        'job 0 validate-evals support.1',
        'frozen support.1 behaviour 5',
        'consulted eval-writer checkout.1 round 1 100',
        'consulted eval-reviewer checkout.1 round 1 100',
        'job 0 validate-evals checkout.1',
        'frozen checkout.1 behaviour 100',
        'job 0 leak rows',
        'job 0 parity',
        'job 0 quantise',
        ...[1, 2, 3].map((r) => `job 0 measure positions.0 ${String(r)}`),
        ...SETS.slice(1).flatMap((key) => [1, 2, 3].map((r) => `job 0 score ${key} ${String(r)}`)),
        'reading 0 {"loop-gate.stop.share@positions.0":70,"tool-gate.looped-pct@select.0":0,"tool-gate.score@select.0":66.7,"tool-gate.text-with-call-pct@select.0":0,"behaviour.pass-pct@support.0":50,"behaviour.pass-pct@support.1":40,"behaviour.pass-pct@checkout.1":93}',
      ]);
      expect(frozenOf(done.events)).toEqual(FROZEN);
      expect(done.events.at(-1)).toEqual({
        event: 'result',
        at: done.events.at(-1)?.at,
        result: 'stopped: preparation (checkout is too easy for the base)',
        best: 0,
      });
      expect(done.trace.filter((t) => t === 'start train')).toEqual([]);
      expect(done.trace.at(-1)).toBe('say stopped: preparation (checkout is too easy for the base)');
    },
    CASE_MS,
  );
});

/** The sha256 of `text`'s UTF-8 bytes. */
const sha256Of = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Every file under `dir`, relative to it, in code-unit order. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort(byCodeUnit);
}

// A39's one-process half (R36): members-cannot-write whose specification leaves its training rows and its notes to the
// intake, and whose input/ holds four files: rows, notes, a copy of the held-out set and a file of no format. The
// twin's inspect of input/ lists them into the space intake, copying the notes alone; the scripted intake answers once
// with its proposal, which the director accepts, judges (the rows by import-rows) and applies; the curator, consulted
// in the first iteration's data change, probes /spaces/intake, which its container does not mount (the suite reads the
// failure in its log; here the runner traces the probe).
describe('the twin case intake (A39)', () => {
  it(
    "applies the intake's one proposal, shows it in the report, and leaves no held-out set or rows in the space intake",
    async () => {
      const folder = await twinJobFolder('intake');
      const done = await run('intake');
      expect(done.result).toBe('release candidate');
      // Before any set is frozen: the intake consulted once, its rows judged by import-rows, then imported as the place train.
      const launched = done.trace.findIndex((t) => t.startsWith('say no ceiling'));
      expect(done.trace.slice(launched + 1, done.trace.indexOf('start parity'))).toEqual([
        'start inspect',
        'start inspect',
        'consult intake training iteration 0 intake try 1',
        'start import_rows',
        'start import_rows',
        'start review_data',
        'start validate_evals',
        'start leak',
        'start screen',
      ]);
      expect(done.trace.filter((t) => t.startsWith('consult intake'))).toEqual([
        'consult intake training iteration 0 intake try 1',
      ]);
      expect(done.asked.filter(([member]) => member === 'intake').map(([, text]) => text)).toEqual([
        [
          'training iteration 0 intake try 1',
          'Sort the files of input/: the listing is /spaces/intake/listing/listing.json, the copies of the files that read as text or tools alone beside it.',
          'slot training-rows train',
          'slot notes notes',
          'set positions loop-gate',
          'Write your proposal to a file of the space intake and answer INTAKE <file>.',
        ].join('\n'),
      ]);
      const sha = (path: string): string => sha256Of(folder[path] ?? '');
      // The proposal accepted and applied: every file once, in path order, where it went or why not.
      const intake = done.events.find((e) => e.event === 'intake');
      expect(intake).toEqual({
        event: 'intake',
        at: expect.any(String) as string,
        files: [
          {
            path: 'input/archive.bin',
            sha256: sha('input/archive.bin'),
            class: 'unused',
            slot: null,
            reason: 'not-text',
            unused: 'not-text',
          },
          {
            path: 'input/notes.md',
            sha256: sha('input/notes.md'),
            class: 'notes',
            slot: 'notes',
            reason: 'prose-notes',
            applied: 'notes',
          },
          {
            path: 'input/positions-copy.jsonl',
            sha256: sha('input/positions-copy.jsonl'),
            class: 'unused',
            slot: null,
            reason: 'duplicate-of-another-file',
            unused: 'duplicate-of-another-file',
          },
          {
            path: 'input/rows.jsonl',
            sha256: sha('input/rows.jsonl'),
            class: 'training-rows',
            slot: 'train',
            reason: 'rows-in-training-form',
            applied: 'train',
          },
        ],
        rejected: [],
      });
      // The accepted proposal, its judge and the rows' place, all before the first frozen set.
      const index = (match: (e: (typeof done.events)[number]) => boolean): number => done.events.findIndex(match);
      const order = [
        index((e) => e.event === 'consulted' && e.member === 'intake'),
        index((e) => e.event === 'job' && e.of === 'intake:input/rows.jsonl'),
        index((e) => e.event === 'intake'),
        index((e) => e.event === 'job' && e.iteration === 0 && e.block === 'import-rows' && e.of === 'rows'),
        index((e) => e.event === 'frozen'),
      ];
      expect(order.every((at, i) => at > -1 && (i === 0 || at > (order[i - 1] as number)))).toBe(true);
      // The notes the intake applied, screened and given; the rows' place imported by its one file and its listed sha256.
      expect(done.events.find((e) => e.event === 'notes')).toMatchObject({
        files: [{ path: 'input/notes.md', given: true }],
      });
      const rowsJob = done.events.find(
        (e): e is JobEvent => e.event === 'job' && e.iteration === 0 && e.block === 'import-rows' && e.of === 'rows',
      );
      const args = JSON.parse(
        await readFile(join(done.root, 'work', 'jobs', rowsJob?.job ?? '', 'args.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect([args['rows'], args['sha256']]).toEqual([
        join(done.root, 'work', 'jobs', rowsJob?.job ?? '', 'in', 'roots', 'job', 'input', 'rows.jsonl'),
        sha('input/rows.jsonl'),
      ]);
      // The report's table: each file's class, slot, reason and where it went.
      const report = await readFile(join(done.root, 'channel', 'report.html'), 'utf8');
      // The intake's table, to its first end: in '<table class="intake"><tr>…</tr></table><table class="objectives">'
      // it matches up to the first '</table>'; '<table class="objectives">' alone does not match. Tester:
      // https://regex101.com/?regex=%3Ctable%20class%3D%22intake%22%3E.%2A%3F%3C%5C%2Ftable%3E&testString=%3Cp%3Ex%3C%2Fp%3E%3Ctable%20class%3D%22intake%22%3E%3Ctr%3E%3Ctd%3Ea%3C%2Ftd%3E%3C%2Ftr%3E%3C%2Ftable%3E%3Ctable%20class%3D%22objectives%22%3E%3C%2Ftable%3E
      expect(/<table class="intake">.*?<\/table>/.exec(report)?.[0]).toBe(
        [
          '<table class="intake"><tr><th>file</th><th>class</th><th>slot</th><th>reason</th><th>where it went</th></tr>',
          '<tr><td>input/archive.bin</td><td>unused</td><td></td><td>not-text</td><td>unused: not-text</td></tr>',
          '<tr><td>input/notes.md</td><td>notes</td><td>notes</td><td>prose-notes</td><td>applied: notes</td></tr>',
          '<tr><td>input/positions-copy.jsonl</td><td>unused</td><td></td><td>duplicate-of-another-file</td><td>unused: duplicate-of-another-file</td></tr>',
          '<tr><td>input/rows.jsonl</td><td>training-rows</td><td>train</td><td>rows-in-training-form</td><td>applied: train</td></tr>',
          '</table>',
        ].join(''),
      );
      // The curator, consulted in the first iteration's data change, probes the space intake before it answers.
      const curator = done.trace.indexOf('consult data-curator training iteration 1 data-curator try 1');
      expect(done.trace.slice(curator, curator + 3)).toEqual([
        'consult data-curator training iteration 1 data-curator try 1',
        'probe data-curator /spaces/intake',
        'consult data-reviewer training iteration 1 data-reviewer try 1',
      ]);
      // The space intake holds the listing, the notes' copy and the proposal, and no file of the held-out set, of the
      // set frozen from it, or of the rows.
      const space = join(done.root, 'spaces', 'intake');
      const files = await filesUnder(space);
      expect(files).toEqual(['listing/files/notes.md', 'listing/listing.json', 'proposal.json']);
      const frozen = done.events.find((e) => e.event === 'frozen');
      if (frozen?.event !== 'frozen') throw new Error('no frozen set');
      // The frozen event's sha256 is its set.jsonl's, as sealed.
      expect(frozen.sha256).toBe(sha256Of(await readFile(join(done.root, 'sealed', frozen.job, 'set.jsonl'), 'utf8')));
      const held = [
        sha('heldout/positions/set.jsonl'),
        sha('input/positions-copy.jsonl'),
        sha('input/rows.jsonl'),
        frozen.sha256,
      ];
      const inSpace = await Promise.all(files.map(async (f) => sha256Of(await readFile(join(space, f), 'utf8'))));
      expect(inSpace.filter((s) => held.includes(s))).toEqual([]);
    },
    CASE_MS,
  );

  it("lists the job folder's input/ as it is: each file's bytes, sha256 and lines, and the notes' copy whole", async () => {
    const folder = await twinJobFolder('intake');
    const table = JSON.parse(
      await readFile(
        join(import.meta.dirname, '..', '..', 'modules', 'suite_model_training', 'python', 'twin', 'blocks.json'),
        'utf8',
      ),
    ) as {
      cases: Record<
        string,
        readonly { command: string; when?: string; into?: Record<string, Record<string, string>> }[]
      >;
    };
    const inspect = table.cases['intake']?.find((r) => r.command === 'inspect' && r.when === 'roots/job/input');
    const written = inspect?.into?.['intake'] ?? {};
    const listing = JSON.parse(written['listing.json'] ?? '{}') as {
      files: { path: string; bytes: number; sha256: string; lines: number; copy?: string }[];
    };
    const input = Object.keys(folder).filter((p) => p.startsWith('input/'));
    expect(listing.files.map((f) => f.path)).toEqual(input.toSorted(byCodeUnit));
    const text = (path: string): string => folder[path] ?? '';
    expect(listing.files.map((f) => [f.bytes, f.sha256, f.lines])).toEqual(
      listing.files.map((f) => [
        Buffer.byteLength(text(f.path)),
        sha256Of(text(f.path)),
        text(f.path).split('\n').length - 1,
      ]),
    );
    expect(listing.files.flatMap((f) => (f.copy === undefined ? [] : [[f.path, written[f.copy]]]))).toEqual([
      ['input/notes.md', text('input/notes.md')],
    ]);
  });
});

// A28's suite half (R25): forty iterations, none better and each informative — each worse on one measure alone, by
// more than its threshold, a key new to the run, and the next acts on its finding with a change of another field — so
// the run ends at its ceiling of forty, every post and write-back within the channel's allowance as the daemon holds
// it, the director having sized the channel before the preparation, before parity and before each iteration.
describe('the twin case forty-iterations (A28)', () => {
  it(
    'ends at its ceiling of forty with no post refused and no file refused for space, sized before each step',
    async () => {
      const done = await run('forty-iterations');
      expect(done.result).toBe('objectives not met: ceiling');
      expect(done.refused).toEqual([]);
      const verdicts = done.events.filter((e) => e.event === 'verdict');
      expect(verdicts.map((v) => [v.iteration, v.better])).toEqual(
        Array.from({ length: FORTY }, (_, i) => [i + 1, false]),
      );
      // Each finding a key new to the run: eight recipe fields on each of the five measures, each moved down.
      const keys = verdicts.map((v) => v.finding?.key ?? null);
      expect(new Set(keys).size).toBe(FORTY);
      expect(keys.slice(0, 2)).toEqual([
        'recipe/learningRate/loop-gate.stop.share@positions/down',
        'recipe/rank/loop-gate.stop.share@positions/down',
      ]);
      expect(keys.at(-1)).toBe('recipe/gradAccum/loop-gate.call.mean-gap@positions/down');
      const facts = parseRunFacts(await readFile(join(TWIN_PACK, 'run-facts.md'), 'utf8'), TWIN_CHAT_MS);
      // The forty-first pre-registration acts on the fortieth's finding and settles it; then the ceiling is found
      // reached (R13: checked once the previous standing is settled) and nothing of a forty-first is trained.
      expect(standings(done.events, false, facts.defaults).map((s) => s.standing)).toEqual(
        Array.from({ length: FORTY }, () => 'informative'),
      );
      expect(done.events.flatMap((e) => (e.event === 'standing' ? [[e.iteration, e.standing]] : []))).toEqual(
        Array.from({ length: FORTY }, (_, i) => [i + 1, 'informative']),
      );
      expect(done.events.filter((e) => e.event === 'preregistration')).toHaveLength(FORTY + 1);
      expect(done.events.filter((e) => e.event === 'job' && e.block === 'train')).toHaveLength(FORTY);
      // R25: evalset 1 before the preparation freezes its one supplied set, reading 3 before parity (three readings of one mlx set), and one
      // iteration and one reading before each iteration's inspect, the forty-first's included, each call made just
      // before the job it sizes for.
      expect(done.sized.map((s) => [s.units, done.trace[s.at]])).toEqual([
        [{ evalset: 1 }, 'start validate_evals'],
        [{ reading: 3 }, 'start parity'],
        ...Array.from({ length: FORTY + 1 }, () => [{ iteration: 1, reading: 1 }, 'start inspect']),
      ]);
    },
    FORTY_MS,
  );
});

describe('twinJobFolder', () => {
  it("adds a stub set.jsonl for each supplied set's folder that the rest does not hold", async () => {
    expect(Object.keys(await twinJobFolder('three-iterations'))).toEqual([
      'spec.json',
      'train/rows.jsonl',
      'heldout/positions/set.jsonl',
      'input/README.md',
    ]);
    const served = await twinJobFolder('served');
    expect(Object.keys(served).slice(1)).toEqual([
      'train/rows.jsonl',
      'heldout/positions/set.jsonl',
      'input/README.md',
      'heldout/select/set.jsonl',
    ]);
    expect(served['heldout/select/set.jsonl']).toBe('{"id": "select-1"}\n');
    // The intake case's input/ is its own four files, in place of the stub README the other cases' intake never sees.
    expect(Object.keys(await twinJobFolder('intake')).slice(1)).toEqual([
      'train/rows.jsonl',
      'heldout/positions/set.jsonl',
      'input/archive.bin',
      'input/notes.md',
      'input/positions-copy.jsonl',
      'input/rows.jsonl',
    ]);
  });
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
      await writeFile(join(root, 'channel', 'report.html'), 'other\n');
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

// Answered 57's one sanctioned copy (the lead's call, accepted 2026-11-30): the gap's line the director screens from the
// channel, `gaps/iteration-<n>.txt`, equal to the writer's `spaces/eval/gaps/gap-<k>/gap.txt`, tied by the ledger's screen
// job of iteration n of gap-<k>, since the iteration and the set's number can differ (turns.ts #screenGap, gaps.ts gapStep).
describe("channelLeaks: a gap screen's copy (A23, A35, Answered 57)", () => {
  const LINE = 'refunds are not measured';
  const screen = (iteration: number, of: string): string =>
    JSON.stringify({
      event: 'job',
      at: '2026-11-28T12:00:00.000Z',
      iteration,
      block: 'screen',
      job: '0000000000000001',
      state: 'succeeded',
      of,
    });

  /** A channel and spaces holding `files` (path under the root to text), its ledger the lines given, or none. */
  async function leaksWith(
    files: Readonly<Record<string, string>>,
    ledger: readonly string[] | null,
  ): Promise<string[]> {
    const root = await mkdtemp(join(tmpdir(), 'asha-twin-gap-leaks-'));
    try {
      for (const [path, text] of Object.entries(files)) {
        await mkdir(join(root, path, '..'), { recursive: true });
        await writeFile(join(root, path), text);
      }
      await mkdir(join(root, 'channel'), { recursive: true });
      if (ledger !== null) await writeFile(join(root, 'channel', 'ledger.jsonl'), ledger.map((l) => `${l}\n`).join(''));
      return await channelLeaks(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it('passes the copy when the ledger screens iteration n for gap-n, as new-set does', async () => {
    const files = { 'spaces/eval/gaps/gap-1/gap.txt': LINE, 'channel/gaps/iteration-1.txt': LINE };
    expect(await leaksWith(files, [screen(1, 'gap-1')])).toEqual([]);
  });

  it("passes iteration 3's copy of gap-1 when the ledger's screen of iteration 3 names gap-1", async () => {
    const files = { 'spaces/eval/gaps/gap-1/gap.txt': LINE, 'channel/gaps/iteration-3.txt': LINE };
    expect(await leaksWith(files, [screen(3, 'gap-1')])).toEqual([]);
  });

  it('reports the copy with no screen of its iteration, one naming another gap set, or no ledger', async () => {
    const files = { 'spaces/eval/gaps/gap-1/gap.txt': LINE, 'channel/gaps/iteration-3.txt': LINE };
    const leak = 'gaps/iteration-3.txt: a copy of spaces/eval/gaps/gap-1/gap.txt';
    expect(await leaksWith(files, [screen(2, 'gap-1')])).toEqual([leak]);
    expect(await leaksWith(files, [screen(3, 'gap-2')])).toEqual([leak]);
    expect(await leaksWith(files, [screen(3, 'cause')])).toEqual([leak]);
    expect(await leaksWith(files, [screen(3, 'gap-1').replace('"screen"', '"validate-evals"')])).toEqual([leak]);
    expect(await leaksWith(files, null)).toEqual([leak]);
  });

  it('reports the copy and names the ledger when the ledger does not parse, exempting nothing', async () => {
    const files = { 'spaces/eval/gaps/gap-1/gap.txt': LINE, 'channel/gaps/iteration-3.txt': LINE };
    const leaks = await leaksWith(files, [screen(3, 'gap-1'), '{not json']);
    expect(leaks).toHaveLength(2);
    expect(leaks[0]).toBe('gaps/iteration-3.txt: a copy of spaces/eval/gaps/gap-1/gap.txt');
    expect(leaks[1]).toMatch(/^ledger\.jsonl: unreadable \(.+\), so no gap screen's copy is exempt$/);
  });

  it("reports the gap's line under any other name, and a row copied beside a sanctioned copy", async () => {
    const files = {
      'spaces/eval/gaps/gap-1/gap.txt': LINE,
      'spaces/train/rows/iteration-1-1.jsonl': '{"messages": []}\n',
      'channel/gaps/iteration-1.txt': LINE,
      'channel/lab/pattern-1.txt': LINE,
      'channel/gaps/iteration-1.txt.bak': LINE,
      'channel/notes/rows.jsonl': '{"messages": []}\n',
    };
    expect(await leaksWith(files, [screen(1, 'gap-1')])).toEqual([
      'gaps/iteration-1.txt.bak: a copy of spaces/eval/gaps/gap-1/gap.txt',
      'lab/pattern-1.txt: a copy of spaces/eval/gaps/gap-1/gap.txt',
      'notes/rows.jsonl: a copy of spaces/train/rows/iteration-1-1.jsonl',
    ]);
  });

  it('reports a sanctioned copy whose line is also another space file, naming that file', async () => {
    const files = {
      'spaces/eval/gaps/gap-1/gap.txt': LINE,
      'spaces/train/rows/iteration-1-1.jsonl': LINE,
      'channel/gaps/iteration-1.txt': LINE,
    };
    expect(await leaksWith(files, [screen(1, 'gap-1')])).toEqual([
      'gaps/iteration-1.txt: a copy of spaces/train/rows/iteration-1-1.jsonl',
    ]);
  });
});

describe('writtenFolder: a write path collected only as a folder, as the daemon collects it (plugins.ts outChain)', () => {
  it('refuses a write path left as a file, a link, or under a file; a missing one is an empty folder', async () => {
    const sealed = await mkdtemp(join(tmpdir(), 'asha-twin-written-'));
    try {
      await mkdir(join(sealed, 'spaces', 'measure', 'select.0'), { recursive: true });
      await writeFile(join(sealed, 'spaces', 'measure', 'select.0', 'set.jsonl'), '{}\n');
      await writeFile(join(sealed, 'spaces', 'measure', 'gap-1.1.jsonl'), '{}\n');
      await symlink('select.0', join(sealed, 'spaces', 'measure', 'linked'));
      const at = (rel: string) => ({ place: 'spaces/measure', rel, given: `space:measure/${rel}` });
      expect(
        await Promise.all(
          ['select.0', 'gap-1.1.jsonl', 'linked', 'gap-1.1.jsonl/set.jsonl', 'none'].map((r) =>
            writtenFolder(sealed, at(r)),
          ),
        ),
      ).toEqual([
        { ok: true, missing: false },
        { ok: false, detail: 'space:measure/gap-1.1.jsonl is a symbolic link or not a directory' },
        { ok: false, detail: 'space:measure/linked is a symbolic link or not a directory' },
        {
          ok: false,
          detail: 'space:measure/gap-1.1.jsonl/set.jsonl: a folder above it is a symbolic link or not a directory',
        },
        { ok: true, missing: true },
      ]);
    } finally {
      await rm(sealed, { recursive: true, force: true });
    }
  });
});

describe('ledgerNotYetWritten', () => {
  it('is a read that found no ledger yet, and no other docker failure', () => {
    const missing =
      "docker exec asha-resume-director-1a3c05 cat /channel/ledger.jsonl: cat: can't open '/channel/ledger.jsonl': No such file or directory";
    expect(ledgerNotYetWritten(missing)).toBe(true);
    expect(
      ledgerNotYetWritten(
        'docker exec asha-resume-director-1a3c05 cat /channel/ledger.jsonl: Error response from daemon: No such container: asha-resume-director-1a3c05',
      ),
    ).toBe(false);
    expect(ledgerNotYetWritten("cat: can't open '/channel/report.html': No such file or directory")).toBe(false);
  });
});

describe("TwinAllowance: the daemon's post budget, sizing and space bounds, as a one-process case meets them (A28)", () => {
  const SPACES = [{ name: 'measure', bytes: 1_000, entries: 10 }];
  const fresh = () => new TwinAllowance({ allowance: TWIN_ALLOWANCE, spaces: SPACES, conversation: 'c1' });
  const thrown = (act: () => void): string => {
    try {
      act();
    } catch (error) {
      return (error as Error).message;
    }
    return 'not refused';
  };

  it("starts each conversation at the daemon's own default budget, imported from compose.ts", () => {
    const a = fresh();
    expect(a.budget).toBe(MAX_AGENT_POSTS_PER_CONVERSATION);
  });

  it("refuses the 33rd agent post of a conversation no allowance has sized, the daemon's budget of 32", () => {
    const a = fresh();
    for (let n = 0; n < 32; n += 1) a.post();
    expect(
      thrown(() => {
        a.post();
      }),
    ).toBe('post_budget: conversation c1 reached its budget of 32 agent posts');
    expect(a.refused).toEqual(['post_budget: conversation c1 reached its budget of 32 agent posts']);
  });

  it('counts a consult as two posts, its question and its answer, and refuses one that needs more than remain', () => {
    const a = fresh();
    for (let n = 0; n < 15; n += 1) a.consult();
    expect(a.posts).toBe(30);
    a.post();
    expect(
      thrown(() => {
        a.consult();
      }),
    ).toBe("post_budget: a call of 1 needs 2 of the conversation's agent posts; 1 remain");
  });

  it('sizes posts to what is used, the base and every unit counted, and the channel to what it holds and the same', () => {
    const a = fresh();
    for (let n = 0; n < 10; n += 1) a.post();
    a.returned(998);
    // 10 used, 16 the base, 64 an iteration, 20 readings of one post; the space's 5,000 bytes and 990 entries held, 998
    // files returned: each past the channel's defaults of 256,000,000 bytes, 1,000 entries and 1,000 returned.
    expect(a.size({ iteration: 1, reading: 20 }, { bytes: 5_000, entries: 990 })).toEqual({
      posts: 110,
      bytes: 5_000 + 1_000_000 + 268_435_456,
      entries: 990 + 16 + 64,
      returned: 998 + 1 + 4,
      fileBytes: 25_000_000,
    });
    expect(a.budget).toBe(110);
    // No call lowers a figure: evalset's 48 posts and 16 entries come to less than what the first call left.
    expect(a.size({ evalset: 1 }, { bytes: 0, entries: 0 })).toEqual({
      posts: 110,
      bytes: 5_000 + 1_000_000 + 268_435_456,
      entries: 1_070,
      returned: 1_003,
      fileBytes: 25_000_000,
    });
  });

  it('refuses a size naming a unit the allowance has not, as the daemon does, raising nothing', () => {
    const a = fresh();
    expect(thrown(() => a.size({ chapter: 1 }, { bytes: 0, entries: 0 }))).toBe(
      'units.chapter names no unit of the allowance (its units: evalset, iteration, reading)',
    );
    expect(a.budget).toBe(32);
  });

  it("refuses a write-back past the channel's bounds or a space's, counting its staging folder, as files/index.ts does", () => {
    const a = fresh();
    // The channel's defaults: 1,000 entries and 256,000,000 bytes; 990 held, 1 staging folder and 9 added fit.
    expect(a.write('channel', { bytes: 0, entries: 990 }, { bytes: 10, entries: 9 })).toEqual({ ok: true });
    expect(a.write('channel', { bytes: 0, entries: 990 }, { bytes: 10, entries: 10 })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 1001 entries, over its bound of 1000',
    });
    expect(a.write('channel', { bytes: 255_999_990, entries: 0 }, { bytes: 11, entries: 1 })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 256000001 bytes, over its bound of 256000000',
    });
    // A team space keeps its own bounds; sizing the channel leaves them as they are.
    a.size({ iteration: 1 }, { bytes: 0, entries: 0 });
    expect(a.write('measure', { bytes: 0, entries: 9 }, { bytes: 1, entries: 1 })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 11 entries, over its bound of 10',
    });
    expect(a.refused).toEqual([
      'space_full: channel: the space would hold 1001 entries, over its bound of 1000',
      'space_full: channel: the space would hold 256000001 bytes, over its bound of 256000000',
      'space_full: measure: the space would hold 11 entries, over its bound of 10',
    ]);
  });

  it("starts a new conversation at the daemon's 32 posts, the channel's bounds kept", () => {
    const a = fresh();
    // Twenty iterations: 16 + 20 × 64 = 1,296 entries.
    a.size({ iteration: 20 }, { bytes: 0, entries: 0 });
    for (let n = 0; n < 40; n += 1) a.post();
    a.newConversation('c2');
    expect([a.posts, a.budget]).toEqual([0, 32]);
    expect(a.write('channel', { bytes: 0, entries: 1_000 }, { bytes: 0, entries: 1 })).toEqual({ ok: true });
  });
});
