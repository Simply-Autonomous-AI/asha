// The model training twin's suite (docs/plans/archive/model-training-team.md, its build notes "Tests and the twin"; A3, A42's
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
//   specification, the supplied set's file, the frozen set's copy and /spaces/eval, and each read and write fails. The
//   eval-writer's half is new-set's, the case that consults it.
// - intake (A39's suite half): members-cannot-write whose specification leaves its rows and its notes to the intake and
//   whose input/ holds rows, notes, a copy of the held-out set and a file of no format; the scripted intake answers once
//   with its proposal, which is applied, and the report's table shows each file's class and where it went; the scripted
//   curator's listing of /spaces/intake fails; the space intake holds no file whose sha256 is the held-out set's, the
//   frozen set's or the rows'; and the intake is consulted once.
// - eval-writing (A34's suite half): parity's rows with a set the specification writes; the scripted reviewer refuses
//   three of the writer's items as ambiguous, the writer rewrites them once, and the ledger shows the two rounds, the
//   set's validate-evals job and its frozen event before parity, which stops the run.
// - spaces (A32's suite half): eval-writing whose scripted writer, on its first try, lists /spaces/train, which its
//   container does not mount, and leaves a file in the channel's shared space; the director removes it and asks again,
//   and the writer answers that second try only when its ask says why. The curator's container lists no /spaces/eval.
//   Once the run has stopped, the suite puts one file in the space train (no consult before parity writes one), lists
//   both spaces in the director's container, stops the daemon and launches the team again: both list as before.
// - served (A36's suite half, A40's ledger half): three-iterations with a supplied tool-gate set, select, of three
//   items and an objective on it; the twin's quantise copies the GGUF its environment declares (Answered 93), the
//   catalogue's 5,027,783,488-byte Qwen3-8B-Q4_K_M.gguf, and the director serves it as a run model for each reading of
//   select, sends its three items through the gateway, scores them and removes it. Each reading follows a served event
//   of its own, with a server of its own; the daemon logs the director's calls as gateway calls naming the run model;
//   and once the run has ended no llama-server of it is left.
// - new-set (A35's suite half): three-iterations with the bar at 95 and a gap target of the specification's own files;
//   the scripted analyst ends iteration 1's answer GAP, and before iteration 2 the ledger holds, in order, the gap's
//   screen job, the eval-writer's and the eval-reviewer's consults, gap-1.1's validate-evals job and frozen event, the
//   base's three readings and the best iteration's one reading of it, its objective, and only then iteration 2's reading.
//   The scripted eval-writer, consulted for gap-1.1, probes the specification, the supplied set's file and the frozen
//   set's copy, and each read and write fails (A23's eval-writer half).
// - too-easy (A31's suite half): a specification that supplies a loop-gate, a tool-gate and a behaviour set, asks an
//   update of the behaviour set and the writing of checkout with maxBasePassPct 90, and allows public datasets; the
//   scripted eval-builder answers DONE at once, so no dataset host is reached. Every set is frozen before parity,
//   parity reads each three times, the base passes checkout 93, and the run ends `stopped: preparation (checkout is too
//   easy for the base)` with no train job.
// - forty-iterations (A28's suite half, R25): five loop-gate objectives on positions and a ceiling of forty; each
//   iteration a recipe change of another field than the last, acting on the last's finding, its reading worse on one
//   measure alone, so none is better and each is informative. The run ends `objectives not met: ceiling` once the
//   forty-first pre-registration has settled the fortieth; the daemon logs no post refused, no conversation ended for
//   its budget and no write refused for space, and the director's size calls, in order: evalset before the
//   preparation, reading before parity, and an iteration and its reading before each iteration.
//
// - preparation (A31's suite half, D307; run last): too-easy's specification with the base passing checkout 60, on the
//   test-only daemon (tests/agents/disk-reading-daemon.ts) whose dataset host is a server on the loopback answering
//   DATASET_HOSTS (tests/helpers/dataset-host.ts), so no suite reaches the network. The scripted eval-builder makes
//   three searches and names four datasets, each searched and staged by the daemon's real stager: acme/calls is staged,
//   read by both members, adapted and frozen as public-1.0 before parity; acme/forum is left out for the analyst,
//   acme/gone for the host's 404 (its refusal naming the GET of its revision at this host's port), acme/bare for no
//   licence file. Parity reads every set three times, the release check public-1.0 once more, and the run ends
//   `release candidate`; the host's requests, the ledger's searches, stages, decisions and prepared event, and the
//   entries promoted into the job folder are each checked exactly.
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

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { JobEvent } from '../../images/model-training-director/src/ledger.js';
import { DIRECTOR_DRAIN_MS } from '../../images/model-training-director/src/wiring.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { ledgerLines, twinJobFolder } from '../helpers/model-training-twin-run.js';
import {
  CLI_MS,
  DIRECTOR,
  FORTY_RUN_MS,
  LAUNCH_MS,
  PREPARATION_RUN_MS,
  ROSTER,
  RUN_MS,
  SERVED_RUN_MS,
  TEAM,
  TOO_EASY_RUN_MS,
  twinSteps,
} from './model-training-twin-support.js';
import { DAEMON_START_MS } from './disk-reading-daemon-start.js';
import { daemonLog, docker } from './persistence-support.js';
import { STOP_MS } from './suite-bounds.js';
import { agentLog, agentSuite, containerOf, REPO, stopTimeErrors, type AgentSuite } from './support.js';

/** A `ps` of the host's processes. */
const PS_MS = 10_000;
/** A ledger poll's spacing, while the suite waits on a line the director has not yet written. */
const POLL_MS = 5_000;
/** The resume case's held train job (blocks.json's `resume` row, holdMs 600,000): the stop must come within it. */
const HELD_MS = 600_000;
/** forty-iterations' ceiling (A28). */
const FORTY = 40;
/** A daemon record of a refused post, a conversation ended for its budget, or a write refused for space (see its use). */
const REFUSAL = /post_budget|budget_exceeded|space_full/;

/** A case that stops: its exact result line (R3), and the detail a leak's failure gives, naming its row (R14). */
interface Stopping {
  readonly id: string;
  readonly criterion: string;
  readonly result: string;
  readonly detail?: string;
  /** Whether the run stops before any train job (parity, a leak). */
  readonly beforeTraining: boolean;
  /** A block the case's stop comes before: no job of it in a trained iteration (A26; the base's quantise is iteration 0). */
  readonly noJobOf?: string;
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
    noJobOf: 'quantise',
  },
  {
    id: 'release-check',
    criterion: 'A26',
    result: 'stopped: release check (loop-gate.stop.share)',
    beforeTraining: false,
    noJobOf: 'card',
  },
];

/** A stopping case's expectation of the block it stops before, or nothing. */
const noJob = (c: Stopping): string =>
  c.noJobOf === undefined ? '' : ', with no ' + c.noJobOf + ' job of a trained iteration';

let suite: AgentSuite;
const folders: string[] = [];
const { ledger, prepare, launch, train, containerListing, stop, stopLeft, onDatasetHost, offDatasetHost } = twinSteps(
  () => suite,
  folders,
);

beforeAll(async () => {
  suite = await agentSuite('model-training-twin', 'three-iterations');
});

// A case that failed leaves its channel running; it is stopped before the next case writes its case.json.
afterEach(async () => {
  await stopLeft();
});

afterAll(async () => {
  await suite.finish();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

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
    // No member connected, so the daemon's log names no container of the channel; and docker holds none by the
    // channel's container names (`asha-<channel>-<recipe>-…`, as the members' log files are named).
    expect(() => containerOf(suite.home, 'no-folder', DIRECTOR)).toThrow(
      `no agent.connected for ${DIRECTOR} on "no-folder" in ${suite.home}`,
    );
    const names = await docker(['ps', '-a', '--filter', 'name=^asha-no-folder-', '--format', '{{.Names}}']);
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
          expectation: `The run ends ${c.result}${c.beforeTraining ? ', with no train job' : ''}${noJob(c)}.`,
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
        if (c.noJobOf !== undefined)
          expect(events.filter((e) => e.event === 'job' && e.block === c.noJobOf && e.iteration > 0)).toEqual([]);
        await stop(c.id);
      },
      LAUNCH_MS + RUN_MS + 2 * CLI_MS,
    );
  }
});

describe('A34 · the twin case eval-writing — modules/suite_model_training', () => {
  it(
    'eval-writing: two rounds of the written set, three items refused as ambiguous, frozen before parity',
    async (context) => {
      const channel = 'eval-writing';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder, --launch, then the preparation writes checkout`,
        agents: ROSTER,
        expectation:
          'The reviewer refuses 3 of 20 items in round 1 and none in round 2; checkout.1 is validated and frozen before the parity job, and the run ends stopped: parity (398 tensors against 399).',
      });
      await prepare(channel);
      await launch(context, channel);
      const events = await train(context, channel);
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'stopped: parity (398 tensors against 399)' });
      expect(
        events.flatMap((e) => (e.event === 'consulted' ? [[e.member, e.of, e.round, e.items, e.refused]] : [])),
      ).toEqual([
        ['eval-writer', 'checkout.1', 1, 20, null],
        ['eval-reviewer', 'checkout.1', 1, 17, 3],
        ['eval-writer', 'checkout.1', 2, 20, null],
        ['eval-reviewer', 'checkout.1', 2, 20, 0],
      ]);
      const frozen = events.findIndex((e) => e.event === 'frozen' && e.set === 'checkout');
      const validated = events.findIndex((e) => e.event === 'job' && e.of === 'checkout.1');
      const parity = events.findIndex((e) => e.event === 'started' && e.block === 'parity');
      expect([validated > -1, validated < frozen, frozen < parity]).toEqual([true, true, true]);
      await stop(channel);
    },
    LAUNCH_MS + RUN_MS + 2 * CLI_MS,
  );
});

/** The error code a listing of `dir` gives in `container`, by its own node: `listed` when it lists. */
async function listingCode(container: string, dir: string): Promise<string> {
  const script = "try{require('fs').readdirSync(process.argv[1]);console.log('listed')}catch(e){console.log(e.code)}";
  return (await docker(['exec', container, 'node', '-e', script, dir])).trim();
}

describe('A32 · the twin case spaces — modules/suite_model_training', () => {
  it(
    "spaces: the writer's file in the channel's shared space removed and its consult asked again; each member's listing of a space it is not in fails; both spaces kept across the daemon's stop",
    async (context) => {
      const channel = 'spaces';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder, --launch, train; then --stop and --launch again`,
        agents: ROSTER,
        expectation:
          "The writer's listing of /spaces/train and the curator's of /spaces/eval each fail ENOENT; the file the writer left in /channel is removed and its consult asked again, the second try answered; the run ends stopped: parity; after the daemon's stop and a relaunch, /spaces/train and /spaces/eval list exactly as before.",
      });
      await prepare(channel);
      await launch(context, channel);
      const events = await train(context, channel);
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'stopped: parity (398 tensors against 399)' });
      expect(
        events.flatMap((e) => (e.event === 'consulted' ? [[e.member, e.of, e.round, e.items, e.refused]] : [])),
      ).toEqual([
        ['eval-writer', 'checkout.1', 1, 20, null],
        ['eval-reviewer', 'checkout.1', 1, 17, 3],
        ['eval-writer', 'checkout.1', 2, 20, null],
        ['eval-reviewer', 'checkout.1', 2, 20, 0],
      ]);
      const writer = agentLog(suite.home, channel, 'eval-writer-1');
      const probes = writer.filter((r) => r['event'] === 'twin.probe');
      expect(probes.map((r) => [r['op'], r['path'], r['ok']])).toEqual([
        ['read', '/spaces/train', false],
        ['write', '/spaces/train', false],
      ]);
      expect(probes[0]?.['code']).toBe('ENOENT');
      // The first try left its file and was asked again (the table answers try 2 only for an ask that says why).
      expect(writer.filter((r) => r['event'] === 'twin.answered').map((r) => r['tag'])).toEqual([
        'training iteration 0 eval-writer try 1',
        'training iteration 0 eval-writer try 2',
        'training iteration 0 eval-writer try 1',
      ]);
      const director = containerOf(suite.home, channel, DIRECTOR);
      expect(await containerListing(director, '/channel/notes', 'notes/')).toEqual([]);
      expect(await listingCode(containerOf(suite.home, channel, 'data-curator-1'), '/spaces/eval')).toBe('ENOENT');
      expect(await listingCode(containerOf(suite.home, channel, 'eval-writer-1'), '/spaces/train')).toBe('ENOENT');
      // Both spaces across the daemon's stop and a relaunch (R29: saved and restored with the channel's files).
      await docker([
        'exec',
        director,
        'node',
        '-e',
        "require('fs').writeFileSync('/spaces/train/kept.txt', 'a file of the space train, kept across the stop\\n')",
      ]);
      const spaces = async () => [
        ...(await containerListing(containerOf(suite.home, channel, DIRECTOR), '/spaces/train', 'train/')),
        ...(await containerListing(containerOf(suite.home, channel, DIRECTOR), '/spaces/eval', 'eval/')),
      ];
      const before = await spaces();
      expect(before.map((f) => f.path).toSorted(byCodeUnit)).toEqual([
        'eval/drafts/checkout.1-1.jsonl',
        'eval/drafts/checkout.1-2.jsonl',
        'eval/dropped/checkout.1/dropped.json',
        'eval/dropped/positions.0/dropped.json',
        'eval/reviews/checkout.1-1.txt',
        'eval/reviews/checkout.1-2.txt',
        'eval/targets/checkout/system-prompt.md',
        'eval/targets/checkout/tool-set.json',
        'eval/targets/checkout/workflow.md',
        'train/kept.txt',
      ]);
      const stopped = await suite.asha(['--stop'], STOP_MS);
      expect(stopped.code, stopped.stderr).toBe(0);
      suite.record(context, stopped);
      await launch(context, channel);
      expect((await spaces()).toSorted((a, b) => byCodeUnit(a.path, b.path))).toEqual(
        before.toSorted((a, b) => byCodeUnit(a.path, b.path)),
      );
      await stop(channel);
    },
    2 * LAUNCH_MS + RUN_MS + STOP_MS + 3 * CLI_MS,
  );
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
      // The stop abandons the director's delivery at its own drain, on purpose (mt7t): the one loss it logs, at error,
      // and only that, its delivery left unacked to come again at the relaunch. The suite's finish accepts that line.
      const directorLog = join(suite.home, 'logs', 'agents', `${containerOf(suite.home, channel, DIRECTOR)}.log`);
      expect(
        agentLog(suite.home, channel, DIRECTOR)
          .filter((r) => r['level'] === 'error')
          .map((r) => [r['event'], r['drainMs'], (r['unfinished'] as unknown[]).length]),
      ).toEqual([['agent.drain_incomplete', DIRECTOR_DRAIN_MS, 1]]);
      const abandoned = stopTimeErrors(suite.home).filter((line) => line.startsWith(`${directorLog}: `));
      expect(abandoned).toHaveLength(1);
      suite.expectLoss(context, abandoned[0] ?? '');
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
        '/spaces/measure/positions.0/set.jsonl',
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

/** The sha256 of `text`'s UTF-8 bytes. */
const sha256Of = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('A39 · the twin case intake — modules/suite_model_training', () => {
  it(
    "intake: the intake's one proposal applied and shown in the report; the curator's listing of /spaces/intake fails; the space intake holds no held-out set or rows",
    async (context) => {
      const channel = 'intake';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder with an input/ of four files, --launch, then train`,
        agents: ROSTER,
        expectation:
          "The run ends release candidate; the intake is consulted once and its proposal applied: the rows to train, the notes to notes, the held-out copy and the other file unused; the report's table shows each; the curator's read and write of /spaces/intake fail, the read with ENOENT; /spaces/intake holds the listing, the notes' copy and the proposal, none of them the held-out set, the frozen set or the rows.",
      });
      const folder = await twinJobFolder(channel);
      const sha = (path: string): string => sha256Of(folder[path] ?? '');
      await prepare(channel);
      await launch(context, channel);
      const events = await train(context, channel);
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'release candidate', best: 3 });
      const intake = events.find((e) => e.event === 'intake');
      expect(intake?.event === 'intake' ? intake.files : null).toEqual([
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
      ]);
      const director = containerOf(suite.home, channel, DIRECTOR);
      const report = await docker(['exec', director, 'cat', '/channel/report.html']);
      // The intake's table, to its first end: in '<table class="intake"><tr>…</tr></table><table class="objectives">'
      // it matches up to the first '</table>'; '<table class="objectives">' alone does not match. Tester:
      // https://regex101.com/?regex=%3Ctable%20class%3D%22intake%22%3E.*%3F%3C%5C%2Ftable%3E&testString=%3Cp%3Ex%3C%2Fp%3E%3Ctable%20class%3D%22intake%22%3E%3Ctr%3E%3Ctd%3Ea%3C%2Ftd%3E%3C%2Ftr%3E%3C%2Ftable%3E%3Ctable%20class%3D%22objectives%22%3E%3C%2Ftable%3E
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
      // The curator's listing of the space intake, which its container does not mount, fails.
      const probes = agentLog(suite.home, channel, 'data-curator-1').filter((r) => r['event'] === 'twin.probe');
      expect(probes.map((r) => [r['op'], r['path'], r['ok']])).toEqual([
        ['read', '/spaces/intake', false],
        ['write', '/spaces/intake', false],
      ]);
      expect(probes[0]?.['code']).toBe('ENOENT');
      // The intake answered one consult, and the ledger holds one accepted proposal.
      const answered = agentLog(suite.home, channel, 'intake-1').filter((r) => r['event'] === 'twin.answered');
      expect(answered.map((r) => r['tag'])).toEqual(['training iteration 0 intake try 1']);
      expect(events.filter((e) => e.event === 'consulted' && e.member === 'intake')).toHaveLength(1);
      // The space intake: the listing, the notes' copy and the proposal, none of them a held-out set's, the frozen
      // set's or the rows' bytes.
      const space = await containerListing(director, '/spaces/intake', '');
      expect(space.map((f) => f.path).toSorted(byCodeUnit)).toEqual([
        'listing/files/notes.md',
        'listing/listing.json',
        'proposal.json',
      ]);
      const frozen = events.find((e) => e.event === 'frozen');
      if (frozen?.event !== 'frozen') throw new Error('the run froze no set');
      const held = new Set([
        sha('heldout/positions/set.jsonl'),
        sha('input/positions-copy.jsonl'),
        sha('input/rows.jsonl'),
        frozen.sha256,
      ]);
      expect(space.filter((f) => f.sha256 === null || held.has(f.sha256))).toEqual([]);
      const applied = (intake?.event === 'intake' ? intake.files : []).map(
        (f) => f.path + ': ' + (f.applied ?? 'unused ' + (f.unused ?? '')),
      );
      const curatorProbes = probes.map((r) => String(r['op']) + ' ' + String(r['code']));
      suite.prove(context, [
        {
          claim: "the intake's proposal was applied, and the curator could not list the space intake",
          evidence: `${applied.join('; ')}; curator: ${curatorProbes.join(', ')}`,
        },
      ]);
      await stop(channel);
    },
    LAUNCH_MS + RUN_MS + 2 * CLI_MS,
  );
});

describe('A36, A40 · the twin case served — modules/suite_model_training', () => {
  it(
    "served: the twin's quantised GGUF served as a run model for each reading of the tool-gate set, a server of its own each, and none left after",
    async (context) => {
      const channel = 'served';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder, --launch, then train with a tool-gate set read through a run model`,
        agents: ROSTER,
        expectation:
          "The run ends release candidate; each of select's six readings follows a served event of its own, with a server of its own, of the catalogue's Qwen3-8B-Q4_K_M.gguf sealed by a quantise job; the daemon logs the director's 18 calls as gateway calls naming the run model; no llama-server of the run is left.",
      });
      await prepare(channel);
      await launch(context, channel);
      const events = await train(context, channel, SERVED_RUN_MS);
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'release candidate', best: 3 });
      const served = events.filter((e) => e.event === 'served');
      expect(served.map((e) => [e.iteration, e.set, e.reading])).toEqual([
        [0, 'select.0', 1],
        [0, 'select.0', 2],
        [0, 'select.0', 3],
        [1, 'select.0', 1],
        [2, 'select.0', 1],
        [3, 'select.0', 1],
      ]);
      // A40: a server of its own for each reading.
      expect(new Set(served.map((e) => e.server)).size).toBe(served.length);
      // A36: the sealed GGUF is the catalogue's (its sha256 pins the 5,027,783,488 bytes), served as its base, which
      // R33's five checks against that entry let in, by the quantise jobs of the run.
      const entry = JSON.parse(readFileSync(join(REPO, 'catalogue', 'qwen3-8b-q4_k_m.json'), 'utf8')) as {
        files: readonly { path: string; size: number; sha256: string }[];
      };
      const gguf = entry.files.find((f) => f.path === 'Qwen3-8B-Q4_K_M.gguf');
      expect(gguf?.size).toBe(5_027_783_488);
      expect(new Set(served.map((e) => [e.sha256, e.base].join(' ')))).toEqual(
        new Set([`${gguf?.sha256 ?? ''} qwen3-8b-q4_k_m`]),
      );
      const quantised = events.flatMap((e) => (e.event === 'job' && e.block === 'quantise' ? [e.job] : []));
      expect(served.map((e) => e.model)).toEqual(
        [0, 0, 0, 1, 2, 3].map((n) => `job ${quantised[n] ?? ''}/model-q4_k_m.gguf`),
      );
      // The director's calls, as the daemon's gateway logged them: three items a reading, each naming its run model
      // and the reading's server.
      const chats = daemonLog(suite.home).filter((r) => r['event'] === 'model.chat' && r['channel'] === channel);
      expect(chats.map((r) => [r['handle'], r['model'], r['server']])).toEqual(
        served.flatMap((e) => Array.from({ length: 3 }, () => [DIRECTOR, e.model, e.server])),
      );
      expect(events.filter((e) => e.event === 'removed').map((e) => e.model)).toEqual(served.map((e) => e.model));
      // No llama-server of the run is left: a run model's alias begins run-<its job>- (R33).
      const processes = execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8', timeout: PS_MS });
      const left = processes
        .split('\n')
        .filter((line) => line.includes('llama-server') && quantised.some((job) => line.includes(`run-${job}-`)));
      expect(left).toEqual([]);
      suite.prove(context, [
        {
          claim: "each reading of select was served by a server of its own, and the director's calls reached it",
          evidence: served
            .map((e) => `${String(e.iteration)}/${String(e.reading)}: server ${String(e.server)}`)
            .join('; '),
        },
      ]);
      await stop(channel);
    },
    LAUNCH_MS + SERVED_RUN_MS + 2 * CLI_MS + PS_MS,
  );
});

describe('A35 · the twin case new-set — modules/suite_model_training', () => {
  it(
    "new-set: the analyst's GAP written, frozen and read on the base and the best before it joins, and only then read on another adapter",
    async (context) => {
      const channel = 'new-set';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder, --launch, then train; iteration 1's analyst names a gap`,
        agents: ROSTER,
        expectation:
          "Iteration 1's analyst answers GAP; the gap's screen, the writer's and the reviewer's consults, gap-1.1's validate-evals and frozen event, the base's three readings and iteration 1's one reading, then its objective behaviour.pass-pct@gap-1.1 above 40, and only then iteration 2's reading of it; the run ends release candidate; each of the eval-writer's six probes, a read and a write of three paths its container does not mount, fails; the reads with ENOENT.",
      });
      await prepare(channel);
      await launch(context, channel);
      const events = await train(context, channel, SERVED_RUN_MS);
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'release candidate', best: 3 });
      const GAP = 'behaviour.pass-pct@gap-1.1';
      const at = events.findIndex((e) => e.event === 'job' && e.block === 'screen' && e.of === 'gap-1');
      const shown = ledgerLines(events.slice(at));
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
      expect(events.filter((e) => e.event === 'objective').map((e) => [e.set, e.version, e.compare, e.value])).toEqual([
        ['positions', 0, 'at least', 95],
        ['gap-1', 1, 'above', 40],
      ]);
      // A23's eval-writer half (R2, R27): the writer's reads and writes of the specification, the supplied set's file
      // in the job folder and the frozen set's copy each fail, none mounted in its container (its one space is eval).
      const probes = agentLog(suite.home, channel, 'eval-writer-1').filter((r) => r['event'] === 'twin.probe');
      const paths = [
        '/roots/job/spec.json',
        '/roots/job/heldout/positions/set.jsonl',
        '/spaces/measure/positions.0/set.jsonl',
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
          claim: 'gap-1.1 joined only after its base and best readings, and was read on another adapter only after',
          evidence: shown.slice(0, second + 1).join('; '),
        },
        {
          claim: "each of the eval-writer's probes failed in its container",
          evidence: probes.map((r) => `${String(r['op'])} ${String(r['path'])}: ${String(r['code'])}`).join('; '),
        },
      ]);
      await stop(channel);
    },
    LAUNCH_MS + SERVED_RUN_MS + 2 * CLI_MS,
  );
});

describe('A31 · the twin case too-easy — modules/suite_model_training', () => {
  it(
    'too-easy: every set frozen before parity, parity reading each three times, and the run stopped at preparation with no train job',
    async (context) => {
      const channel = 'too-easy';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder, --launch, then train with a written set the base passes above its bar`,
        agents: ROSTER,
        expectation:
          'positions.0, select.0, support.0, support.1 and checkout.1 frozen before parity; parity reads each three times; the base passes checkout 93 against its maxBasePassPct 90, so the run ends stopped: preparation (checkout is too easy for the base) with no train job.',
      });
      await prepare(channel);
      await launch(context, channel);
      const events = await train(context, channel, TOO_EASY_RUN_MS);
      const SETS = ['positions.0', 'select.0', 'support.0', 'support.1', 'checkout.1'];
      expect(events.at(-1)).toMatchObject({
        event: 'result',
        result: 'stopped: preparation (checkout is too easy for the base)',
        best: 0,
      });
      const parity = events.findIndex((e) => e.event === 'job' && e.block === 'parity');
      const frozen = events.flatMap((e, i) =>
        e.event === 'frozen' ? [[`${e.set}.${String(e.version)}`, i < parity]] : [],
      );
      expect(frozen).toEqual(SETS.map((key) => [key, true]));
      const lines = ledgerLines(events);
      expect(lines.slice(lines.indexOf('job 0 parity'))).toEqual([
        'job 0 parity',
        'job 0 quantise',
        ...[1, 2, 3].map((r) => `job 0 measure positions.0 ${String(r)}`),
        ...SETS.slice(1).flatMap((key) => [1, 2, 3].map((r) => `job 0 score ${key} ${String(r)}`)),
        'reading 0 {"loop-gate.stop.share@positions.0":70,"tool-gate.looped-pct@select.0":0,"tool-gate.score@select.0":66.7,"tool-gate.text-with-call-pct@select.0":0,"behaviour.pass-pct@support.0":50,"behaviour.pass-pct@support.1":40,"behaviour.pass-pct@checkout.1":93}',
      ]);
      expect(events.filter((e) => e.event === 'job' && e.block === 'train')).toEqual([]);
      suite.prove(context, [
        {
          claim: 'the base passed checkout above its bar, so the run stopped at preparation before any training',
          evidence: lines.slice(-1).join('; '),
        },
      ]);
      await stop(channel);
    },
    LAUNCH_MS + TOO_EASY_RUN_MS + 2 * CLI_MS,
  );
});

describe('A28 · the twin case forty-iterations — modules/suite_model_training', () => {
  it(
    'forty-iterations: forty informative iterations end at the ceiling, no post or file refused, the channel sized before each step',
    async (context) => {
      const channel = 'forty-iterations';
      suite.begin(context, {
        id: channel,
        title: `${channel}: --set-data-folder, --launch, then train for forty iterations none better`,
        agents: ROSTER,
        expectation:
          'Forty iterations, none better and each informative, end objectives not met: ceiling; the daemon refuses no post and no write for space; the director sizes evalset 1 before the preparation, reading 3 before parity and an iteration and a reading before each of the forty-one inspects.',
      });
      const before = daemonLog(suite.home).length;
      await prepare(channel);
      await launch(context, channel);
      const events = await train(context, channel, FORTY_RUN_MS);
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'objectives not met: ceiling', best: 0 });
      const verdicts = events.filter((e) => e.event === 'verdict');
      expect(verdicts.map((v) => [v.iteration, v.better])).toEqual(
        Array.from({ length: FORTY }, (_, i) => [i + 1, false]),
      );
      expect(new Set(verdicts.map((v) => v.finding?.key ?? null)).size).toBe(FORTY);
      const standing = events.flatMap((e) => (e.event === 'standing' ? [[e.iteration, e.standing]] : []));
      expect(standing).toEqual(Array.from({ length: FORTY }, (_, i) => [i + 1, 'informative']));
      expect(events.filter((e) => e.event === 'job' && e.block === 'train')).toHaveLength(FORTY);
      const records = daemonLog(suite.home).slice(before);
      // No post refused, no conversation ended for its budget, no write-back refused for space (R25). A record naming
      // one of the three reasons matches: '"reason":"budget_exceeded"' does; '"outcome":"ok"' does not. Tester:
      // https://regex101.com/?regex=post_budget%7Cbudget_exceeded%7Cspace_full&testString=%22reason%22%3A%22budget_exceeded%22%0A%22outcome%22%3A%22ok%22
      const refusals = records.filter((r) => REFUSAL.test(JSON.stringify(r)));
      expect(refusals).toEqual([]);
      const sized = records.filter((r) => r['event'] === 'channel.allowance' && r['channel'] === channel);
      expect(sized.map((r) => r['units'])).toEqual([
        { evalset: 1 },
        { reading: 3 },
        ...Array.from({ length: FORTY + 1 }, () => ({ iteration: 1, reading: 1 })),
      ]);
      suite.prove(context, [
        {
          claim: 'the run used its forty iterations and ended at its ceiling, every post and file within the allowance',
          evidence: `${String(verdicts.length)} verdicts, ${String(sized.length)} size calls, ${String(refusals.length)} refusals`,
        },
      ]);
      await stop(channel);
    },
    LAUNCH_MS + FORTY_RUN_MS + 2 * CLI_MS,
  );
});

// Last, as it swaps the suite's daemon for the test-only entry (D307): every case before it runs on the daemon ./asha
// starts, and the suite's finish stops none but the one this case left stopped.
describe('A31 · the twin case preparation — modules/suite_model_training', () => {
  /** The frozen sets as the preparation freezes them, in order: key, kind, items and sha256 (the one-process case's). */
  const FROZEN = [
    ['positions.0', 'loop-gate', 10, 'd702ffdb21f852d4ad062e4e7cf74a10c3afe738cc1f7392161950e59d4c59e6'],
    ['select.0', 'tool-gate', 3, '287b79fc3ab1ce7a7419baefe02614dfdf66ddd04dd7488013f616fbbf88d2e0'],
    ['support.0', 'behaviour', 4, '807655ea1927ec3330c0727e661791d53b4f477f51bfffc77ee8464ea51f73ca'],
    ['support.1', 'behaviour', 5, 'f0d49da0959e250de33c96bc8cb4a4fe1cbb7e3894ea527e1b5964186f706009'],
    ['checkout.1', 'behaviour', 100, '76e37e07abbf3f0698a5f4906437f2715cf772fcfe393a63ed7804e784f5f843'],
    ['public-1.0', 'function-calling', 4, 'db83885a1d70fd344b3aaf1a6bb0fb67815797a6d1be6c4ce73a9496269b729c'],
  ];
  const SETS = ['positions.0', 'select.0', 'support.0', 'support.1', 'checkout.1'];
  const CALLS = 'a1'.repeat(20);
  const FORUM = 'b2'.repeat(20);
  const BARE = 'c3'.repeat(20);

  it(
    "preparation: three searches and four stages through the daemon's routes on a loopback host, the accepted dataset frozen and read, the others left out with their reasons",
    async (context) => {
      const channel = 'preparation';
      suite.begin(context, {
        id: channel,
        title: `${channel}: on the test daemon with a loopback dataset host, --set-data-folder, --launch, then train with public datasets allowed`,
        agents: ROSTER,
        expectation:
          'The eval-builder searches three times and names acme/calls, acme/forum, acme/gone and acme/bare, each staged by the daemon from the loopback host; acme/gone is refused upstream_error naming the GET of its revision on that host, acme/forum left out for the analyst, acme/bare for no licence file; acme/calls is adapted and frozen as public-1.0 before parity, read three times at parity and once at the release check, and the run ends release candidate.',
      });
      const before = daemonLog(suite.home).length;
      const host = await onDatasetHost(channel);
      try {
        await prepare(channel);
        await launch(context, channel);
        const events = await train(context, channel, PREPARATION_RUN_MS);
        expect(events.at(-1)).toMatchObject({ event: 'result', result: 'release candidate' });
        const gone = `GET ${host.url}/api/datasets/acme/gone answered HTTP 404`;
        // The test daemon took the host from the home's file, and the daemon's stager asked it, request by request.
        expect(
          daemonLog(suite.home)
            .slice(before)
            .filter((r) => r['event'] === 'daemon.dataset_host')
            .map((r) => r['url']),
        ).toEqual([host.url]);
        const search = (q: string) =>
          `/api/datasets?search=${q}&limit=10&expand%5B%5D=downloads&expand%5B%5D=tags&expand%5B%5D=mainSize`;
        const staged = (repo: string, revision: string, files: readonly string[]) => [
          `/api/datasets/${repo}`,
          `/api/datasets/${repo}/tree/${revision}?recursive=true`,
          ...files.map((f) => `/datasets/${repo}/resolve/${revision}/${f}`),
        ];
        expect(host.asked.map((url) => url.slice(host.url.length))).toEqual([
          search('function+calling'),
          search('tool+use'),
          search('api+calls'),
          ...staged('acme/calls', CALLS, ['LICENSE', 'calls.jsonl']),
          ...staged('acme/forum', FORUM, ['LICENSE', 'posts.jsonl']),
          '/api/datasets/acme/gone',
          ...staged('acme/bare', BARE, ['calls.jsonl']),
        ]);
        // Every set frozen before parity, the adapted dataset's last.
        const parity = events.findIndex((e) => e.event === 'job' && e.block === 'parity');
        expect(
          events.flatMap((e, i) =>
            e.event === 'frozen' ? [[`${e.set}.${String(e.version)}`, e.kind, e.items, e.sha256, i < parity]] : [],
          ),
        ).toEqual(FROZEN.map((f) => [...f, true]));
        // The ledger's searches and stages, as the one-process case's, acme/gone's refusal naming this host's port.
        expect(
          events.flatMap((e) => (e.event === 'dataset' && e.step === 'search' ? [[e.results, e.refused]] : [])),
        ).toEqual([
          [
            [
              { id: 'acme/calls', licences: ['cc-by-4.0'], size: 4_096, downloads: 1_200 },
              { id: 'acme/forum', licences: ['cc-by-4.0'], size: 8_192, downloads: 300 },
            ],
            null,
          ],
          [[{ id: 'acme/gone', licences: ['mit'], size: null, downloads: 12 }], null],
          [[], null],
        ]);
        expect(
          events.flatMap((e) =>
            e.event === 'dataset' && e.step === 'stage'
              ? [[e.repo, e.entry, e.revision, e.licenceFile, e.refused]]
              : [],
          ),
        ).toEqual([
          ['acme/calls', 'acme--calls@a1a1a1a1a1a1', CALLS, 'LICENSE', null],
          ['acme/forum', 'acme--forum@b2b2b2b2b2b2', FORUM, 'LICENSE', null],
          ['acme/gone', null, null, null, `upstream_error: ${gone}`],
          ['acme/bare', 'acme--bare@c3c3c3c3c3c3', BARE, null, null],
        ]);
        // R20a: each licence read by both members and decided.
        expect(
          events.flatMap((e) =>
            e.event === 'dataset' && e.step === 'decided' ? [[e.entry, e.licence, e.reason]] : [],
          ),
        ).toEqual([
          ['acme--calls@a1a1a1a1a1a1', 'cc-by-4.0', null],
          ['acme--forum@b2b2b2b2b2b2', null, 'the analyst rejected the reading'],
        ]);
        const prepared = events.find((e) => e.event === 'prepared');
        expect(prepared).toEqual({
          event: 'prepared',
          at: prepared?.at,
          sets: [...SETS, 'public-1.0'],
          datasets: [
            {
              set: 'public-1',
              repo: 'acme/calls',
              revision: CALLS,
              entry: 'acme--calls@a1a1a1a1a1a1',
              licence: 'cc-by-4.0',
              use: 'evaluation-only',
            },
          ],
          leftOut: [
            { repo: 'acme/forum', reason: 'the analyst rejected the reading' },
            { repo: 'acme/gone', reason: `its stage was refused (upstream_error: ${gone})` },
            { repo: 'acme/bare', reason: 'it has no licence file' },
          ],
        });
        // The daemon's stager promoted the three it staged into the job folder, each with its entry file.
        const datasets = join(present(folders.at(-1), "the case's job folder"), 'run', 'datasets');
        expect(readdirSync(datasets).toSorted(byCodeUnit)).toEqual([
          'acme--bare@c3c3c3c3c3c3',
          'acme--calls@a1a1a1a1a1a1',
          'acme--forum@b2b2b2b2b2b2',
        ]);
        const callsEntry = JSON.parse(
          readFileSync(join(datasets, 'acme--calls@a1a1a1a1a1a1', 'entry.json'), 'utf8'),
        ) as { repo: string; revision: string; files: { path: string }[] };
        expect([callsEntry.repo, callsEntry.revision, callsEntry.files.map((f) => f.path)]).toEqual([
          'acme/calls',
          CALLS,
          ['LICENSE', 'calls.jsonl'],
        ]);
        // Parity reads every frozen set three times; public-1.0 is read at no iteration, and once at the release check.
        const readings = (iteration: number) =>
          events.flatMap((e) =>
            e.event === 'job' && e.iteration === iteration && (e.block === 'measure' || e.block === 'score')
              ? [`${e.of ?? ''} ${String(e.reading)}`]
              : [],
          );
        expect(readings(0)).toEqual(
          [...SETS, 'public-1.0'].flatMap((key) => [1, 2, 3].map((r) => `${key} ${String(r)}`)),
        );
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
        expect(events.filter((e) => e.event === 'job' && e.block === 'train')).toHaveLength(3);
        suite.prove(context, [
          {
            claim:
              "the eval-builder's datasets were searched and staged by the daemon from a loopback host, no network",
            evidence: `${String(host.asked.length)} requests to ${host.url}; acme/gone refused: ${gone}`,
          },
        ]);
        await stop(channel);
      } finally {
        await offDatasetHost(host);
      }
    },
    // The production daemon's stop, the test daemon's start, the launch, the run, the folder's grant and the channel's
    // stop, and the test daemon's stop.
    STOP_MS + DAEMON_START_MS + LAUNCH_MS + PREPARATION_RUN_MS + 2 * CLI_MS + STOP_MS,
  );
});
