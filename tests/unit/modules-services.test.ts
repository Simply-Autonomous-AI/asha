// createModuleServices as the composition root builds it (docs/plans/archive/host-pack-auto-install.md R5): the install
// command the services hand a launch's refusal, and the one the plugin runner names when a pack's environment image is
// not built — `modules/<id>` for a module the tree ships, the folder described for any other (the code review's
// R1-COVERAGE-002: neither closure was called through createModuleServices).

import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { appendOpen, createModuleServices } from '../../src/daemon/modules/index.js';
import type { InstalledModule } from '../../src/daemon/modules/images.js';
import type { SecretStore } from '../../src/daemon/secrets/index.js';
import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { FakeRuntime } from '../helpers/daemon-fakes.js';
import { RecordingLogger } from '../helpers/fakes.js';
import {
  FakeHostHoldings,
  pythonEnv,
  pythonPackFiles,
  pythonPackManifest,
  TestTimers,
  writeModuleDir,
} from '../helpers/modules.js';
import { DEFAULT_CHANNEL_BOUNDS } from '../../src/shared/allowance.js';

/** A pack's one command, run in its container environment `c`. */
const RUN: TeamPackManifest['commands'][number] = {
  name: 'run',
  env: 'c',
  description: 'Runs it.',
  classes: [],
  timeoutMs: 60_000,
  prefix: ['python', '-I', '-B', '/opt/asha/checks/run.py'],
  fixed: [],
  arguments: {},
  required: [],
};

/** RUN as a host command, on the server of the pack's host environment `h`. */
const RUN_H: TeamPackManifest['commands'][number] = { ...RUN, env: 'h', prefix: [] };

/** The host places a test gives the services apart from the home: the checkout, the model cache and the user's home. */
interface Places {
  readonly root: string;
  readonly modelsDir: string;
  readonly userHome: string;
}

/** What `pythonHostEnv` fails with when the test gives `places`: a path in each of them. */
const placesError = (p: Places): Error =>
  new Error(
    `no lock at ${join(p.root, 'modules', 'pack_h', 'python', 'h', 'requirements.lock')}, ` +
      `no venv in ${p.modelsDir}python-x, ` +
      `no socket at ${join(p.userHome, 'Library', 'Containers', 'b', 'Data', 'python.sock')}`,
  );

async function services(treeIds: ReadonlySet<string>, places?: Places) {
  const home = await mkdtemp(join(tmpdir(), 'asha-services-'));
  const runtime = new FakeRuntime('127.0.0.1');
  const logger = new RecordingLogger();
  const imagesAsked: [string, string][] = [];
  const hostEnvAsked: [string, string][] = [];
  const serverCalls: string[] = [];
  const imagePresent = runtime.imagePresent.bind(runtime);
  runtime.imagePresent = (repository, digest) => {
    imagesAsked.push([repository, digest]);
    return imagePresent(repository, digest);
  };
  const built = createModuleServices({
    runtime,
    root: places?.root ?? home,
    paths: harnessPaths({ ASHA_HOME: home, ...(places === undefined ? {} : { ASHA_MODELS_DIR: places.modelsDir }) }),
    ashaHome: home,
    userHome: places?.userHome ?? dirname(home),
    logger,
    installed: new Map(),
    files: {
      boundsOf: () => DEFAULT_CHANNEL_BOUNDS,
      readForPlugin: () => Promise.reject(new Error('no space read in these tests')),
      writeFromPlugin: () => Promise.reject(new Error('no space write in these tests')),
    },
    secrets: { allValues: () => Promise.resolve([]) } as unknown as SecretStore,
    setTimer: new TestTimers().setTimer,
    now: () => 1_000,
    pythonServer: {
      call: (_env, command) => {
        serverCalls.push(command);
        return Promise.reject(new Error('no host server in these tests'));
      },
    },
    hostHoldings: new FakeHostHoldings(),
    pythonHostEnv: (plugin, env) => {
      hostEnvAsked.push([plugin.manifest.id, env]);
      return Promise.reject(
        places === undefined ? new Error('no host environment in these tests') : placesError(places),
      );
    },
    hostBundlePresent: () => Promise.resolve(false),
    installBudgetGiB: () => Promise.reject(new Error('no laddered pack in these tests')),
    treeIds,
    online: () => true,
    appendOpen,
  });
  return { home, runtime, logger, imagesAsked, hostEnvAsked, serverCalls, built };
}

/** A TeamPack `id` with RUN in its container environment, as it is installed. */
async function pack(id: string): Promise<InstalledModule> {
  const dir = await writeModuleDir(
    { ...pythonPackManifest(id, [pythonEnv('c', 'container')]), commands: [RUN] },
    // A lock as an install accepts it: each distribution pinned by its hash.
    { ...pythonPackFiles(['c']), 'python/c/requirements.lock': `numpy==2.3.4 \\\n  --hash=sha256:${'a'.repeat(64)}\n` },
  );
  const file = join(dir, 'module.json');
  return { manifest: parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, id), dir };
}

describe('createModuleServices: the install command (host-pack-auto-install R5)', () => {
  it("the services' command names modules/<id> for a tree module, and describes the folder of any other", async () => {
    const { built } = await services(new Set(['pack_tree']));
    expect([built.installCommand('pack_tree'), built.installCommand('pack_else')]).toEqual([
      'asha --install-module path=modules/pack_tree --yes',
      'asha --install-module path=<the folder holding module pack_else> --yes',
    ]);
  });

  it("the plugin runner's refusal of an unbuilt environment image names the same command", async () => {
    const { built, logger, imagesAsked, runtime } = await services(new Set(['pack_tree']));
    const call = async (id: string) =>
      built.plugins.call({
        agent: 'ops-1',
        channel: 'main',
        plugin: await pack(id),
        command: RUN,
        arguments: {},
        roots: [],
        consequential: false,
        abandon: new AbortController().signal,
      });
    const treeDetail =
      'the image of environment c of pack pack_tree is not built: asha --install-module path=modules/pack_tree --yes builds it (docs/plans/archive/nonneural-3d-modeler.md R4)';
    const elseDetail =
      'the image of environment c of pack pack_else is not built: asha --install-module path=<the folder holding module pack_else> --yes builds it (docs/plans/archive/nonneural-3d-modeler.md R4)';
    expect([await call('pack_tree'), await call('pack_else')]).toEqual([
      { ok: false, reason: 'module_unavailable', detail: treeDetail, logged: true },
      { ok: false, reason: 'module_unavailable', detail: elseDetail, logged: true },
    ]);
    // The image asked by its tag: the digest over the fixture's lock, its one wheel's hash and no checks/, worked out
    // with shasum apart from the code (sha256 of the lock's text, NUL, `numpy==2.3.4:<64 a>` and a newline, NUL).
    const digest = 'sha256:36e806424ed3b7162effc4fc41db47d42353b1e0aaf092eecf28edca06031b6f';
    expect(imagesAsked).toEqual([
      ['asha-env-pack_tree-c', digest],
      ['asha-env-pack_else-c', digest],
    ]);
    expect(runtime.plugins).toEqual([]);
    // Each refusal's one line, whole: no path read or written, no time passed, the arguments `{}`'s sha256.
    const failed = (plugin: string, error: string) => ({
      level: 'error',
      event: 'plugin.failed',
      fields: {
        agent: 'ops-1',
        plugin,
        command: 'run',
        argumentsSha256: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
        pathsIn: [],
        pathsBack: [],
        durationMs: 0,
        outcome: 'module_unavailable',
        reason: 'module_unavailable',
        error: new Error(error),
      },
    });
    expect(logger.entries).toEqual([failed('pack_tree', treeDetail), failed('pack_else', elseDetail)]);
  });
});

describe("createModuleServices: the plugin runner's host places (R3-SECURITY-001)", () => {
  it("names the checkout, the model cache and the user's home to the agent as <asha>, $ASHA_MODELS_DIR and ~", async () => {
    const base = await mkdtemp(join(tmpdir(), 'asha-places-'));
    // The cache given with a trailing separator, as ASHA_MODELS_DIR may be: its paths are named all the same.
    const places = { root: join(base, 'checkout'), modelsDir: `${join(base, 'cache')}/`, userHome: join(base, 'user') };
    const { built, logger, imagesAsked, hostEnvAsked, serverCalls, runtime } = await services(new Set(), places);
    const dir = await writeModuleDir(
      { ...pythonPackManifest('pack_h', [pythonEnv('h', 'host')]), commands: [RUN_H] },
      pythonPackFiles(['h']),
    );
    const file = join(dir, 'module.json');
    const outcome = await built.plugins.call({
      agent: 'ops-1',
      channel: 'main',
      plugin: { manifest: parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, 'pack_h'), dir },
      command: RUN_H,
      arguments: {},
      roots: [],
      consequential: false,
      abandon: new AbortController().signal,
    });
    expect(outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail:
        'no lock at <asha>/modules/pack_h/python/h/requirements.lock, no venv in $ASHA_MODELS_DIR/python-x, ' +
        'no socket at ~/Library/Containers/b/Data/python.sock',
      logged: true,
    });
    // The environment was asked for once, by the pack and its env; nothing else was asked or run.
    expect(hostEnvAsked).toEqual([['pack_h', 'h']]);
    expect([serverCalls, imagesAsked, runtime.plugins]).toEqual([[], [], []]);
    // The call's one line, whole: the log keeps the host's own detail.
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'plugin.failed',
        fields: {
          agent: 'ops-1',
          plugin: 'pack_h',
          command: 'run',
          argumentsSha256: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
          pathsIn: [],
          pathsBack: [],
          durationMs: 0,
          outcome: 'module_unavailable',
          reason: 'module_unavailable',
          error: placesError(places),
        },
      },
    ]);
  });
});

describe('appendOpen (agent-modules R14)', () => {
  it('opens the audit file to append, made with the mode given', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-append-'));
    const path = join(dir, 'audit.jsonl');
    for (const line of ['one\n', 'two\n']) {
      const handle = await appendOpen(path, 'a', 0o600);
      await handle.write(line);
      await handle.close();
    }
    expect([await readFile(path, 'utf8'), await readdir(dir), (await stat(path)).mode & 0o777]).toEqual([
      'one\ntwo\n',
      ['audit.jsonl'],
      0o600,
    ]);
  });
});
