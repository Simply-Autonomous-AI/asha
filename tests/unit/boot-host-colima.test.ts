// The boot's host-pack install on a colima that is not running (docs/plans/archive/host-pack-auto-install.md R15; A15): the
// real ensure and the real install of a host pack whose command has a ladder — so its budget reads the colima VM's
// memory (image-generation R6) — run under the composed daemon (src/daemon/compose.ts) over a runtime that reports
// colima stopped, as the owner's studio did on 2026-11-05, and whose VM read fails as `docker --context colima info`
// did there until colima is started. The install ensures the runtime running first, through the runtime's own
// ensureRunning, and installs the pack; a space made ready for a launch while that start is held shares it, so colima
// starts once; a start that fails is the install's failure, with the start's own error, and the VM is never read.

import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startDaemon } from '../../src/daemon/compose.js';
import { removeStagedTree } from '../../src/daemon/images/index.js';
import {
  ContainerRuntimeError,
  type RuntimeReadiness,
  type VmAllocations,
  type VmResources,
} from '../../src/daemon/container-runtime/index.js';
import type { RunOptions } from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { Routes } from '../../src/shared/protocol.js';
import { sseEvents } from '../../src/shared/sse.js';
import {
  FAKE_PROCESSES,
  IDLE_MACHINE_READS,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  TEST_LIFETIME,
  fixtureRoot,
  fakeVmAllocations,
  NO_DATASET_HOST,
} from '../helpers/daemon-fakes.js';
import { FakeFetch, FakeRunner, ManualSchedule, RecordingLogger, ok } from '../helpers/fakes.js';
import { agreeToLicences } from '../helpers/licences.js';
import { LADDERED_HOST_PACK, writeLadderedHostPack } from '../helpers/modules.js';
import { portalStub } from '../helpers/portal-folders.js';

/** The folders each test made, removed after it; the daemons it started, stopped first (a stop is idempotent). */
const made: string[] = [];
const daemons: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  // A home's staged contexts are immutable (debt D322): removed as the daemon removes one.
  for (const dir of made.splice(0)) await removeStagedTree(dir);
});

/** What `docker --context colima info` said on the studio, 2026-11-05, while colima was not running (its home folder written `~`). */
const DOCKER_DOWN =
  'docker --context colima info failed: failed to connect to the docker API at unix://~/.colima/default/docker.sock; check if the path is correct and if the daemon is running: dial unix ~/.colima/default/docker.sock: connect: no such file or directory';

/**
 * A runtime whose colima is stopped until something ensures it running: ensureRunning (the install's) and ensureReady
 * (a launch's) run one at a time, as ColimaRuntime's are, the first of them starting the VM — held while `startGate`
 * is, failing with `startError` when set — and the next finding it running. Its VM read, recorded in `calls` beside
 * them, fails as docker's did while the VM is stopped.
 */
class StoppedColima extends FakeRuntime {
  running = false;
  colimaStarts = 0;
  startGate: Promise<void> = Promise.resolve();
  startError: Error | undefined;
  /** Settles once the first start has begun: the install is waiting on it. */
  readonly startBegun: Promise<void>;
  private begun!: () => void;
  private queue: Promise<unknown> = Promise.resolve();

  constructor() {
    super('127.0.0.1');
    this.startBegun = new Promise((resolve) => (this.begun = resolve));
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async up(): Promise<RuntimeReadiness> {
    if (this.running) return 'ready';
    this.colimaStarts += 1;
    this.begun();
    await this.startGate;
    if (this.startError !== undefined) throw this.startError;
    this.running = true;
    return 'started';
  }

  override ensureRunning(): Promise<RuntimeReadiness> {
    this.calls.push('ensureRunning');
    return this.serialized(() => this.up());
  }

  override ensureReady(hostPort: number): Promise<RuntimeReadiness> {
    this.calls.push(`ensureReady ${String(hostPort)}`);
    return this.serialized(() => this.up());
  }

  readonly vmResources = (): Promise<VmResources> => {
    this.calls.push('vmResources');
    return this.running ? Promise.resolve({ memoryGiB: 64, cpus: 8 }) : Promise.reject(new Error(DOCKER_DOWN));
  };

  /** The listing the ladder's budget reads (asha-vm R10), which a stopped colima does not have the VM in. */
  readonly vmAllocations = (): Promise<VmAllocations> => {
    this.calls.push('vmAllocations');
    return this.running ? Promise.resolve(fakeVmAllocations(64, 8)) : Promise.reject(new Error(DOCKER_DOWN));
  };
}

/**
 * A daemon over the fakes on a root shipping the fixture's greeter and the laddered host pack, its runner and fetch
 * answering the host install as the machine would (boot-host-stop.test.ts's), its colima stopped. `hwMemsizeBytes`
 * counts its asks: the boot's budget asks first, a launch's memory rule next, each just before it reads the VM.
 */
async function started(runtime: StoppedColima) {
  const home = await mkdtemp(join(tmpdir(), 'asha-host-colima-'));
  made.push(home);
  const paths = harnessPaths({ ASHA_HOME: home });
  const root = await fixtureRoot();
  made.push(root);
  await writeLadderedHostPack(join(root, 'modules'));
  const base = await realpath(await mkdtemp(join(tmpdir(), 'asha-keg-')));
  made.push(base);
  const keg = join(base, 'Cellar', 'python@3.14', '3.14.0');
  const framework = join(keg, 'Frameworks', 'Python.framework', 'Versions', '3.14', 'bin');
  await mkdir(framework, { recursive: true });
  await writeFile(join(framework, 'python3.14'), 'the framework python');
  await mkdir(join(keg, 'bin'));
  // The three commands the host install runs — venv, the staged venv's pip, codesign; any other fails.
  const runner = new FakeRunner();
  // The scheduler's readings of an idle machine, which the launch's question takes (resource-scheduler R9).
  for (const [line, reading] of Object.entries(IDLE_MACHINE_READS))
    runner.on(line, { code: reading.code, stdout: reading.stdout, stderr: '' });
  runner
    .on('/opt/homebrew/bin/python3.14 -m venv', ok(''))
    .on(join(paths.modelsDir, '.staging-python-'), ok(''))
    .on('/usr/bin/codesign -s', ok(''));
  const run = runner.run.bind(runner);
  runner.run = async (command, args, options: RunOptions) => {
    const result = await run(command, args, options);
    if (args[1] === 'venv') {
      const venv = present(args[2], 'the venv folder');
      await mkdir(venv, { recursive: true });
      await writeFile(join(venv, 'pyvenv.cfg'), `home = ${join(keg, 'bin')}\n`);
    }
    return result;
  };
  const fetches = new FakeFetch((url) =>
    url === LADDERED_HOST_PACK.modelUrl
      ? Promise.resolve(new Response(LADDERED_HOST_PACK.weights))
      : Promise.reject(new TypeError(`unexpected ${url}`)),
  );
  const memoryAsks: (() => void)[] = [];
  const asked = (n: number): Promise<void> => new Promise((resolve) => (memoryAsks[n - 1] = resolve));
  let asks = 0;
  const logger = new RecordingLogger();
  await mkdir(home, { recursive: true, mode: 0o700 });
  await agreeToLicences(home, root);
  const portal = await portalStub();
  made.push(dirname(portal.staticDir));
  const second = asked(2);
  const daemon = await startDaemon({
    paths,
    root,
    version: 't',
    build: 't',
    pid: process.pid,
    logger,
    dependencies: {
      ...FAKE_PROCESSES,
      datasetHost: NO_DATASET_HOST,
      commandRunner: runner,
      runtime,
      modelServer: new FakeModelServer('http://127.0.0.1:1'),
      store: new FakeStore(),
      vmResources: runtime.vmResources,
      vmAllocations: runtime.vmAllocations,
      machine: () => ({ memoryGiB: 128, cpus: 16 }),
      hwMemsizeBytes: () => {
        asks += 1;
        memoryAsks[asks - 1]?.();
        return 128 * 2 ** 30;
      },
      stateFs: (await import('../../src/daemon/state/index.js')).nodeStateFs,
      insideGitTree: () => Promise.resolve(false),
      fetch: fetches.fetch,
      interpreterPresent: (path) => Promise.resolve(path === '/opt/homebrew/bin/python3.14'),
    },
    heartbeatMs: 1_000,
    chatTimeoutMs: 1_000,
    schedule: new ManualSchedule().schedule,
    lifetime: TEST_LIFETIME,
    portal,
  });
  daemons.push(daemon);
  const { credential } = JSON.parse(await readFile(paths.daemonFile, 'utf8')) as { credential: string };
  /** greeter launched on `channel`: every event of its answer. */
  const launch = async (channel: string): Promise<unknown[]> => {
    const response = await fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.agents}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ channel, recipe: 'greeter' }),
    });
    const events: unknown[] = [];
    for await (const event of sseEvents(response.body as ReadableStream<Uint8Array>, () => undefined))
      events.push(event);
    return events;
  };
  return { paths, logger, daemon, launch, launchAsked: second, fetches };
}

/** The log's lines of the install and the runtime, in order: what these tests compare whole. */
const installLines = (logger: RecordingLogger) =>
  logger.entries
    .filter((e) => e.event.startsWith('module.') || e.event.startsWith('daemon.module_'))
    .filter((e) => e.event !== 'module.install_progress')
    .map((e) => [e.level, e.event, e.event === 'module.install_failed' ? e.fields : e.fields['module']]);

/** The install's lines when it succeeds: the venv built, the model verified, the pack installed. */
const INSTALLED = [
  ['info', 'module.venv_built', 'pack_h'],
  ['info', 'module.model_verified', 'pack_h'],
  ['info', 'module.installed', 'pack_h'],
  ['info', 'module.bundle_signed', 'pack_h'],
];

describe("the boot's host-pack install on a colima that is not running (host-pack-auto-install R15; A15)", () => {
  it('ensures the runtime running once, through ensureRunning, before it reads the VM, and installs the pack', async () => {
    const runtime = new StoppedColima();
    const u = await started(runtime);
    await u.daemon.bootEnsured;

    // The start's reclaim and prune; then the install's one ensureRunning, which started colima, and only then its read.
    expect({ calls: runtime.calls, starts: runtime.colimaStarts }).toEqual({
      calls: ['reclaim', 'pruneImages', 'ensureRunning', 'vmAllocations'],
      starts: 1,
    });
    expect([installLines(u.logger), u.fetches.requests.map((r) => r.url)]).toEqual([
      INSTALLED,
      [LADDERED_HOST_PACK.modelUrl],
    ]);
  });

  it('a launch while the start is held shares it: colima starts once, the pack is installed and its space and image are ready', async () => {
    const runtime = new StoppedColima();
    let release!: () => void;
    runtime.startGate = new Promise((resolve) => (release = resolve));
    const u = await started(runtime);
    await runtime.startBegun;
    // Its container gone at its start: what the launch asked of the runtime before it is what this test holds.
    runtime.onStart = (spec) => {
      queueMicrotask(() => {
        runtime.exit(spec.name, 1);
      });
    };
    const launched = u.launch('main');
    // The launch's memory rule has asked for the machine, and so waits on the read the install's start holds.
    await u.launchAsked;
    expect({ calls: runtime.calls, starts: runtime.colimaStarts }).toEqual({
      calls: ['reclaim', 'pruneImages', 'ensureRunning'],
      starts: 1,
    });
    release();

    const events = await launched;
    expect(events.slice(0, -1)).toEqual([
      { type: 'phase', phase: 'container_runtime', detail: 'ready' },
      { type: 'phase', phase: 'model', detail: 'tiny-model cached' },
      { type: 'phase', phase: 'model_server', detail: 'tiny-model serving' },
      { type: 'phase', phase: 'image', detail: 'asha-image-greeter-image built' },
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'agent_start' });
    await u.daemon.bootEnsured;
    // One start, the install's; one read, shared; the launch's readiness found colima running.
    expect({ calls: runtime.calls.slice(0, 5), starts: runtime.colimaStarts }).toEqual({
      calls: ['reclaim', 'pruneImages', 'ensureRunning', 'vmAllocations', `ensureReady ${String(u.daemon.port)}`],
      starts: 1,
    });
    expect(installLines(u.logger)).toEqual(INSTALLED);
  });

  it("a start that fails is the install's failure, logged module.install_failed with the start's own error; the VM is never read", async () => {
    const runtime = new StoppedColima();
    const failed = new ContainerRuntimeError(
      'colima start --profile default failed:\n\nFATA error starting vm: insufficient memory',
    );
    runtime.startError = failed;
    const u = await started(runtime);
    await u.daemon.bootEnsured;

    expect({ calls: runtime.calls, starts: runtime.colimaStarts }).toEqual({
      calls: ['reclaim', 'pruneImages', 'ensureRunning'],
      starts: 1,
    });
    expect([installLines(u.logger), u.fetches.requests]).toEqual([
      [
        ['info', 'module.venv_built', 'pack_h'],
        ['error', 'module.install_failed', { id: 'pack_h', error: failed }],
      ],
      [],
    ]);
    const logged = u.logger.entries.find((e) => e.event === 'module.install_failed');
    expect(logged?.fields['error']).toBe(failed);
  });
});
