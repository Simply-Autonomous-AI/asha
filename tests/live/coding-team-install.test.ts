// `npm run live:modules -- tests/live/coding-team-install.test.ts` (docs/plans/archive/coding-team.md R36, R37; A34's live
// part): the coding team's install, run for real against the three registries, the one way a suite reaches a vendor
// (rules/gate-and-tests.md). It loads no model. For each manager, one pinned package — `is-number` 7.0.0 by npm,
// `six` 1.17.0 by pip — is installed by the daemon's own runInstall into a fixture's workspace and packages volumes in
// asha's own VM: the inputs read out of a director container, the fetch container on the module host's fetch network
// through the egress proxy with R35's three hosts, the build container with no network. Expected: both stages exit 0;
// the package is in the workspace volume; the proxy's log names only the three hosts; every recorded stage spec mounts
// volumes alone, no host path; and both volumes are gone after the stop. Holds the home's daemon.lock (no daemon may
// run meanwhile: both would set up the same egress network) and reclaims what it made.

import { randomBytes } from 'node:crypto';
import { execFile, type ExecFileException } from 'node:child_process';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { productionDependencies } from '../../src/daemon/compose.js';
import { removeStagedTree, StagedContexts, stageAgentImage } from '../../src/daemon/images/index.js';
import { JsonLinesLogger } from '../../src/daemon/log.js';
import {
  appendOpen,
  createModuleServices,
  loadInstalledModules,
  realSetTimer,
} from '../../src/daemon/modules/index.js';
import { installCommand, treeModuleIds } from '../../src/daemon/modules/install-command.js';
import { acquirePidLock } from '../../src/daemon/process/pid-lock.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { FileSecretStore } from '../../src/daemon/secrets/index.js';
import {
  runInstall,
  stopInstall,
  type InstallContainerSpec,
  type InstallRuntime,
  type InstallTarget,
} from '../../src/daemon/workspace/install.js';
import { WorkspaceVolumes } from '../../src/daemon/workspace/volumes.js';
import { DEFAULT_CHANNEL_BOUNDS } from '../../src/shared/allowance.js';
import { PACK_REGISTRY_HOSTS } from '../../src/shared/modules.js';
import { ensureHome, harnessPaths, insideGitTree } from '../../src/shared/paths.js';
import { parseImageManifest } from '../../src/shared/tools.js';
import type { InstallRequest } from '../../src/shared/workspace.js';
import { ashaDockerHost } from '../helpers/asha-vm.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIRECTOR = 'coding-team-director';
/** Each docker call's bound in the test's own setup and checks. */
const DOCKER_MS = 120_000;
/** Each install's bound, both stages together: R36's ceiling is 1,800,000 ms; one small package takes seconds. */
const INSTALL_MS = 600_000;

/** The npm fixture: `is-number` 7.0.0, its integrity as the registry gives it (read 2026-11-27). */
const NPM_FILES: Readonly<Record<string, string>> = {
  'package.json': `${JSON.stringify({ name: 'live-npm', version: '1.0.0', dependencies: { 'is-number': '7.0.0' } }, null, 2)}\n`,
  'package-lock.json': `${JSON.stringify(
    {
      name: 'live-npm',
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'live-npm', version: '1.0.0', dependencies: { 'is-number': '7.0.0' } },
        'node_modules/is-number': {
          version: '7.0.0',
          resolved: 'https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz',
          integrity: 'sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==',
          engines: { node: '>=0.12.0' },
        },
      },
    },
    null,
    2,
  )}\n`,
};
/** The pip fixture: `six` 1.17.0, its wheel's sha256 as PyPI gives it (read 2026-11-27). */
const PIP_FILES: Readonly<Record<string, string>> = {
  'requirements.txt': 'six==1.17.0 --hash=sha256:4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274\n',
};

function execCode(error: ExecFileException | null): number {
  if (error === null) return 0;
  return typeof error.code === 'number' ? error.code : -1;
}

it('installs one pinned package with each manager into a fixture’s volumes, through the three hosts alone', async () => {
  const paths = harnessPaths(process.env);
  await ensureHome(paths);
  await mkdir(paths.logsDir, { recursive: true });
  const logFile = join(paths.logsDir, `live-coding-team-install-${randomBytes(4).toString('hex')}.jsonl`);
  const logger = new JsonLinesLogger({
    file: logFile,
    echo: (line) => process.stderr.write(`${line}\n`),
    clock: () => new Date(),
  });
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };
  const release = await acquirePidLock({ file: paths.daemonLock, pid: process.pid, isAlive, logger });
  const staging = await mkdtemp(join(tmpdir(), 'asha-live-coding-team-install-'));
  try {
    const dependencies = productionDependencies(paths, logger);
    const runtime = dependencies.runtime;
    await runtime.ensureReady(9);
    const dockerHost = await ashaDockerHost(new ExecCommandRunner());
    const docker = (args: readonly string[]): Promise<{ code: number; out: string; err: string }> =>
      new Promise((resolve) =>
        execFile(
          'docker',
          [...args],
          { env: { ...process.env, DOCKER_HOST: dockerHost }, timeout: DOCKER_MS },
          (error, stdout, stderr) => {
            resolve({ code: execCode(error), out: stdout, err: stderr });
          },
        ),
      );
    const must = async (args: readonly string[]): Promise<string> => {
      const ran = await docker(args);
      if (ran.code !== 0) throw new Error(`docker ${args.join(' ')} exited ${String(ran.code)}: ${ran.err}`);
      return ran.out;
    };

    // The director's image, staged and built as a launch builds it.
    const imageDir = join(ROOT, 'images', DIRECTOR);
    const manifestFile = join(imageDir, 'image.json');
    const staged = await stageAgentImage({
      root: ROOT,
      image: {
        name: DIRECTOR,
        dir: imageDir,
        repository: `asha-image-${DIRECTOR}`,
        manifest: parseImageManifest(JSON.parse(await readFile(manifestFile, 'utf8')) as unknown, manifestFile),
      },
      stagingParent: staging,
      contexts: new StagedContexts(),
      ...(dependencies.vendor === undefined ? {} : { vendor: dependencies.vendor }),
    });
    let image: string;
    try {
      image = (await runtime.ensureImage(staged.spec)).tag;
    } finally {
      await staged.cleanup();
    }

    // The module host, as the daemon composes it, for its fetch network and egress proxy.
    const treeIds = await treeModuleIds(ROOT);
    const installed = await loadInstalledModules(paths.modulesDir, logger, (m) => installCommand(m, treeIds), treeIds);
    const services = createModuleServices({
      installBudgetGiB: () => Promise.reject(new Error('no laddered pack in the live install')),
      runtime,
      root: ROOT,
      paths,
      ashaHome: paths.home,
      userHome: homedir(),
      logger,
      installed,
      treeIds,
      files: {
        boundsOf: () => DEFAULT_CHANNEL_BOUNDS,
        readForPlugin: () => Promise.reject(new Error('the live install runs no command plugin')),
        writeFromPlugin: () => Promise.reject(new Error('the live install runs no command plugin')),
      },
      secrets: new FileSecretStore({
        home: paths.home,
        dir: paths.secretsDir,
        logger,
        pid: process.pid,
        isAlive,
        insideGitTree,
      }),
      setTimer: realSetTimer,
      now: () => Date.now(),
      online: () => false,
      appendOpen,
      pythonServer: { call: () => Promise.reject(new Error('no host server in this test')) },
      hostHoldings: { completed: () => undefined, held: () => [] },
      pythonHostEnv: () => Promise.reject(new Error('no host environment in this test')),
      hostBundlePresent: () => Promise.resolve(false),
    });
    const networks = {
      open: (run: string, hosts: readonly string[]) => services.host.openFetch(run, hosts),
      close: (run: string) => services.host.closeFetch(run),
    };
    // Every stage spec the install asks for, kept to check its mounts.
    const specs: InstallContainerSpec[] = [];
    const recording: InstallRuntime = {
      removeContainer: (name) => runtime.removeContainer(name),
      copyOut: (container, path, onChunk) => runtime.copyOut(container, path, onChunk),
      runStage: (spec, input, timeoutMs, maxOutputBytes, signal) => {
        specs.push(spec);
        return runtime.runStage(spec, input, timeoutMs, maxOutputBytes, signal);
      },
    };
    const volumes = new WorkspaceVolumes({
      runtime,
      logger,
      homeId: paths.homeId,
      random: (bytes) => randomBytes(bytes).toString('hex'),
    });

    const installOne = async (
      manager: InstallRequest['manager'],
      files: Readonly<Record<string, string>>,
      installedFile: string,
    ): Promise<void> => {
      const made = await volumes.create({ channel: 'live', team: 'coding_team' });
      const director = `asha-${paths.homeId}-live-director-${made.run}`;
      try {
        // The fixture's files written into the workspace volume as uid 1001, then a director container holding it.
        const writes = Object.entries(files)
          .map(([name, text]) => `printf '%s' '${text.replaceAll("'", "'\\''")}' > /repo/${name}`)
          .join(' && ');
        await must([
          'run',
          '--rm',
          '--network',
          'none',
          '--user',
          '1001:1001',
          '--label',
          `asha.home=${paths.homeId}`,
          '-v',
          `${made.workspace}:/repo`,
          '--entrypoint',
          '/bin/sh',
          image,
          '-c',
          writes,
        ]);
        await must([
          'create',
          '--name',
          director,
          '--label',
          `asha.home=${paths.homeId}`,
          '-v',
          `${made.workspace}:/repo`,
          image,
        ]);
        const target: InstallTarget = {
          run: made.run,
          director,
          image,
          workspace: made.workspace,
          packages: made.packages,
          hosts: PACK_REGISTRY_HOSTS,
        };
        const answer = await runInstall({ runtime: recording, networks, logger, homeId: paths.homeId }, target, {
          manager,
          inputs: Object.keys(files),
          timeoutMs: INSTALL_MS,
        });
        expect([manager, answer.fetch.exit, answer.build?.exit]).toEqual([manager, 0, 0]);
        expect(
          await must([
            'run',
            '--rm',
            '--network',
            'none',
            '--label',
            `asha.home=${paths.homeId}`,
            '-v',
            `${made.workspace}:/repo:ro`,
            '--entrypoint',
            '/bin/sh',
            image,
            '-c',
            `test -f /repo/${installedFile} && echo present`,
          ]),
        ).toBe('present\n');
      } finally {
        await stopInstall({ runtime, networks, homeId: paths.homeId }, made.run, new AbortController());
        await docker(['rm', '--force', director]);
        await volumes.removeRun('live', made.run);
      }
      // Both volumes are gone after the stop.
      expect((await docker(['volume', 'inspect', made.workspace])).code).not.toBe(0);
      expect((await docker(['volume', 'inspect', made.packages])).code).not.toBe(0);
    };

    await installOne('npm', NPM_FILES, 'node_modules/is-number/package.json');
    await installOne('pip', PIP_FILES, '.venv/lib/python3.14/site-packages/six.py');
    // Each stage's spec mounted the run's volumes alone, never a host path.
    expect(specs).toHaveLength(4);
    expect(specs.flatMap((s) => s.mounts).every((m) => !m.volume.startsWith('/') && !m.volume.includes(':'))).toBe(
      true,
    );
    // The proxy's log for the fetch networks names only the three hosts, and at least one was reached.
    const lines = (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event?: string; fields?: Record<string, unknown> } & Record<string, unknown>);
    const egress = lines.filter((l) => l.event === 'egress.connection' || l.event === 'egress.refused');
    const hosts = new Set(egress.map((l) => String((l.fields ?? l)['host'])));
    expect(hosts.size).toBeGreaterThan(0);
    expect([...hosts].filter((h) => !PACK_REGISTRY_HOSTS.includes(h))).toEqual([]);
    expect(egress.filter((l) => l.event === 'egress.refused')).toEqual([]);
    // The daemon's stop (compose.ts, stopDaemon) tells the module host the reclaim begins before it runs it, so the
    // proxy's removal is not logged as a failure; the first runs' logs held `module.failed` ("exited with code 137")
    // from this reclaim, which the host had not been told of.
    services.host.reclaimBegins();
    await runtime.reclaim();
    const after = (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(after.filter((l) => l['level'] === 'error')).toEqual([]);
  } finally {
    // The staged context is immutable (debt D322): removed as the daemon removes one.
    await removeStagedTree(staging);
    await release();
  }
});
