// A daemon over the fakes for the boot's tree-module ensure (docs/plans/archive/boot-module-ensure.md): its start on a root
// whose tree ships one ToolModule, and the doubles' record once it has stopped. Shared by
// tests/unit/boot-module-ensure.test.ts and its internal twin, whose one case lists the repository's image_generation
// pack's workflow (docs/plans/archive/oss-release.md R12). Each test file doubles the ensure and createModuleServices itself:
// a vi.mock holds only in the test file that calls it.

import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startDaemon, type DaemonDependencies, type StartDaemonProps } from '../../src/daemon/compose.js';
import type { ModuleServicesProps } from '../../src/daemon/modules/index.js';
import { present } from '../../src/shared/assert-present.js';
import { harnessPaths } from '../../src/shared/paths.js';
import {
  FAKE_VM,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  TEST_LIFETIME,
  fixtureRoot,
  FAKE_PROCESSES,
  NO_DATASET_HOST,
} from './daemon-fakes.js';
import { ManualSchedule, RecordingLogger } from './fakes.js';
import { toolModuleManifest, writeModuleDir } from './modules.js';
import { portalStub } from './portal-folders.js';

/** The tree module's files, the same the manifest helper hashes by default. */
const TOOL_FILES = {
  'index.mjs': 'export async function call() {}\n',
  'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}\n',
};

/**
 * A daemon over the fakes, on a root whose tree ships one ToolModule — and whatever `tree` writes into the root
 * before the boot reads it — and its control-API helper. `servicesOf` is what the test's double of
 * createModuleServices captured last: the boot's own module services.
 */
export async function startedDaemon(
  servicesOf: () => ModuleServicesProps | undefined,
  tree?: (root: string) => Promise<void>,
  over: Partial<StartDaemonProps> = {},
  deps: Partial<DaemonDependencies> = {},
): Promise<{
  home: string;
  paths: ReturnType<typeof harnessPaths>;
  root: string;
  logger: RecordingLogger;
  runtime: FakeRuntime;
  modelServer: FakeModelServer;
  store: FakeStore;
  daemon: Awaited<ReturnType<typeof startDaemon>>;
  services: ModuleServicesProps;
  api: (path: string) => Promise<Response>;
}> {
  const home = await mkdtemp(join(tmpdir(), 'asha-ensure-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const root = await fixtureRoot();
  await writeModuleDir(toolModuleManifest(), TOOL_FILES, join(root, 'modules'));
  if (tree !== undefined) await tree(root);
  const logger = new RecordingLogger();
  const runtime = deps.runtime instanceof FakeRuntime ? deps.runtime : new FakeRuntime('127.0.0.1');
  const modelServer =
    deps.modelServer instanceof FakeModelServer ? deps.modelServer : new FakeModelServer('http://127.0.0.1:1');
  const store = new FakeStore();
  const props: StartDaemonProps = {
    paths,
    root,
    version: 't',
    build: 't',
    pid: process.pid,
    logger,
    dependencies: {
      ...FAKE_PROCESSES,
      datasetHost: NO_DATASET_HOST,
      runtime,
      modelServer,
      store,
      ...FAKE_VM,
      stateFs: (await import('../../src/daemon/state/index.js')).nodeStateFs,
      insideGitTree: () => Promise.resolve(false),
      fetch,
      ...deps,
    },
    heartbeatMs: 1_000,
    chatTimeoutMs: 1_000,
    schedule: new ManualSchedule().schedule,
    lifetime: TEST_LIFETIME,
    portal: await portalStub(),
    ...over,
  };
  const daemon = await startDaemon(props);
  const services = present(servicesOf(), "the boot's module services");
  const { credential } = JSON.parse(await readFile(paths.daemonFile, 'utf8')) as { credential: string };
  const api = (path: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${String(daemon.port)}${path}`, {
      headers: { authorization: `Bearer ${credential}` },
    });
  return { home, paths, root, logger, runtime, modelServer, store, daemon, services, api };
}

/** Each double's record: the runtime's calls, the model servers' (swept, served, unloaded, stopped) and the store's fetches. */
export const doubles = (u: { runtime: FakeRuntime; modelServer: FakeModelServer; store: FakeStore }) => ({
  calls: u.runtime.calls,
  reclaimed: u.modelServer.reclaimed,
  served: u.modelServer.served,
  unloadCalls: u.modelServer.unloadCalls,
  stoppedIdle: u.modelServer.stoppedIdle,
  stopped: u.modelServer.stopped,
  ensured: u.store.ensured,
});

/** The doubles once a daemon has stopped, nothing asked of them between: the start's reclaim and prune, the stop's reclaim. */
export const STOPPED = {
  calls: ['reclaim', 'pruneImages', 'reclaim'],
  reclaimed: 1,
  served: [],
  unloadCalls: [],
  stoppedIdle: [],
  stopped: 1,
  ensured: [],
};
