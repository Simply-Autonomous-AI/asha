// `asha --server` as its own process for tests/integration/daemon-exit.test.ts: runCli's own --server, through
// process-context.ts's context as dist/src/cli/main.js makes it (this process's signals, its exit, its event loop),
// with the integration tier's fakes for the VM, the containers and the model server, and the relay's socket opened to
// the test's LoopbackAppSync instead of the stage's Event API. Cloud Connect is on: ASHA_HOME is a home the test bound
// to its stand-in mint (tests/helpers/stand-in-mint.ts), whose loopback address this process allows.
//
// Run by the test as `node --experimental-transform-types --import ./tools/demos/register.mjs <this file>`, never
// imported. ASHA_EXIT_CHILD holds, as JSON, the installation root (a fixture tree with a package.json and a compiled
// file, as a build leaves one), the portal's stub folders and the LoopbackAppSync's port.

import { execFile, spawn } from 'node:child_process';
import { isatty } from 'node:tty';

import { runCli } from '../../src/cli/commands.js';
import { cliContext } from '../../src/cli/process-context.js';
import { allowLoopbackCloud } from '../../src/daemon/cloud/client.js';
import { openRelaySocket } from '../../src/daemon/cloud/index.js';
import type { PortalFolders } from '../../src/daemon/portal/index.js';
import { startDaemon } from './agreed-daemon.js';
import {
  FAKE_VM,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  NO_DATASET_HOST,
  REAL_PROCESSES,
  REAL_STATE,
} from './daemon-fakes.js';
import { MINT_HOSTS } from './stand-in-mint.js';

const config = JSON.parse(process.env['ASHA_EXIT_CHILD'] ?? '') as {
  readonly root: string;
  readonly portal: PortalFolders;
  readonly appsyncPort: number;
};

allowLoopbackCloud(true);
const ctx = cliContext(process, { self: import.meta.filename, root: config.root }, { spawn, execFile, isatty });
process.exitCode = await runCli(['--server'], {
  ...ctx,
  dependencies: () => ({
    ...REAL_PROCESSES,
    datasetHost: NO_DATASET_HOST,
    runtime: new FakeRuntime('127.0.0.1'),
    modelServer: new FakeModelServer('http://127.0.0.1:1'),
    store: new FakeStore(),
    ...REAL_STATE,
    ...FAKE_VM,
    fetch: globalThis.fetch,
    relaySocket: (url, protocols) =>
      openRelaySocket(
        url.replace(`wss://${MINT_HOSTS.realtime}`, `ws://127.0.0.1:${String(config.appsyncPort)}`),
        protocols,
      ),
  }),
  // The portal's page is the test's stub, as every integration daemon's is: this installation has none built.
  startDaemon: (props) => startDaemon({ ...props, portal: config.portal }),
});
