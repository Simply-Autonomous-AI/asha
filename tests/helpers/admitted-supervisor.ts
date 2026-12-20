// A supervisor whose `resources` is the daemon's real Scheduler over a scripted machine of 168 GiB (100 free beside the
// system's 4 and colima's 64; tests/helpers/scheduler.ts) and whose model server is a real LlamaCppServer admitted by
// that same scheduler, as the composition root wires them (docs/plans/archive/resource-scheduler.md R6, R9, R10; A9, A10).
// The containers are FakeRuntime's, each connecting as soon as it starts; the model's process is a FakeLauncher's,
// listening at once and healthy. The fixture root's one chat model, `tiny-model`, records a peak of 60 GiB, and its
// team `crew` has one member on it.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { Channels } from '../../src/daemon/channel/index.js';
import { Definitions } from '../../src/daemon/definitions/index.js';
import { removeStagedTree } from '../../src/daemon/images/index.js';
import { ChannelFileSpaces } from '../../src/daemon/files/index.js';
import { LlamaCppServer, realOrphanSweep } from '../../src/daemon/model-server/index.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import type { MemoryReading } from '../../src/daemon/resources/reader.js';
import { StateStore, nodeStateFs } from '../../src/daemon/state/index.js';
import { DaemonTracer } from '../../src/daemon/traces/index.js';
import { present } from '../../src/shared/assert-present.js';
import { FIXTURE_RECIPE, FakeRuntime, FakeStore, fakeVmAllocations, fixtureRoot } from './daemon-fakes.js';
import {
  FakeFetch,
  FakeLauncher,
  FakeRunner,
  MemoryUserLedger,
  NO_JOBS_TO_RESET,
  RecordingLogger,
  RecordingRunModels,
  ok,
} from './fakes.js';
import { agreeToLicences } from './licences.js';
import { testModules } from './modules.js';
import type { RealScheduler } from './scheduler.js';
import { redact } from '../../src/daemon/modules/redact.js';

const G = 2 ** 30;
const CLOCK = (): Date => new Date('2026-09-26T00:00:00Z');
/** What the fake llama-server prints once it listens: its address, which the server then polls for health. */
const LISTENING = 'main: server is listening on http://127.0.0.1:5555 - starting the main loop';

/** The scripted machine's reading with one foreign process of `GiB` (pid 900, not the daemon's descendant). */
export function foreignReading(GiB: number): MemoryReading {
  return {
    at: 0,
    totalGiB: 168,
    pageBytes: 16_384,
    wiredGiB: 0,
    anonymousGiB: 0,
    compressorGiB: 0,
    processes: [{ pid: 900, ppid: 1, rssGiB: GiB, startedAt: 'Wed Nov 25 17:06:02 2026', ucomm: 'other-server' }],
  };
}

export type AdmittedSupervisor = Awaited<ReturnType<typeof admittedSupervisor>>;

/** The supervisor described above over `real`; `close` stops the scheduler and removes its folders. */
export async function admittedSupervisor(real: RealScheduler) {
  const root = await fixtureRoot();
  const home = await mkdtemp(join(tmpdir(), 'asha-admitted-'));
  const logDir = await mkdtemp(join(tmpdir(), 'asha-admitted-ms-'));
  const model = join(root, 'catalogue', 'tiny-model.json');
  const entry = JSON.parse(await readFile(model, 'utf8')) as { serve: object };
  await writeFile(model, JSON.stringify({ ...entry, serve: { ...entry.serve, residentPeakGiB: 60 } }));
  await mkdir(join(root, 'teams', 'crew'), { recursive: true });
  await writeFile(
    join(root, 'teams', 'crew', 'team.json'),
    JSON.stringify({
      id: 'crew',
      description: 'A crew.',
      entry: 'one',
      members: [{ name: 'one', recipe: 'one.json' }],
    }),
  );
  await writeFile(
    join(root, 'teams', 'crew', 'one.json'),
    JSON.stringify({ ...FIXTURE_RECIPE, id: 'one', description: 'The one.' }),
  );
  await agreeToLicences(home, root);
  const logger = new RecordingLogger();
  const runtime = new FakeRuntime();
  const launcher = new FakeLauncher();
  launcher.onLaunch = (p) => {
    p.emit(LISTENING);
    // It ends at its first signal, as llama-server does at SIGTERM: an unload's or the stop's wait is answered.
    const kill = p.kill.bind(p);
    p.kill = (signal) => {
      kill(signal);
      p.exit(null, signal);
    };
  };
  /** Every chat request the model server's address was sent: none reach it while its start is refused. */
  const modelFetch = new FakeFetch(() => new Response('{}'));
  const modelServer = new LlamaCppServer({
    now: () => Date.now(),
    runner: new FakeRunner().on('llama-server --version', ok('version: 6000')),
    launcher,
    logger,
    fetch: new FakeFetch(() => new Response('{"status":"ok"}', { status: 200 })).fetch,
    logDir,
    readyTimeoutMs: 5_000,
    keyFile: join(logDir, 'model-server.key'),
    writeKeyFile: writePrivateFile,
    orphans: realOrphanSweep,
  });
  /** The names each admission of the model server asked for, in order: a refused start retried would ask twice. */
  const admissions: string[] = [];
  modelServer.admitWith({
    admit: (request) => {
      admissions.push(request.name);
      return real.scheduler.admit(request);
    },
    startedAtOf: () => Promise.resolve('Wed Nov 25 17:06:02 2026'),
  });
  let n = 0;
  const tracer = new DaemonTracer({
    clock: CLOCK,
    newSpanId: () => (++n).toString(16).padStart(16, '0'),
    record: () => undefined,
  });
  const channels = new Channels({
    logger,
    clock: CLOCK,
    newId: () => `m${String(++n)}`,
    onDeliveryTimeout: () => undefined,
    maxAgentPostsPerConversation: 32,
    users: new MemoryUserLedger(),
    tracer,
  });
  const main = channels.get('main');
  main.claimUser();
  const files = new ChannelFileSpaces({
    runtime,
    logger,
    homeId: 'abcd1234',
    runId: '0123abcd',
    clock: CLOCK,
    ownSecrets: () => [],
  });
  const supervisor = new AgentSupervisor({
    definitions: new Definitions(root, []),
    store: new FakeStore(),
    modelServer,
    runtime,
    logger,
    fetch: modelFetch.fetch,
    root,
    stagingDir: join(home, 'staging'),
    agentLogsDir: join(home, 'logs', 'agents'),
    daemonPort: () => 4321,
    chatTimeoutMs: 1_000,
    tracer,
    clock: CLOCK,
    state: new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger,
      clock: CLOCK,
      insideGitTree: () => Promise.resolve(false),
    }),
    daemonStartedAt: '2026-09-26T00:00:00.000Z',
    files,
    modules: testModules({ runtime, files, home, logger, root, installed: new Map(), now: () => CLOCK().getTime() }),
    userHome: home,
    vmResources: () => Promise.resolve({ memoryGiB: 64, cpus: 4 }),
    vmAllocations: () => Promise.resolve(fakeVmAllocations(64, 4)),
    // The memory rule's machine: 168 GiB, so 60 + 64 fits its 164 whatever the free memory.
    hwMemsizeBytes: () => 168 * G,
    llamaServerVersion: () => Promise.resolve({ ok: true, line: 'version: 0.7.0', version: [0, 7, 0] }),
    ashaHome: home,
    resources: real.scheduler,
    jobs: NO_JOBS_TO_RESET,
    runModels: new RecordingRunModels(),
    // No secret is stored in this test's home: the daemon's redaction with none (R192).
    redacted: (text) => redact(text, []),
  });
  // Each "container" connects and announces itself as soon as it starts, as the SDK does.
  runtime.onStart = (spec) => {
    queueMicrotask(() => {
      const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
      supervisor.connect(token, 'greet', () => undefined);
      supervisor.post(token, { kind: 'status', text: 'Hi' });
    });
  };
  const sink = { phase: () => undefined, announced: () => undefined, resent: () => undefined };
  const teamSink = { ...sink, member: () => undefined, launched: () => undefined, teamLaunched: () => undefined };
  /** The run's token of the container started `i`-th. */
  const token = (i = 0): string =>
    present(present(runtime.starts[i], 'a started container').env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
  const close = async (): Promise<void> => {
    await modelServer.stopAll();
    await real.scheduler.stop();
    // The home's staged contexts are immutable (debt D322): removed as the daemon removes one.
    await removeStagedTree(home);
    for (const dir of [root, logDir]) await rm(dir, { recursive: true, force: true });
  };
  return {
    supervisor,
    runtime,
    launcher,
    modelServer,
    modelFetch,
    admissions,
    logger,
    main,
    sink,
    teamSink,
    token,
    close,
  };
}
