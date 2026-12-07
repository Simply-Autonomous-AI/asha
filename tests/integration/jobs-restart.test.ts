// A18 (docs/plans/archive/resource-scheduler.md R26, R28), its three cases on the real composed daemon. (1) A daemon started
// over a home whose job record an earlier daemon left `running` sets it `interrupted`, and stops the process that has
// the record's pid, its start time and arguments naming `--job <id>`, read by the real `ps`, signalled for real; a
// stand-in with the same arguments and another pid is left alone (the stand-ins are real processes of this Node, idle
// until signalled). (2) A daemon stopped with two jobs it launched running leaves both `interrupted` and no job process
// within 15,000 ms. (3) With a job running and no agent, the lifetime check finds the daemon busy; once the job has
// ended it stops idle. Cases 2 and 3 run jobs through an agent's `POST /agent/v1/jobs`, each a real process of a host
// bundle this test builds and signs ad hoc as an install does, so the daemon's `codesign` check passes unchanged.

import { spawn, type ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { AgentTelemetry, HarnessClient, serveAgent } from '../../src/agent-sdk/index.js';
import type { ContainerSpec } from '../../src/daemon/container-runtime/index.js';
import { removeStagedTree } from '../../src/daemon/images/index.js';
import { parseJobRecord, type JobRecord } from '../../src/daemon/jobs/record.js';
import type { LifetimeOptions } from '../../src/daemon/lifetime.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import {
  homebrewPrefixOf,
  hostBundleOf,
  kegOfVenv,
  realDir,
  renderEntitlements,
  writeAndSignBundle,
} from '../../src/daemon/python/bundle.js';
import { pythonWorkDir } from '../../src/daemon/python/server.js';
import { HOST_PYTHONS, createVenvWithLock } from '../../src/daemon/python/venv.js';
import { present } from '../../src/shared/assert-present.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { Routes } from '../../src/shared/protocol.js';
import { NAME, handleHelloWorld } from '../../images/default-image/src/agent.js';
import { startDaemon } from '../helpers/agreed-daemon.js';
import {
  FAKE_VM,
  FIXTURE_RECIPE,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  REAL_PROCESSES,
  REAL_STATE,
  TEST_LIFETIME,
  asContainer,
  assertNoAgentFailed,
  fixtureRoot,
  NO_DATASET_HOST,
} from '../helpers/daemon-fakes.js';
import { ManualSchedule, RecordingAgentLog, RecordingLogger } from '../helpers/fakes.js';
import { writeModuleDir } from '../helpers/modules.js';
import { builtPortal } from '../helpers/portal-folders.js';

const run = promisify(execFile);
const ID = '9f3c2a7b1d4e5f60';

/** A stand-in for a job's process: this Node, idle, its arguments ending `--job <id>` as a job's do. */
function standIn(id: string): ChildProcess {
  return spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1_000_000)', '--', '--job', id], {
    stdio: 'ignore',
  });
}

/** `ps -o lstart=` for `pid`, as the daemon reads a start time; bounded at 5,000 ms. */
async function startedAt(pid: number): Promise<string> {
  const { stdout } = await run('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 5_000 });
  return stdout.trim();
}

/** Whether `pid` is still a process, by signal 0. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const made: {
  readonly processes: ChildProcess[];
  readonly dirs: string[];
  readonly daemons: { stop(): Promise<void> }[];
  readonly containers: string[];
} = { processes: [], dirs: [], daemons: [], containers: [] };
afterEach(async () => {
  // Every daemon stopped first (a stop is idempotent), so no job outlives the test, then its folders removed.
  for (const daemon of made.daemons.splice(0)) await daemon.stop();
  for (const child of made.processes.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill();
  // A home's staged contexts are immutable (debt D322): removed as the daemon removes one.
  for (const dir of made.dirs.splice(0)) await removeStagedTree(dir);
  // The sandbox container of each bundle id, this run's alone (its id is its home's): its Data removed, as
  // python-sandbox.test.ts removes its own.
  for (const id of made.containers.splice(0))
    await rm(join(homedir(), 'Library', 'Containers', id, 'Data'), { recursive: true, force: true });
});

describe("a daemon's start over a job an earlier daemon left running (R26; A18)", () => {
  it('sets its record interrupted and stops the process with its pid, start time and --job id, leaving a stand-in with another pid alone', async () => {
    const root = await fixtureRoot();
    const home = await mkdtemp(join(tmpdir(), 'asha-jobs-restart-'));
    made.dirs.push(root, home);
    const job = standIn(ID);
    const other = standIn(ID);
    made.processes.push(job, other);
    const jobPid = present(job.pid, 'the stand-in started');
    const otherPid = present(other.pid, 'the other stand-in started');
    const record = {
      schema: 1,
      id: ID,
      channel: 'training',
      module: 'model_training',
      env: 'train',
      command: 'train',
      startedBy: { recipe: 'director', handle: 'director-1' },
      argumentsSha256: 'c'.repeat(64),
      peakGiB: 2,
      gpu: false,
      floorGiB: 1,
      timeoutMs: 64_800_000,
      attempt: 1,
      daemon: 'd-earlier',
      pid: jobPid,
      pidStartedAt: await startedAt(jobPid),
      state: 'running',
      stopAsked: null,
      startedAt: '2026-11-26T10:00:00.000Z',
      endedAt: null,
      progress: null,
      result: null,
      failure: null,
      outputs: null,
      discarded: false,
    };
    const recordFile = join(home, 'jobs', 'training', ID, 'job.json');
    await mkdir(join(home, 'jobs', 'training', ID), { recursive: true, mode: 0o700 });
    await writeFile(recordFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    const exited = new Promise<NodeJS.Signals | null>((resolve) =>
      job.once('exit', (_code, signal) => {
        resolve(signal);
      }),
    );

    const logger = new RecordingLogger();
    const daemon = await startDaemon({
      paths: harnessPaths({ ASHA_HOME: home }),
      root,
      version: 't',
      build: 'test-build-1',
      pid: process.pid,
      logger,
      dependencies: {
        ...REAL_PROCESSES,
        datasetHost: NO_DATASET_HOST,
        runtime: new FakeRuntime('127.0.0.1'),
        modelServer: new FakeModelServer('http://127.0.0.1:9'),
        store: new FakeStore(),
        ...REAL_STATE,
        ...FAKE_VM,
        fetch: globalThis.fetch,
      },
      heartbeatMs: 1_000,
      chatTimeoutMs: 5_000,
      schedule: new ManualSchedule().schedule,
      lifetime: TEST_LIFETIME,
      portal: builtPortal(),
    });
    try {
      // The sweep runs before the daemon listens: by now the record is interrupted and the job was sent SIGTERM.
      const ended = parseJobRecord('job.json', await readFile(recordFile, 'utf8'));
      expect([ended.state, ended.pid, ended.daemon, ended.endedAt === null]).toEqual([
        'interrupted',
        jobPid,
        'd-earlier',
        false,
      ]);
      // Sent before the start resolved, so its exit is seen within 1,000 ms; a job never signalled answers 'not ended'.
      const late = new Promise<string>((resolve) =>
        setTimeout(() => {
          resolve('not ended');
        }, 1_000).unref(),
      );
      expect(await Promise.race([exited, late])).toBe('SIGTERM');
      expect([alive(jobPid), alive(otherPid)]).toEqual([false, true]);
      expect(
        logger.entries
          .filter((e) => e.event === 'job.interrupted_found' || e.event === 'job.orphan_stopped')
          .map((e) => [e.level, e.event, e.fields]),
      ).toEqual([
        ['warn', 'job.interrupted_found', { job: ID, channel: 'training', daemon: 'd-earlier' }],
        ['warn', 'job.orphan_stopped', { job: ID, pid: jobPid }],
      ]);
      // The sweep is logged before daemon.started, so a reader of a relaunch's log starts where the killed daemon's
      // ended, never at daemon.started (A21's run 1 read from it and missed the sweep; relaunchLog).
      expect(
        logger.entries
          .map((e) => e.event)
          .filter((event) => event === 'job.interrupted_found' || event === 'daemon.started'),
      ).toEqual(['job.interrupted_found', 'daemon.started']);
    } finally {
      await daemon.stop();
    }
  });
});

// A18's second and third cases (R26, R28): jobs the composed daemon launches itself, through an agent's
// `POST /agent/v1/jobs`, each one process of a real host bundle — a throwaway venv's, built and signed ad hoc by the real
// code as an install signs one (`codesign -s -`), so the runner's `verifyBundle` passes by its own rules, unchanged —
// whose job entry writes the interpreter it was started as (`sys.executable`) to `<--dir>/executable`, then idles until
// it is signalled. The pack is job-only (R14): no server, no memoryGiB; each job holds 0.5 GiB and a floor of 1.
const PACK = 'pack_jobs';
const ENV = 'train';
const CHANNEL = 'training';
const JOB_PY = [
  'import sys, time',
  "with open(sys.argv[sys.argv.index('--dir') + 1] + '/executable', 'w') as f:",
  '    f.write(sys.executable)',
  'while True:',
  '    time.sleep(3600)',
  '',
].join('\n');

const NO_IMAGE_TOOLS = {
  manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
  handlers: {},
} as const;

/** A home with the job-only pack installed and its environment's bundle signed, and the tree it runs. */
interface JobHome {
  readonly root: string;
  readonly home: string;
  readonly bundleId: string;
  /** The environment's bundle, `<venv>/Python-<key>.app`. */
  readonly bundle: string;
  /**
   * The interpreter a job's process runs once started: the framework's `bin/python3.14` copied into the bundle is
   * CPython's launcher stub, which re-executes itself, same pid, as the keg's `Python.app` (its real path, the one the
   * framework is linked by), the sandbox kept and `sys.executable` still the bundle's.
   */
  readonly appPython: string;
}

/** The pack, installed into `home`, then its venv made and its bundle signed with the entitlements the daemon renders. */
async function jobHome(): Promise<JobHome> {
  const root = await fixtureRoot();
  const home = await mkdtemp(join(tmpdir(), 'asha-jobs-stop-'));
  made.dirs.push(root, home);
  // This run's own lock line, so its venv, and the bundle's version, are its own.
  const lock = `# asha jobs-restart integration run ${randomBytes(8).toString('hex')}\n`;
  const manifest = {
    id: PACK,
    kind: 'TeamPack',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-27' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [
      {
        id: ENV,
        mode: 'host',
        python: '3.14',
        lock: `python/${ENV}/requirements.lock`,
        licences: `python/${ENV}/licences.json`,
        job: { entry: `python/${ENV}/job.py` },
      },
    ],
    commands: [
      {
        name: 'train',
        description: 'Trains.',
        classes: [],
        timeoutMs: 3_600_000,
        env: ENV,
        prefix: [],
        job: { gpu: false, resumable: false, diskGiB: 0, floorGiB: 1, peakGiB: 0.5 },
        arguments: {},
      },
    ],
  };
  const packDir = await writeModuleDir(
    manifest,
    {
      'team.json': JSON.stringify({
        id: PACK,
        description: 'A job-only pack.',
        entry: 'director',
        members: [{ name: 'director', recipe: 'director.json' }],
      }),
      // The tree's fixture image, which the fixture root builds.
      'director.json': JSON.stringify({ ...FIXTURE_RECIPE, id: 'director', modules: [`${PACK}/train`] }),
      [`python/${ENV}/requirements.lock`]: lock,
      [`python/${ENV}/licences.json`]: '[]',
      [`python/${ENV}/job.py`]: JOB_PY,
    },
    join(home, 'modules'),
  );
  const runner = new ExecCommandRunner();
  const venv = join(home, 'models', `python-${createHash('sha256').update(lock).digest('hex').slice(0, 12)}`);
  await mkdir(join(home, 'models'), { recursive: true });
  await createVenvWithLock(runner, HOST_PYTHONS['3.14'], venv, join(packDir, 'python', ENV, 'requirements.lock'));
  const work = pythonWorkDir(home, PACK, ENV);
  await mkdir(work, { recursive: true, mode: 0o700 });
  const { bundle, bundleId } = await hostBundleOf(venv, home, PACK, ENV);
  made.containers.push(bundleId);
  const keg = await kegOfVenv(venv);
  // compose.ts's hostEntitlements, for this environment: no models, no engine tools.
  const entitlements = await renderEntitlements({
    readOnly: [await realDir(venv), homebrewPrefixOf(keg) + '/', await realDir(join(packDir, 'python', ENV))],
    readWrite: [await realDir(work)],
    engineTools: [],
  });
  await writeAndSignBundle(runner, {
    bundle,
    frameworkPython: join(keg, 'Frameworks', 'Python.framework', 'Versions', '3.14', 'bin', 'python3.14'),
    bundleId,
    version: createHash('sha256').update(lock).digest('hex').slice(0, 12),
    entitlements,
  });
  const appPython = join(
    await realpath(keg),
    'Frameworks',
    'Python.framework',
    'Versions',
    '3.14',
    'Resources',
    'Python.app',
    'Contents',
    'MacOS',
    'Python',
  );
  return { root, home, bundleId, bundle, appPython };
}

/** A daemon over `at`, its agents the real SDK in process; `now` and `schedule` the lifetime's. */
async function jobDaemon(
  at: JobHome,
  lifetime: { readonly options: LifetimeOptions; readonly now?: () => number; readonly schedule: ManualSchedule },
) {
  const runtime = new FakeRuntime('127.0.0.1');
  const tokens: string[] = [];
  const failures: unknown[] = [];
  /** Each in-process agent's end: its loop's, once its container was stopped. */
  const agents: Promise<void>[] = [];
  /**
   * Each agent's connections, cut once its container has exited, as an exited process's sockets close: the in-process
   * agent's loop ends at its drain, and its channel stream would otherwise stay open on the daemon, counted as work.
   */
  const cuts = new Map<string, AbortController>();
  /** The containers that have exited: what their loop does after its process's exit is no outcome of it. */
  const exited = new Set<string>();
  const exit = runtime.exit.bind(runtime);
  runtime.exit = (name: string, code: number): void => {
    exit(name, code);
    exited.add(name);
    cuts.get(name)?.abort(new Error(`container ${name} exited ${String(code)}`));
  };
  runtime.onStart = (spec: ContainerSpec) => {
    const cut = new AbortController();
    cuts.set(spec.name, cut);
    const environment = {
      harnessUrl: present(spec.env['ASHA_URL'], "spec.env['ASHA_URL']"),
      agentToken: present(spec.env['ASHA_AGENT_TOKEN'], "spec.env['ASHA_AGENT_TOKEN']"),
    };
    tokens.push(environment.agentToken);
    const telemetry = AgentTelemetry.forHarness(environment, () => undefined);
    const client = new HarnessClient({
      environment,
      chatTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      filesRequestTimeoutMs: 30_000,
      streamIdleTimeoutMs: 5_000,
      fetch: (input, init) =>
        globalThis.fetch(input, {
          ...init,
          signal: init?.signal == null ? cut.signal : AbortSignal.any([init.signal, cut.signal]),
        }),
      telemetry,
    });
    const loop = serveAgent({
      client,
      telemetry,
      name: NAME,
      handler: handleHelloWorld,
      process: runtime.processOf(spec.name),
      imageTools: NO_IMAGE_TOOLS,
      workspace: at.home,
      channelSpace: null,
      log: new RecordingAgentLog(),
      drainMs: 5_000,
    });
    agents.push(
      asContainer(
        loop.catch((error: unknown) => {
          if (!exited.has(spec.name)) throw error;
        }),
        runtime,
        spec.name,
        failures,
      ),
    );
  };
  const logger = new RecordingLogger();
  const paths = harnessPaths({ ASHA_HOME: at.home });
  const daemon = await startDaemon({
    paths,
    root: at.root,
    version: 't',
    build: 'test-build-1',
    pid: process.pid,
    logger,
    dependencies: {
      ...REAL_PROCESSES,
      datasetHost: NO_DATASET_HOST,
      runtime,
      modelServer: new FakeModelServer('http://127.0.0.1:9'),
      store: new FakeStore(),
      ...REAL_STATE,
      ...FAKE_VM,
      fetch: globalThis.fetch,
    },
    heartbeatMs: 1_000,
    chatTimeoutMs: 5_000,
    schedule: lifetime.schedule.schedule,
    lifetime: lifetime.options,
    ...(lifetime.now === undefined ? {} : { now: lifetime.now }),
    portal: builtPortal(),
  });
  made.daemons.push(daemon);
  await daemon.bootEnsured;
  const base = `http://127.0.0.1:${String(daemon.port)}`;
  const credential = (JSON.parse(await readFile(paths.daemonFile, 'utf8')) as { credential: string }).credential;
  /** A control route's POST, its answer read to its end (an event stream's too), bounded at 30,000 ms. */
  const control = async (route: string, body: unknown): Promise<{ status: number; text: string }> => {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return { status: response.status, text: await response.text() };
  };
  /** The agent `token`'s job start (R16), bounded at 30,000 ms: the job's id, once the start answered `starting`. */
  const startJob = async (token: string): Promise<string> => {
    const response = await fetch(`${base}${Routes.agentJobs}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ module: PACK, command: 'train', arguments: {} }),
      signal: AbortSignal.timeout(30_000),
    });
    const answer = (await response.json()) as { ok: boolean; job: string; state: string };
    expect([response.status, answer.ok, answer.state]).toEqual([200, true, 'starting']);
    return answer.job;
  };
  /** The pack's team launched on the training channel: its one member's token, once the launch answered it launched. */
  const launch = async (): Promise<string> => {
    const launched = await control(Routes.agents, { team: PACK, channel: CHANNEL });
    const last = present(launched.text.trim().split('\n\n').at(-1), "the launch's last event");
    expect([launched.status, last]).toEqual([
      200,
      `event: team_launched\ndata: ${JSON.stringify({
        type: 'team_launched',
        team: PACK,
        agents: [{ handle: 'director-1', channel: CHANNEL, recipe: 'director', image: FIXTURE_RECIPE.image }],
      })}`,
    ]);
    return present(tokens[0], "the director's token");
  };
  return { daemon, logger, runtime, failures, agents, control, launch, startJob };
}

/** The record of job `id` on the training channel, read from its file. */
async function recordOf(home: string, id: string): Promise<JobRecord> {
  return parseJobRecord('job.json', await readFile(join(home, 'jobs', CHANNEL, id, 'job.json'), 'utf8'));
}

/** Polls every 50 ms until `done` holds, at most `ms` of real time, naming `what` when it does not. */
async function until(what: string, ms: number, done: () => boolean | Promise<boolean>): Promise<void> {
  const end = performance.now() + ms;
  while (!(await done())) {
    if (performance.now() > end) throw new Error(`${what}: not reached in ${String(ms)} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Job `id` running, its process's pid named: the pid, within 30,000 ms. */
async function runningPid(home: string, id: string): Promise<number> {
  await until(`job ${id} running`, 30_000, async () => {
    const r = await recordOf(home, id);
    if (r.state !== 'starting' && r.state !== 'running')
      throw new Error(`job ${id} ended ${r.state} before it ran: ${JSON.stringify(r.failure)}`);
    return r.state === 'running';
  });
  return present((await recordOf(home, id)).pid, `job ${id}'s pid`);
}

describe('jobs the composed daemon launched (R26, R28; A18)', () => {
  it('a daemon stopped with two jobs running leaves both interrupted and no job process within 15,000 ms', async () => {
    const at = await jobHome();
    const d = await jobDaemon(at, { options: TEST_LIFETIME, schedule: new ManualSchedule() });
    const token = await d.launch();
    const first = await d.startJob(token);
    const second = await d.startJob(token);
    const pids = [await runningPid(at.home, first), await runningPid(at.home, second)];
    // Each pid the job's own process (R17): this home's bundle's Python running the pack's job entry with its --job id.
    // The bundle's Python is CPython's launcher stub, which re-executes itself as the keg's Python.app under the same
    // pid, so `ps` names the bundle until then and Python.app after: each pid is read once its entry has written the
    // interpreter it was started as, which is after the re-exec, and both are asserted exactly.
    const real = await realpath(at.home);
    for (const [i, id] of [first, second].entries()) {
      const written = join(pythonWorkDir(real, PACK, ENV), 'jobs', id, 'executable');
      await until(`job ${id}'s entry wrote its interpreter`, 30_000, () =>
        readFile(written, 'utf8').then(
          (text) => text.length > 0,
          (error: unknown) => {
            // Not written yet is the one expected failure; any other is the test's.
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw error;
          },
        ),
      );
      expect(await readFile(written, 'utf8')).toBe(join(await realpath(at.bundle), 'Python'));
      const { stdout } = await run('ps', ['-o', 'args=', '-p', String(pids[i])], { timeout: 5_000 });
      expect(stdout.trim()).toBe(
        [
          at.appPython,
          '-I',
          '-B',
          join(at.home, 'modules', PACK, 'python', ENV, 'job.py'),
          '--job',
          id,
          '--command',
          'train',
          '--dir',
          join(pythonWorkDir(real, PACK, ENV), 'jobs', id),
          '--attempt',
          '1',
        ].join(' '),
      );
    }
    const began = performance.now();
    const stopped = d.daemon.stop();
    await until('both job processes ended', 15_000, () => pids.every((pid) => !alive(pid)));
    const tookMs = performance.now() - began;
    await stopped;
    expect(tookMs).toBeLessThan(15_000);
    const records = [await recordOf(at.home, first), await recordOf(at.home, second)];
    expect(records.map((r) => [r.state, r.stopAsked, r.endedAt === null])).toEqual([
      ['interrupted', 'daemon_stop', false],
      ['interrupted', 'daemon_stop', false],
    ]);
    expect(pids.map(alive)).toEqual([false, false]);
    assertNoAgentFailed(d.failures);
  }, 120_000);

  it('with a job running and no agent, and once the job has ended, the daemon never stops for idleness (R28; idle-shutdown R3 as amended 2026-12-05)', async () => {
    const at = await jobHome();
    let clock = Date.parse('2026-11-27T10:00:00.000Z');
    const schedule = new ManualSchedule();
    const d = await jobDaemon(at, {
      options: { modelIdleMs: 900_000 },
      now: () => clock,
      schedule,
    });
    const id = await d.startJob(await d.launch());
    const pid = await runningPid(at.home, id);
    // The channel's agents stopped (portal-demo-stop R4): its job is left running, and the daemon holds no agent.
    const stop = await d.control(Routes.channelStop, { channel: CHANNEL, source: 'cli' });
    expect([stop.status, stop.text.trim().split('\n\n').at(-1)]).toEqual([
      200,
      `event: stopped\ndata: ${JSON.stringify({
        type: 'stopped',
        channel: CHANNEL,
        handles: ['director-1'],
        modelServers: [FIXTURE_RECIPE.model],
      })}`,
    ]);
    expect([(await recordOf(at.home, id)).state, alive(pid)]).toEqual(['running', true]);
    expect(schedule.pending()).toEqual([60_000]);

    // A day passes with the job running: the model check finds it at work (R28, activity) and goes on.
    clock += 86_400_000;
    schedule.fire();
    expect(d.logger.entries.filter((e) => e.event === 'daemon.stop_requested')).toEqual([]);
    expect(schedule.pending()).toEqual([60_000]);

    // Its job cancelled (R25) and ended, a month passes with nothing to do: the daemon goes on; only a caller stops it.
    const cancel = await d.control(`${Routes.jobs}/${id}/cancel`, {});
    expect(cancel.status).toBe(200);
    await until(`job ${id} cancelled`, 15_000, async () => (await recordOf(at.home, id)).state === 'cancelled');
    expect(alive(pid)).toBe(false);
    clock += 30 * 86_400_000;
    schedule.fire();
    expect([d.logger.entries.filter((e) => e.event === 'daemon.stop_requested'), schedule.pending()]).toEqual([
      [],
      [60_000],
    ]);
    await d.daemon.stop();
    expect(d.logger.entries.filter((e) => e.event === 'daemon.stop_requested').map((e) => [e.level, e.fields])).toEqual(
      [['info', { source: 'call' }]],
    );
    assertNoAgentFailed(d.failures);
  }, 120_000);
});
