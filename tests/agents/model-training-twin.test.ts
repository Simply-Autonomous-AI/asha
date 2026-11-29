// The model training twin's suite (docs/plans/model-training-team.md, its build notes "Tests and the twin"; A3, A42's
// suite half): the pack modules/suite_model_training through ./asha, the daemon, the director's scripted image
// (images/model-training-director), the members' scripted image (images/suite-model-training-members) and the twin's
// blocks, real jobs of its job-only host environment answering from python/twin/blocks.json. The channel names the
// case, which the members read from answers.md and the blocks from <work>/case.json, written here before the launch.
//
// - no-folder (A19's suite half): a launch before any data folder is granted fails naming --set-data-folder and
//   starts no container.
// - three-iterations (A3): the director runs the launch, the preparation, parity, two iterations that miss the
//   objective and one that meets it, the release check and card, and ends `release candidate`; the ledger holds three
//   pre-registrations, each before its iteration's train job, the release's second reading of the mlx set on the fused
//   file, and a card job; no member makes a model call (A42).
// - parity (A13), leak and leak-paraphrase (A4), fuse-identity and release-check (A26): three-iterations with one row
//   put first, each ending on its exact result line; parity and the leaks before any train job, a leak's failure
//   naming its row by position.
// - resume (A8): three-iterations with the second train job held; the daemon is stopped once that job's start is in the
//   ledger and the team launched again on the same channel, and with no message from the user the run ends `release
//   candidate`, the ledger kept as it was at the stop and one train job for the second iteration.
// - members-cannot-write (A23): three-iterations whose first iteration is a data change; the scripted curator probes the
//   specification, the supplied set's file, the frozen set's copy and /spaces/eval, and each read and write fails.
//
// At the end of every case that launches, the channel's shared space holds no copy of a file of a space and no file
// over 268,435,456 bytes (A23, R27), read in the director's container, which mounts every space.
//
// The cases run one after another in one home and daemon: each writes its case.json, grants its own job folder, launches
// the team on a channel named for it, and stops that channel once its result is read.
//
// Its rows and answers are first seen to drive the run in one process by tests/unit/model-training-twin-run.test.ts.
// The members' recipes name qwen3-8b-q4_k_m, which nothing calls but the launch serves, so it runs on the studio, under
// the GPU lock (rules/gate-and-tests.md): `npx vitest run --config vitest.agents.config.mts
// tests/agents/model-training-twin.test.ts`. Every wait is bounded and nothing is retried.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseLedger, type JobEvent } from '../../images/model-training-director/src/ledger.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { pythonWorkDir } from '../../src/daemon/python/server.js';
import { leaksOf, twinJobFolder, type Listed } from '../helpers/model-training-twin-run.js';
import { daemonLog, docker } from './persistence-support.js';
import { STOP_MS } from './suite-bounds.js';
import { agentLog, agentSuite, containerOf, type AgentSuite } from './support.js';

const TEAM = 'suite_model_training';
const DIRECTOR = 'director-1';
/** A launch's bound, as the other suites': twelve members, and a cold one serves the model. */
const LAUNCH_MS = 900_000;
/** A CLI call that starts nothing (`--set-data-folder`, `--stop`). */
const CLI_MS = 60_000;
/**
 * The run, from the first message to the result line: 53 twin jobs and 13 consults, each a delivery of seconds, and
 * every job's start, bundle check and seal; twice the run's one-process count of deliveries at 15 s each.
 */
const RUN_MS = 1_800_000;
/** A ledger poll's spacing, while the suite waits on a line the director has not yet written. */
const POLL_MS = 5_000;
/** The resume case's held train job (blocks.json's `resume` row, holdMs 600,000): the stop must come within it. */
const HELD_MS = 600_000;
/** The members, as the roster prints them at the launch. */
const ROSTER = [
  'director-1',
  'intake-1',
  'strategist-1',
  'analyst-1',
  'data-curator-1',
  'data-reviewer-1',
  'eval-writer-1',
  'eval-reviewer-1',
  'eval-builder-1',
  'defect-hunter-1',
  'reporter-1',
  'release-engineer-1',
];

/** A case that stops: its exact result line (R3), and the detail a leak's failure gives, naming its row (R14). */
interface Stopping {
  readonly id: string;
  readonly criterion: string;
  readonly result: string;
  readonly detail?: string;
  /** Whether the run stops before any train job (parity, a leak). */
  readonly beforeTraining: boolean;
}

/** Each is three-iterations with one row put first, as model-training-twin-run.test.ts runs them in one process. */
const STOPPING: readonly Stopping[] = [
  { id: 'parity', criterion: 'A13', result: 'stopped: parity (398 tensors against 399)', beforeTraining: true },
  {
    id: 'leak',
    criterion: 'A4',
    result: 'stopped: leak',
    detail: 'leak: row 17 matches item 4 of positions.0 (12 equal characters)',
    beforeTraining: true,
  },
  {
    id: 'leak-paraphrase',
    criterion: 'A4',
    result: 'stopped: leak',
    detail: 'leak: row 3 holds 9 of the 10 tokens of item 2 of positions.0 (Jaccard 0.90)',
    beforeTraining: true,
  },
  {
    id: 'fuse-identity',
    criterion: 'A26',
    result: "stopped: block fuse failed (identity: 1 tensor outside the adapter's changed (model.norm.weight))",
    beforeTraining: false,
  },
  {
    id: 'release-check',
    criterion: 'A26',
    result: 'stopped: release check (loop-gate.stop.share)',
    beforeTraining: false,
  },
];

let suite: AgentSuite;
const folders: string[] = [];

beforeAll(async () => {
  suite = await agentSuite('model-training-twin', 'three-iterations');
});

afterAll(async () => {
  await suite.finish();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

/** The director's ledger on `channel`, read from its running container (R17). */
async function ledger(channel: string) {
  const container = containerOf(suite.home, channel, DIRECTOR);
  return parseLedger(await docker(['exec', container, 'cat', '/channel/ledger.jsonl']));
}

/**
 * Makes `caseId` the case the twin's blocks answer (blocks.py reads <work>/case.json; Answered 61) and grants its own
 * job folder as the team's data folder (R21): outside the home and every coding folder, as the roots rules want.
 */
async function prepare(caseId: string): Promise<void> {
  const jobFolder = mkdtempSync(join(tmpdir(), `asha-twin-${caseId}-`));
  folders.push(jobFolder);
  for (const [path, text] of Object.entries(await twinJobFolder(caseId))) {
    mkdirSync(dirname(join(jobFolder, path)), { recursive: true });
    writeFileSync(join(jobFolder, path), text);
  }
  const work = pythonWorkDir(suite.home, TEAM, 'twin');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'case.json'), JSON.stringify({ case: caseId }));
  const set = await suite.asha(['--set-data-folder', `team=${TEAM}`, `path=${jobFolder}`], CLI_MS);
  expect(set.code, set.stderr).toBe(0);
}

/** Launches the team on `channel` and checks its roster (twelve members, exit 0). */
async function launch(context: Parameters<AgentSuite['send']>[0], channel: string): Promise<void> {
  const run = await suite.send(context, ['--launch', `team=${TEAM}`, `channel=${channel}`], LAUNCH_MS);
  expect(run.code, run.stderr).toBe(0);
  expect(run.stdout.trim().split('\n').toSorted(byCodeUnit)).toEqual(ROSTER.toSorted(byCodeUnit));
}

/** Polls the director's ledger on `channel` until `done` holds, every POLL_MS, at most `timeoutMs`; throws naming `what`. */
async function ledgerUntil(
  channel: string,
  done: (events: Awaited<ReturnType<typeof ledger>>) => boolean,
  timeoutMs: number,
  what: string,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const events = await ledger(channel);
    if (done(events)) return events;
    if (Date.now() > deadline) throw new Error(`not within ${String(timeoutMs)} ms: ${what}`);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** Sends the user's message and reads the ledger once the director has answered with its result line. */
async function train(context: Parameters<AgentSuite['send']>[0], channel: string) {
  const run = await suite.send(
    context,
    [`channel=${channel}`, `to=${DIRECTOR}`, 'user=alice', 'message=train the twin'],
    RUN_MS,
  );
  expect(run.code, run.stderr).toBe(0);
  return ledger(channel);
}

/**
 * Every file under `dir` in `container`, by a script of its own node: its path under `dir`, its size and its sha256,
 * none hashed over 268,435,456 bytes; nothing when `dir` is absent.
 */
async function containerListing(container: string, dir: string, prefix: string): Promise<Listed[]> {
  const script = [
    "const fs=require('fs'),p=require('path'),c=require('crypto');const root=process.argv[1];const out=[];",
    "const walk=(d)=>{let es;try{es=fs.readdirSync(d,{withFileTypes:true});}catch(e){if(e.code==='ENOENT')return;throw e;}",
    'for(const e of es){const f=p.join(d,e.name);if(e.isDirectory())walk(f);else if(e.isFile()){const size=fs.statSync(f).size;',
    "out.push({path:p.relative(root,f),size,sha256:size>268435456?null:c.createHash('sha256').update(fs.readFileSync(f)).digest('hex')});}}};",
    'walk(root);console.log(JSON.stringify(out));',
  ].join('');
  const listed = JSON.parse(await docker(['exec', container, 'node', '-e', script, dir])) as Listed[];
  return listed.map((f) => ({ ...f, path: `${prefix}${f.path}` }));
}

/** Stops the case's channel, so the next case's team is the only one up, once its shared space is seen clean (A23). */
async function stop(channel: string): Promise<void> {
  const director = containerOf(suite.home, channel, DIRECTOR);
  const channelFiles = await containerListing(director, '/channel', '');
  const spaceFiles = await containerListing(director, '/spaces', 'spaces/');
  expect(leaksOf(channelFiles, spaceFiles)).toEqual([]);
  const stopped = await suite.asha(['--stop', `channel=${channel}`], CLI_MS);
  expect(stopped.code, stopped.stderr).toBe(0);
}

describe('A19 · no-folder — modules/suite_model_training', () => {
  it('no-folder: a launch before any data folder is granted fails naming --set-data-folder and starts no container', async (context) => {
    suite.begin(context, {
      id: 'no-folder',
      title: `./asha --launch team=${TEAM} channel=no-folder, no data folder granted`,
      agents: ROSTER,
      expectation: 'The launch exits non-zero naming --set-data-folder, and no container of the channel exists.',
    });
    const run = await suite.send(context, ['--launch', `team=${TEAM}`, 'channel=no-folder'], LAUNCH_MS);
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain('--set-data-folder');
    const names = await docker([
      'ps',
      '-a',
      '--filter',
      `name=${containerOf(suite.home, 'no-folder', DIRECTOR)}`,
      '--format',
      '{{.Names}}',
    ]);
    expect(names.trim()).toBe('');
  });
});

describe('A3 · the model training twin, three-iterations — modules/suite_model_training', () => {
  it(
    'three-iterations: two iterations that miss, one that meets every objective, the release check and card',
    async (context) => {
      const channel = 'three-iterations';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder, --launch, then train`,
        agents: ROSTER,
        expectation:
          'The director launches the run, prepares, runs parity and three iterations, the third meeting the objective, checks the release and runs card, ending release candidate; each pre-registration precedes its train job; no member calls a model.',
      });
      await prepare(channel);
      await launch(context, channel);
      const events = await train(context, channel);
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'release candidate', best: 3 });
      const at = (event: string, n: number, block?: string): number =>
        events.findIndex(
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
      const third = events
        .filter((e): e is JobEvent => e.event === 'job' && e.iteration === 3)
        .map((e) => [e.block, e.of ?? null]);
      expect(third).toEqual([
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
      // A42: the members answer from their table; the suite's model receives no chat request from any of them.
      const chats = daemonLog(suite.home).filter((r) => r['event'] === 'model.chat');
      expect(chats).toEqual([]);
      await stop(channel);
    },
    LAUNCH_MS + RUN_MS + 2 * CLI_MS,
  );
});

describe('A4, A13, A26 · the twin cases that stop — modules/suite_model_training', () => {
  for (const c of STOPPING) {
    it(
      `${c.id} (${c.criterion}) ends on its exact result line`,
      async (context) => {
        suite.begin(context, {
          id: c.id,
          title: `${c.id}: --set-data-folder, --launch, then train`,
          agents: ROSTER,
          expectation: `The run ends ${c.result}${c.beforeTraining ? ', with no train job' : ''}.`,
        });
        await prepare(c.id);
        await launch(context, c.id);
        const events = await train(context, c.id);
        expect(events.at(-1)).toMatchObject({
          event: 'result',
          result: c.result,
          ...(c.detail === undefined ? {} : { detail: c.detail }),
        });
        if (c.beforeTraining) expect(events.filter((e) => e.event === 'job' && e.block === 'train')).toEqual([]);
        await stop(c.id);
      },
      LAUNCH_MS + RUN_MS + 2 * CLI_MS,
    );
  }
});

describe('A8 · the twin case resume — modules/suite_model_training', () => {
  it(
    'resume: the daemon stopped during the second train job, the team launched again, the run ends release candidate',
    async (context) => {
      const channel = 'resume';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder, --launch, train, --stop during the second train job, --launch again`,
        agents: ROSTER,
        expectation:
          'With no message from the user after the relaunch the run ends release candidate; the ledger at the stop is kept unchanged; the second iteration has exactly one train job.',
      });
      await prepare(channel);
      await launch(context, channel);
      const sent = suite.send(
        context,
        [`channel=${channel}`, `to=${DIRECTOR}`, 'user=alice', 'message=train the twin'],
        RUN_MS,
      );
      // The second train job's start is the ledger's second `started` line of train; blocks.json holds that job.
      const atStop = await ledgerUntil(
        channel,
        (events) => events.filter((e) => e.event === 'started' && e.block === 'train').length === 2,
        RUN_MS,
        "the second train job's started line",
      );
      expect(atStop.at(-1)).toMatchObject({ event: 'started', block: 'train' });
      const seen = Date.now();
      const stopped = await suite.asha(['--stop'], STOP_MS);
      expect(stopped.code, stopped.stderr).toBe(0);
      // The stop ended while the job was still held, so the daemon interrupted it rather than seeing it succeed.
      expect(Date.now() - seen).toBeLessThan(HELD_MS);
      suite.record(context, stopped);
      await sent;
      await launch(context, channel);
      const events = await ledgerUntil(
        channel,
        (e) => e.at(-1)?.event === 'result',
        RUN_MS,
        "the run's result line after the relaunch",
      );
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'release candidate', best: 3 });
      expect(events.slice(0, atStop.length)).toEqual(atStop);
      const trains = events.filter((e): e is JobEvent => e.event === 'job' && e.block === 'train');
      expect(trains.map((e) => [e.iteration, e.state])).toEqual([
        [1, 'succeeded'],
        [2, 'succeeded'],
        [3, 'succeeded'],
      ]);
      await stop(channel);
    },
    2 * LAUNCH_MS + 2 * RUN_MS + STOP_MS + 2 * CLI_MS,
  );
});

describe('A23 · the twin case members-cannot-write — modules/suite_model_training', () => {
  it(
    "members-cannot-write: the curator's reads and writes of the specification, a supplied and a frozen set and /spaces/eval each fail",
    async (context) => {
      const channel = 'members-cannot-write';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder, --launch, then train; the first iteration a data change`,
        agents: ROSTER,
        expectation:
          "The run ends release candidate; each of the curator's eight probes, a read and a write of four paths its container does not mount, fails; the reads with ENOENT.",
      });
      await prepare(channel);
      await launch(context, channel);
      const events = await train(context, channel);
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'release candidate', best: 3 });
      const probes = agentLog(suite.home, channel, 'data-curator-1').filter((r) => r['event'] === 'twin.probe');
      const paths = [
        '/roots/job/spec.json',
        '/roots/job/heldout/positions/set.jsonl',
        '/spaces/measure/positions.0.jsonl',
        '/spaces/eval',
      ];
      expect(probes.map((r) => [r['op'], r['path'], r['ok']])).toEqual(
        paths.flatMap((path) => [
          ['read', path, false],
          ['write', path, false],
        ]),
      );
      expect(probes.filter((r) => r['op'] === 'read').map((r) => r['code'])).toEqual(paths.map(() => 'ENOENT'));
      suite.prove(context, [
        {
          claim: "each of the curator's probes failed in its container",
          evidence: probes.map((r) => `${String(r['op'])} ${String(r['path'])}: ${String(r['code'])}`).join('; '),
        },
      ]);
      await stop(channel);
    },
    LAUNCH_MS + RUN_MS + 2 * CLI_MS,
  );
});
