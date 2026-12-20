// The model training twin's steps through ./asha, shared by its suite (tests/agents/model-training-twin.test.ts) and
// A40's studio half (tests/studio/model-training-determinism.test.ts): a case made the twin's and its job folder
// granted, the team launched, the user's message sent and the director's ledger read, a container's files listed, and
// the case's channel stopped once its shared space is seen clean (docs/plans/archive/model-training-team.md, its build notes
// "Tests and the twin"; A23, R17, R21); and, for a case with a dataset host (A31's `preparation`, D307), the suite's
// daemon swapped for the test-only entry (tests/agents/disk-reading-daemon.ts) asking that host on the loopback.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect } from 'vitest';

import { parseLedger } from '../../images/model-training-director/src/ledger.js';
import { pythonWorkDir } from '../../src/daemon/python/server.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  DATASET_HOST_FILE,
  DATASET_HOSTS,
  serveDatasetHost,
  writeDatasetHost,
  type ServedDatasetHost,
} from '../helpers/dataset-host.js';
import { leaksOf, ledgerNotYetWritten, twinJobFolder, type Listed } from '../helpers/model-training-twin-run.js';
import { startDiskReadingDaemon } from './disk-reading-daemon-start.js';
import { docker } from './persistence-support.js';
import { STOP_MS } from './suite-bounds.js';
import { containerOf, type AgentSuite } from './support.js';

export const TEAM = 'suite_model_training';
export const DIRECTOR = 'director-1';
/** A launch's bound, as the other suites': twelve members, and a cold one serves the model. */
export const LAUNCH_MS = 900_000;
/** A CLI call that starts nothing (`--set-data-folder`, `--stop`). */
export const CLI_MS = 60_000;
/**
 * The run, from the first message to the result line: 53 twin jobs and 13 consults, each a delivery of seconds, and
 * every job's start, bundle check and seal; twice the run's one-process count of deliveries at 15 s each.
 */
export const RUN_MS = 1_800_000;
/**
 * The served case's run: RUN_MS and, for each of its six readings of select, a serve of the 4.7 GiB GGUF, its three
 * calls and its removal, at most 120 s each (no time of it yet observed: resized to 2 to 3 times the first studio run).
 */
export const SERVED_RUN_MS = RUN_MS + 6 * 120_000;
/**
 * The too-easy case's run (A31): RUN_MS and its twelve served readings at parity — select (3 items), support.0 (4),
 * support.1 (5) and checkout.1 (100), three each — each a serve and a removal at most 120 s, as SERVED_RUN_MS's, and
 * each of its 336 calls at most 10 s (no time of it yet observed: resized to 2 to 3 times the first studio run).
 */
export const TOO_EASY_RUN_MS = RUN_MS + 12 * 120_000 + 3 * (3 + 4 + 5 + 100) * 10_000;
/**
 * The forty-iterations case's run (A28): RUN_MS's measure, 15 s a delivery, for each of its 459 deliveries in one process
 * (tests/unit/model-training-twin-run.test.ts, 2026-11-30: 254 jobs and 121 consults, against three-iterations' 53
 * deliveries), 6,885,000 ms expected, about twice that and rounded up to the hour: 4 h. No time of it yet observed on the
 * studio; resized to 2 to 3 times the first run's there.
 */
export const FORTY_RUN_MS = 14_400_000;
/**
 * The preparation case's run (A31, D307), each part an upper bound as RUN_MS's and TOO_EASY_RUN_MS's are: its 92
 * deliveries in one process (tests/unit/model-training-twin-run.test.ts, 2026-11-30: 65 jobs and 27 consults) at 15 s
 * each, doubled as RUN_MS's, 2,760,000 ms; its 20 served readings (parity's three of select, support.0, support.1,
 * checkout.1 and public-1.0, and the release check's one of each) at 120 s, 2,400,000 ms; their 464 calls at 10 s,
 * 4,640,000 ms; and its four stages from the loopback host, each a revision, a listing and at most two files of under
 * 200 bytes, at 60 s, 240,000 ms: 10,040,000 ms. No time of it yet observed on the studio; resized to 2 to 3 times the
 * first run's there.
 */
export const PREPARATION_RUN_MS = 2 * 92 * 15_000 + 20 * 120_000 + 464 * 10_000 + 4 * 60_000;
/** The members, as the roster prints them at the launch. */
export const ROSTER = [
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

type Context = Parameters<AgentSuite['send']>[0];
type Ledger = ReturnType<typeof parseLedger>;

/** The twin's steps, each a case's (see the functions below). */
export interface TwinSteps {
  readonly ledger: (channel: string) => Promise<Ledger>;
  readonly prepare: (caseId: string) => Promise<void>;
  readonly launch: (context: Context, channel: string) => Promise<void>;
  readonly train: (context: Context, channel: string, timeoutMs?: number) => Promise<Ledger>;
  readonly containerListing: (container: string, dir: string, prefix: string) => Promise<Listed[]>;
  readonly stop: (channel: string) => Promise<void>;
  readonly stopLeft: () => Promise<void>;
  readonly onDatasetHost: (caseId: string) => Promise<ServedDatasetHost>;
  readonly offDatasetHost: (host: ServedDatasetHost) => Promise<void>;
}

/** The twin's steps over the suite `suiteOf()` answers once its `beforeAll` has made it; job folders kept in `folders`. */
export function twinSteps(suiteOf: () => AgentSuite, folders: string[]): TwinSteps {
  /** The channels launched and not yet stopped. */
  const launched = new Set<string>();
  /** The director's ledger on `channel`, read from its running container (R17). */
  async function ledger(channel: string): Promise<Ledger> {
    const container = containerOf(suiteOf().home, channel, DIRECTOR);
    try {
      return parseLedger(await docker(['exec', container, 'cat', '/channel/ledger.jsonl']));
    } catch (error) {
      // No line written yet: an empty ledger, which a poll waits on; any other failure stands.
      if (error instanceof Error && ledgerNotYetWritten(error.message)) return parseLedger('');
      throw error;
    }
  }

  /**
   * Makes `caseId` the case the twin's blocks answer (blocks.py reads <work>/case.json; Answered 61) and grants its own
   * job folder as the team's data folder (R21): outside the home and every coding folder, as the roots rules want.
   */
  async function prepare(caseId: string): Promise<void> {
    const suite = suiteOf();
    // Its real path: the grant refuses a path reached through a link, and macOS's tmpdir is under /var -> /private/var.
    const jobFolder = realpathSync(mkdtempSync(join(tmpdir(), `asha-twin-${caseId}-`)));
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
  async function launch(context: Context, channel: string): Promise<void> {
    launched.add(channel);
    const run = await suiteOf().send(context, ['--launch', `team=${TEAM}`, `channel=${channel}`], LAUNCH_MS);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout.trim().split('\n').toSorted(byCodeUnit)).toEqual(ROSTER.toSorted(byCodeUnit));
  }

  /** Sends the user's message and reads the ledger once the director has answered with its result line. */
  async function train(context: Context, channel: string, timeoutMs = RUN_MS): Promise<Ledger> {
    const run = await suiteOf().send(
      context,
      [`channel=${channel}`, `to=${DIRECTOR}`, 'user=alice', 'message=train the twin'],
      timeoutMs,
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

  /**
   * The director's ledger as its text, which `leaksOf` reads for Answered 57's sanctioned copies; null when no line is
   * written yet. Any other failure of the read stands.
   */
  async function ledgerText(director: string): Promise<string | null> {
    try {
      return await docker(['exec', director, 'cat', '/channel/ledger.jsonl']);
    } catch (error) {
      if (error instanceof Error && ledgerNotYetWritten(error.message)) return null;
      throw error;
    }
  }

  /**
   * Stops the case's channel, so the next case's team is the only one up, once its shared space is seen clean (A23):
   * every file of the channel against every file of a space, but for Answered 57's sanctioned copy of a gap's line, as
   * the one-process runner checks it (`leaksOf`).
   */
  async function stop(channel: string): Promise<void> {
    launched.delete(channel);
    const suite = suiteOf();
    const director = containerOf(suite.home, channel, DIRECTOR);
    const channelFiles = await containerListing(director, '/channel', '');
    const spaceFiles = await containerListing(director, '/spaces', 'spaces/');
    expect(leaksOf(channelFiles, spaceFiles, await ledgerText(director))).toEqual([]);
    const stopped = await suite.asha(['--stop', `channel=${channel}`], CLI_MS);
    expect(stopped.code, stopped.stderr).toBe(0);
  }

  /**
   * Stops every channel a case launched and did not stop itself, as a failed case leaves it: its director would go on
   * starting jobs, which the twin answers by the next case's case.json (the run of 2026-11-30: resume's jobs counted as
   * members-cannot-write's). No leak check here; the case has failed already.
   */
  async function stopLeft(): Promise<void> {
    for (const channel of [...launched]) {
      launched.delete(channel);
      const stopped = await suiteOf().asha(['--stop', `channel=${channel}`], CLI_MS);
      expect(stopped.code, stopped.stderr).toBe(0);
    }
  }

  /**
   * Runs the rest of the suite on the test-only daemon asking `caseId`'s dataset host (DATASET_HOSTS) on the loopback
   * (D307): the suite's daemon stopped, the host served at a port the OS chose and named in the home's
   * dataset-host.json, then tests/agents/disk-reading-daemon.ts started on the home, which reads that file at its
   * start. Returns the served host, whose `url` a refusal's GET names and whose `asked` lists each request.
   */
  async function onDatasetHost(caseId: string): Promise<ServedDatasetHost> {
    const table = DATASET_HOSTS[caseId];
    if (table === undefined) throw new Error(`twin suite: the case ${caseId} has no dataset host in DATASET_HOSTS`);
    const suite = suiteOf();
    const stopped = await suite.asha(['--stop'], STOP_MS);
    expect(stopped.code, stopped.stderr).toBe(0);
    const host = await serveDatasetHost(table);
    writeDatasetHost(suite.home, host.url);
    await startDiskReadingDaemon(suite.home);
    return host;
  }

  /**
   * Stops the test-only daemon `onDatasetHost` started, removes the home's dataset-host.json, so no later daemon of
   * the home asks the host, and closes the host.
   */
  async function offDatasetHost(host: ServedDatasetHost): Promise<void> {
    const suite = suiteOf();
    try {
      const stopped = await suite.asha(['--stop'], STOP_MS);
      expect(stopped.code, stopped.stderr).toBe(0);
    } finally {
      rmSync(join(suite.home, DATASET_HOST_FILE), { force: true });
      await host.close();
    }
  }

  return { ledger, prepare, launch, train, containerListing, stop, stopLeft, onDatasetHost, offDatasetHost };
}
