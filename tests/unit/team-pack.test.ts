// The team pack (docs/plans/archive/nonneural-3d-modeler.md R1–R3; A1–A3): the TeamPack manifest's closed schema, the installer's pack
// checks, and Definitions' pack roots with the two-roots refusal.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  ManifestInvalid,
  parseModuleManifest,
  type ModuleManifest,
  type TeamPackManifest,
} from '../../src/shared/modules.js';
import { MAX_CAPTURE_BYTES, PluginRunner } from '../../src/daemon/modules/plugins.js';
import {
  checkLaunchModules,
  ModuleRefused,
  TURN_OVERHEAD_MS,
  type InstalledModule,
  type LaunchModules,
} from '../../src/daemon/modules/index.js';
import type { PluginContainer, PluginSpec } from '../../src/daemon/container-runtime/index.js';
import type { Recipe } from '../../src/daemon/definitions/index.js';
import { DefinitionError, Definitions } from '../../src/daemon/definitions/index.js';
import { TeamDefinitionError } from '../../src/daemon/definitions/teams.js';
import { loadPackRoots } from '../../src/daemon/definitions/packs.js';
import {
  InstallRefused,
  installModule,
  removeModuleDirectory,
  type InstallProps,
} from '../../src/daemon/modules/install.js';
import type { Logger } from '../../src/daemon/log.js';
import { ModelCacheCorrupt, treeDigest } from '../../src/daemon/model-store/index.js';
import { packTeamResidents } from '../../src/daemon/modules/host-catalogue.js';
import { ladderBudgetGiB } from '../../src/daemon/modules/ladder.js';
import { packRuntime } from '../../src/daemon/modules/pack-runtime.js';
import type { SetTimer } from '../../src/daemon/modules/host.js';
import { hostBundleOf } from '../../src/daemon/python/bundle.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { FakeRuntime } from '../helpers/daemon-fakes.js';
import { FakeFetch, FakeRunner, RecordingLogger, ok } from '../helpers/fakes.js';
import { homebrewPythonKeg } from '../helpers/host-platform.js';
import { oneArgument, toolModuleManifest, writeModuleDir } from '../helpers/modules.js';
import { DEFAULT_CHANNEL_BOUNDS } from '../../src/shared/allowance.js';

/** The Homebrew-shaped Python keg the venvs below were made from (a Linux machine has no /opt/homebrew). */
const brewKeg = homebrewPythonKeg();

/** The install command for a module the tree ships, as the daemon composes it (host-pack-auto-install R5). */
const TREE_COMMAND = (id: string): string => `asha --install-module path=modules/${id} --yes`;

const sha = (content: string): string => createHash('sha256').update(content).digest('hex');

const HASH = 'a'.repeat(64);
const LOCK = `manifold3d==3.5.4 \\\n  --hash=sha256:${HASH}\nnumpy==2.4.4 \\\n  --hash=sha256:${HASH}\n`;
const LICENCES = JSON.stringify([
  {
    distribution: 'manifold3d',
    version: '3.5.4',
    licence: 'Apache-2.0',
    url: 'https://example.com/m',
    read: '2026-10-25',
  },
  {
    distribution: 'numpy',
    version: '2.4.4',
    licence: 'BSD-3-Clause',
    url: 'https://example.com/n',
    read: '2026-10-25',
  },
]);

/** A valid TeamPack manifest's fields; `files` is added by the caller (writeModuleDir hashes the real ones). */
function teamPackManifest(): Record<string, unknown> {
  return {
    id: 'pack_test',
    kind: 'TeamPack',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-25' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [
      {
        id: 'csg',
        mode: 'container',
        python: '3.14',
        lock: 'python/csg/requirements.lock',
        licences: 'python/csg/licences.json',
        limits: { memoryGiB: 4, cpus: 2 },
      },
    ],
    commands: [
      {
        name: 'spec_write',
        description: 'Validates and writes the build spec.',
        classes: [],
        timeoutMs: 60_000,
        env: 'csg',
        prefix: ['python', '-I', '-B', '/opt/asha/checks/spec.py'],
        arguments: {
          build: { type: 'path', mode: 'write', description: 'The build folder.' },
          spec: { type: 'string', pattern: '^\\{[\\s\\S]{0,5999}$', description: 'The spec JSON.' },
        },
      },
    ],
  };
}

/** The files a valid pack holds, keyed by path. */
function teamPackFiles(): Record<string, string> {
  return {
    'team.json': sha('{}'),
    'designer.json': sha('{}'),
    'python/csg/requirements.lock': sha(LOCK),
    'python/csg/licences.json': sha(LICENCES),
    'checks/spec.py': sha('x'),
  };
}

/** The tree: its catalogue/ holds the chat model the fixture team's member names. */
const REPO = fileURLToPath(new URL('../..', import.meta.url));

describe('the TeamPack manifest (R1; A1)', () => {
  it('parses a pack with python[] and commands[]', () => {
    // The parsed manifest whole: each field as given, and the command's parser-filled ones (fixed, recursive, required).
    expect(parseModuleManifest({ ...teamPackManifest(), files: teamPackFiles() }, 'module.json')).toEqual({
      id: 'pack_test',
      version: '0.1.0',
      files: teamPackFiles(),
      licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-25' },
      hosts: [],
      secrets: [],
      cost: { model: 'local' },
      kind: 'TeamPack',
      python: [
        {
          id: 'csg',
          mode: 'container',
          python: '3.14',
          lock: 'python/csg/requirements.lock',
          licences: 'python/csg/licences.json',
          limits: { memoryGiB: 4, cpus: 2 },
        },
      ],
      commands: [
        {
          name: 'spec_write',
          description: 'Validates and writes the build spec.',
          classes: [],
          timeoutMs: 60_000,
          prefix: ['python', '-I', '-B', '/opt/asha/checks/spec.py'],
          fixed: [],
          arguments: {
            build: { type: 'path', mode: 'write', recursive: false, description: 'The build folder.' },
            spec: { type: 'string', pattern: '^\\{[\\s\\S]{0,5999}$', description: 'The spec JSON.' },
          },
          required: ['build', 'spec'],
          env: 'csg',
        },
      ],
    });
  });

  it('refuses a pack with tools, a CommandTool with python, and an entry, each naming the field', () => {
    expect(() => parseModuleManifest({ ...teamPackManifest(), tools: [] }, 'module.json')).toThrow(
      new ManifestInvalid('pack_test', 'tools', 'unknown field'),
    );
    expect(() =>
      parseModuleManifest(
        {
          id: 'other_test',
          kind: 'CommandTool',
          version: '1.0.0',
          entry: 'Dockerfile',
          files: { Dockerfile: sha('FROM x') },
          licence: { id: 'MIT', url: 'https://example.com/L', read: '2026-10-25' },
          hosts: [],
          secrets: [],
          cost: { model: 'external-unmetered' },
          executable: {
            name: 'x',
            version: '1',
            licence: { id: 'MIT', url: 'https://example.com/L', read: '2026-10-25' },
            signature: { method: 'm', fingerprint: 'f', verifiedBy: 'v', date: '2026-10-25' },
            archives: { aarch64: { url: 'https://example.com/a', sha256: sha('a'), file: 'a' } },
            env: {},
          },
          commands: [{ name: 'c', description: 'd', classes: [], timeoutMs: 1000, prefix: ['c'], arguments: {} }],
          python: [],
        },
        'module.json',
      ),
    ).toThrow(new ManifestInvalid('other_test', 'python', 'unknown field'));
    expect(() => parseModuleManifest({ ...teamPackManifest(), entry: 'team.json' }, 'module.json')).toThrow(
      new ManifestInvalid('pack_test', 'entry', 'unknown field'),
    );
  });

  it('refuses an environment id Docker refuses in an image name, a consequential command and a wire name past 64 characters (R5-DESIGN-008, -010)', () => {
    for (const envId of ['e_', 'e___f']) {
      const raw = teamPackManifest();
      present(present(raw['python'] as Record<string, unknown>[], 'python')[0], 'python[0]')['id'] = envId;
      present(present(raw['commands'] as Record<string, unknown>[], 'commands')[0], 'commands[0]')['env'] = envId;
      expect(() => parseModuleManifest({ ...raw, files: teamPackFiles() }, 'm')).toThrow(
        `module pack_test: python[0].id: ${JSON.stringify(envId)} cannot be part of the Docker image name asha-env-<pack>-${envId}: it must end in a letter or digit and hold no "___"`,
      );
    }
    const consequential = teamPackManifest();
    present(present(consequential['commands'] as Record<string, unknown>[], 'commands')[0], 'commands[0]')['classes'] =
      ['consequential'];
    expect(() => parseModuleManifest({ ...consequential, files: teamPackFiles() }, 'm')).toThrow(
      'module pack_test: commands[0].classes: tool spec_write is "consequential" but the module lists no host: a consequential tool changes something outside the machine (R11)',
    );
    const longId = `p${'a'.repeat(31)}`;
    const long = teamPackManifest();
    long['id'] = longId;
    present(present(long['commands'] as Record<string, unknown>[], 'commands')[0], 'commands[0]')['name'] =
      `c${'b'.repeat(31)}`;
    expect(() => parseModuleManifest({ ...long, files: teamPackFiles() }, longId)).toThrow(
      `module ${longId}: commands[0].name: module tool ${longId}/c${'b'.repeat(31)}: its wire name ${longId}__c${'b'.repeat(31)} is 66 characters, over 64`,
    );
  });

  it('refuses a command naming an unknown env, a 21,600,001 ms timeout (the cap since video-generation R6), and limits.memoryGiB 9', () => {
    const badEnv = teamPackManifest();
    present(present(badEnv['commands'] as Record<string, unknown>[], 'commands')[0], 'commands[0]')['env'] = 'nope';
    expect(() => parseModuleManifest({ ...badEnv, files: teamPackFiles() }, 'm')).toThrow(
      new ManifestInvalid('pack_test', 'commands[0].env', `"nope" is not one of python[]'s ids`),
    );
    const badTimeout = teamPackManifest();
    present(present(badTimeout['commands'] as Record<string, unknown>[], 'commands')[0], 'commands[0]')['timeoutMs'] =
      21_600_001;
    expect(() => parseModuleManifest({ ...badTimeout, files: teamPackFiles() }, 'm')).toThrow(
      new ManifestInvalid('pack_test', 'commands[0].timeoutMs', 'must be an integer in 1..21600000'),
    );
    const badLimit = teamPackManifest();
    present(present(badLimit['python'] as Record<string, unknown>[], 'python')[0], 'python[0]')['limits'] = {
      memoryGiB: 9,
      cpus: 2,
    };
    expect(() => parseModuleManifest({ ...badLimit, files: teamPackFiles() }, 'm')).toThrow(
      new ManifestInvalid('pack_test', 'python[0].limits.memoryGiB', 'must be an integer in 1..8'),
    );
  });

  it('parses a notice of 1 and of 2,000 characters, and a pack without one has none (licence-agreement R8, A6)', () => {
    for (const notice of ['x', 'n'.repeat(2000)]) {
      const manifest = parseModuleManifest({ ...teamPackManifest(), notice, files: teamPackFiles() }, 'm');
      expect(manifest.kind === 'TeamPack' ? manifest.notice : 'not a pack').toBe(notice);
    }
    const none = parseModuleManifest({ ...teamPackManifest(), files: teamPackFiles() }, 'm');
    expect(none.kind === 'TeamPack' && Object.hasOwn(none, 'notice')).toBe(false);
  });

  it.each([
    ['empty', '', 'module pack_test: notice: must be a non-empty string'],
    ['2,001 characters', 'n'.repeat(2001), 'module pack_test: notice: is 2001 characters, over 2000'],
    ['not a string', 7, 'module pack_test: notice: must be a non-empty string'],
    [
      'holding a direction-changing character',
      'safe \u202e text',
      'module pack_test: notice: holds an invisible or direction-changing character (\\u202e)',
    ],
  ])('refuses a notice %s, naming the field (licence-agreement R8, A6)', (_label, notice, message) => {
    expect(() => parseModuleManifest({ ...teamPackManifest(), notice, files: teamPackFiles() }, 'm')).toThrow(message);
  });

  it("parses an app's page id and name, and a pack without one has none (console-live-fields R2)", () => {
    const app = { page: 'image-generation', name: 'Image Generation' };
    const manifest = parseModuleManifest({ ...teamPackManifest(), app, files: teamPackFiles() }, 'm');
    expect(manifest.kind === 'TeamPack' ? manifest.app : 'not a pack').toEqual(app);
    const none = parseModuleManifest({ ...teamPackManifest(), files: teamPackFiles() }, 'm');
    expect(none.kind === 'TeamPack' && Object.hasOwn(none, 'app')).toBe(false);
    const longest = { page: 'p'.repeat(64), name: 'n'.repeat(64) };
    const most = parseModuleManifest({ ...teamPackManifest(), app: longest, files: teamPackFiles() }, 'm');
    expect(most.kind === 'TeamPack' ? most.app : 'not a pack').toEqual(longest);
  });

  it.each([
    ['a URL for its page', { page: 'https://example.com/x', name: 'A' }],
    ['no name', { page: 'p' }],
    ['a key more', { page: 'p', name: 'A', url: 'https://example.com' }],
    ['a string', 'image-generation'],
  ])(
    'keeps an app with %s as written, so the pack still loads (console-live-fields R2; the plan review M2)',
    (_label, app) => {
      const manifest = parseModuleManifest({ ...teamPackManifest(), app, files: teamPackFiles() }, 'm');
      expect(manifest.kind === 'TeamPack' ? manifest.app : 'not a pack').toEqual(app);
    },
  );

  it('refuses a pack without team.json in files, with hosts, or with a cost model that is not local', () => {
    const files = teamPackFiles();
    delete files['team.json'];
    expect(() => parseModuleManifest({ ...teamPackManifest(), files }, 'm')).toThrow(
      new ManifestInvalid('pack_test', 'files', 'a team pack holds team.json, and it is not in files (R1)'),
    );
    expect(() =>
      parseModuleManifest({ ...teamPackManifest(), hosts: ['example.com'], files: teamPackFiles() }, 'm'),
    ).toThrow(
      new ManifestInvalid(
        'pack_test',
        'hosts',
        '"example.com" is not a package registry a team pack may list: registry.npmjs.org, pypi.org, files.pythonhosted.org (docs/plans/archive/coding-team.md R35)',
      ),
    );
    expect(() =>
      parseModuleManifest({ ...teamPackManifest(), cost: { model: 'free' }, files: teamPackFiles() }, 'm'),
    ).toThrow(
      new ManifestInvalid(
        'pack_test',
        'cost.model',
        `a team pack's cost model is "local" (R1: its models run on this host)`,
      ),
    );
  });
});

describe('the pack installer checks (R2; A2)', () => {
  const logger: Logger = { info() {}, warn() {}, error() {} };
  let homeDir = '';
  let modulesDir = '';
  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'asha-team-pack-home-'));
    modulesDir = join(homeDir, 'modules');
  });
  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true });
  });

  function props(source: string, packRuntime?: InstallProps['packRuntime']): InstallProps {
    return {
      source,
      archive: undefined,
      root: homeDir,
      home: homeDir,
      modulesDir,
      logger,
      packRuntime,
      vm: { ensureRunning: () => Promise.resolve('ready'), vmArchitecture: () => Promise.resolve('aarch64') },
      insideGitTree: () => Promise.resolve(false),
      beforeStaging: async () => {},
      readArchive: async (handle, buffer, length, position) =>
        (await handle.read(buffer, 0, length, position)).bytesRead,
      io: {
        progress: () => {},
        warn: () => {},
        confirm: () => Promise.resolve(true),
      },
    };
  }

  it("a host environment's venv is ensured and its bundle signed after the promotion, the entitlements naming the installed folder, the work folder and each model, logged under the pack (R2 (d), R7)", async () => {
    const srcRoot = join(homeDir, 'src');
    const dir = join(srcRoot, 'pack_test');
    await mkdir(join(dir, 'python', 'mesh'), { recursive: true });
    await writeFile(join(dir, 'python', 'mesh', 'requirements.lock'), LOCK);
    await writeFile(join(dir, 'python', 'mesh', 'licences.json'), LICENCES);
    const hostManifest = {
      ...teamPackManifest(),
      python: [
        {
          id: 'mesh',
          mode: 'host',
          python: '3.14',
          lock: 'python/mesh/requirements.lock',
          licences: 'python/mesh/licences.json',
          memoryGiB: 12,
          serve: { entry: 'python/mesh/serve.py' },
        },
      ],
      commands: [
        {
          ...(teamPackManifest()['commands'] as Record<string, unknown>[])[0],
          env: 'mesh',
          prefix: [],
        },
      ],
      files: {
        'team.json': sha('{}'),
        'designer.json': sha('{}'),
        'python/mesh/requirements.lock': sha(LOCK),
        'python/mesh/licences.json': sha(LICENCES),
        'python/mesh/serve.py': sha('serve'),
        'checks/spec.py': sha('x'),
      },
    };
    await writeFile(join(dir, 'python', 'mesh', 'serve.py'), 'serve');
    const team = JSON.stringify({
      id: 'pack_test',
      description: 'A test pack.',
      entry: 'designer',
      members: [{ name: 'designer', recipe: 'designer.json' }],
    });
    const recipe = JSON.stringify({
      id: 'designer',
      image: 'default-image',
      description: 'The designer.',
      prompt: 'Design.',
      model: 'qwen3-8b-q4_k_m',
      startupTimeoutMs: 60_000,
      messageTimeoutMs: 300_000,
      chat: {},
      tools: ['read_file'],
      modules: ['pack_test/spec_write'],
    });
    await writeModuleDir(
      hostManifest,
      {
        'team.json': team,
        'designer.json': recipe,
        'python/mesh/requirements.lock': LOCK,
        'python/mesh/licences.json': LICENCES,
        'python/mesh/serve.py': 'serve',
        'checks/spec.py': 'x',
      },
      srcRoot,
    );
    // Every call of each double, with all its arguments.
    const seen: {
      venvs: unknown[][];
      signed: unknown[];
      catalogues: unknown[][];
    } = {
      venvs: [],
      signed: [],
      catalogues: [],
    };
    const packRuntime: InstallProps['packRuntime'] = {
      images: {} as never,
      imagePresent: () => Promise.resolve(true),
      downloadWheels: () => Promise.reject(new Error('no container environment')),
      ensureImage: () => Promise.reject(new Error('no container environment')),
      ensureHostVenv: async (lockText, python, env) => {
        seen.venvs.push([lockText, python, env]);
        const venv = join(
          homeDir,
          'models',
          `python-${createHash('sha256').update(lockText).digest('hex').slice(0, 12)}`,
        );
        await mkdir(venv, { recursive: true });
        // The venv's pyvenv.cfg, as a real one names the Homebrew keg its interpreter came from.
        await writeFile(join(venv, 'pyvenv.cfg'), `home = ${brewKeg.pyvenvHome}\n`);
        return { venv, found: false };
      },
      signHostBundle: (signed) => {
        seen.signed.push(signed);
        return Promise.resolve();
      },
      installBudgetGiB: () => Promise.reject(new Error('this pack declares no ladder')),
      // One mesh model the environment names, verified into the cache (the store's work; here a folder made).
      ensureHostModels: async (catalogueDir, env) => {
        seen.catalogues.push([catalogueDir, env]);
        await mkdir(modelDir, { recursive: true });
        return [{ id: 'triposplat', dir: modelDir, status: 'cached' }];
      },
    };
    const modelDir = join(homeDir, 'models', 'sha256-0123456789abcdef');
    // A download that fails is before the promotion (host-pack-auto-install R7): it leaves no installed pack for a
    // start to take for current, and no bundle signed.
    const failure = new Error('the Hub did not answer');
    const lockSha256 = createHash('sha256').update(LOCK).digest('hex');
    const venv = join(homeDir, 'models', `python-${lockSha256.slice(0, 12)}`);
    const failedLog = new RecordingLogger();
    await expect(
      installModule({
        ...props(dir, { ...packRuntime, ensureHostModels: () => Promise.reject(failure) }),
        logger: failedLog,
      }),
    ).rejects.toBe(failure);
    expect({
      installed: await readdir(modulesDir).catch((e: unknown) => (e as NodeJS.ErrnoException).code),
      venvs: seen.venvs,
      signed: seen.signed,
      logged: failedLog.entries,
    }).toEqual({
      installed: 'ENOENT',
      venvs: [[LOCK, '3.14', 'mesh']],
      signed: [],
      // The venv built before the download; the failure is the caller's to log.
      logged: [{ level: 'info', event: 'module.venv_built', fields: { module: 'pack_test', env: 'mesh', venv } }],
    });
    seen.venvs = [];
    const recording = new RecordingLogger();
    const io = { progress: [] as string[], warn: [] as string[], confirmed: [] as string[] };
    await installModule({
      ...props(dir, packRuntime),
      logger: recording,
      io: {
        progress: (line) => io.progress.push(line),
        warn: (line) => io.warn.push(line),
        confirm: (summary) => {
          io.confirmed.push(summary);
          return Promise.resolve(true);
        },
      },
    });
    // The venv ensured once with the lock, the environment's Python and its id; the models from the source's
    // catalogue, read before the promotion, for that environment; the bundle signed once, whole.
    expect({ venvs: seen.venvs, catalogues: seen.catalogues, signed: seen.signed }).toEqual({
      venvs: [[LOCK, '3.14', 'mesh']],
      catalogues: [[join(dir, 'catalogue'), 'mesh']],
      signed: [
        {
          venv,
          ...(await hostBundleOf(venv, homeDir, 'pack_test', 'mesh')),
          lockSha256,
          python: '3.14',
          // Read-only the keg's Homebrew prefix, the venv, the model and the installed pack's python/mesh/; read-write
          // its work folder: each a realpath ending in /. The read-only ones are in code-unit order (renderEntitlements),
          // so where the temp folder's own path falls among them depends on TMPDIR: the order is the rule, not a list.
          entitlements: [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0">',
            '<dict>',
            '\t<key>com.apple.security.app-sandbox</key>',
            '\t<true/>',
            '\t<key>com.apple.security.temporary-exception.files.absolute-path.read-only</key>',
            '\t<array>',
            ...[
              `${brewKeg.prefix}/`,
              `${await realpath(venv)}/`,
              `${await realpath(modelDir)}/`,
              `${await realpath(join(modulesDir, 'pack_test', 'python', 'mesh'))}/`,
            ]
              .sort(byCodeUnit)
              .map((path) => `\t\t<string>${path}</string>`),
            '\t</array>',
            '\t<key>com.apple.security.temporary-exception.files.absolute-path.read-write</key>',
            '\t<array>',
            `\t\t<string>${await realpath(join(homeDir, 'python-work', 'pack_test', 'mesh'))}/</string>`,
            '\t</array>',
            '</dict>',
            '</plist>',
            '',
          ].join('\n'),
        },
      ],
    });
    // The whole log, the model's record under the pack that owns it; and the io the install used.
    const { bundle } = await hostBundleOf(venv, homeDir, 'pack_test', 'mesh');
    expect([recording.entries, io]).toEqual([
      [
        { level: 'info', event: 'module.venv_built', fields: { module: 'pack_test', env: 'mesh', venv } },
        {
          level: 'info',
          event: 'module.model_verified',
          fields: { module: 'pack_test', env: 'mesh', model: 'triposplat', dir: modelDir, status: 'cached' },
        },
        {
          level: 'info',
          event: 'module.installed',
          fields: { module: 'pack_test', version: '0.1.0', kind: 'TeamPack' },
        },
        { level: 'info', event: 'module.bundle_signed', fields: { module: 'pack_test', env: 'mesh', venv, bundle } },
      ],
      {
        progress: [`› python mesh: venv built at ${venv}\n`, '› python mesh: bundle signed\n'],
        warn: [],
        // Confirmed once, on the summary whole.
        confirmed: [
          [
            'module pack_test 0.1.0 (TeamPack)',
            '  hosts:   none (it reaches no network)',
            '  secrets: none',
            '  cost:    local',
            '  team:    designer (qwen3-8b-q4_k_m)',
            '  python mesh: host, python 3.14, python/mesh/requirements.lock (no catalogue entry)',
            '  command pack_test/spec_write [no class] in mesh, at most 60000 ms:',
            '    Validates and writes the build spec.',
            '  tool pack_test/spec_write [no class], at most 60000 ms:',
            '    Validates and writes the build spec.',
            '    - build: The build folder.',
            '    - spec: The spec JSON.',
            '',
          ].join('\n'),
        ],
      },
    ]);
    expect((await stat(join(homeDir, 'python-work', 'pack_test', 'mesh'))).mode & 0o777).toBe(0o700);
  });

  it("a laddered host environment's install on a 96 GiB machine takes only the rungs that fit beside the pack's team, a shared model once, and logs and says each rung it skips (docs/plans/archive/image-generation.md R6; A5)", async () => {
    const srcRoot = join(homeDir, 'src');
    const dir = join(srcRoot, 'pack_test');
    const revision = 'f'.repeat(40);
    const entry = (id: string) =>
      JSON.stringify({
        kind: 'hosted',
        id,
        repo: `fixture/${id}`,
        revision,
        weights: 'w.safetensors',
        files: [
          { path: 'README.md', size: 2, sha256: sha('r\n') },
          { path: 'w.safetensors', size: 4, sha256: sha(id.slice(0, 4)) },
        ],
        license: {
          id: 'mit',
          source: `https://huggingface.co/fixture/${id}/blob/${revision}/README.md`,
          verified: '2026-11-05',
        },
        serve: { env: 'mesh' },
      });
    const rung = (value: string, peakGiB: number, models: string[]) => ({
      value,
      peakGiB,
      benchmarkSeconds: 30,
      steps: 4,
      summary: `${value}, a fixture pipeline`,
      models,
    });
    const command = (name: string, rungs: ReturnType<typeof rung>[]) => ({
      name,
      description: `The ${name} command.`,
      classes: [],
      timeoutMs: 60_000,
      env: 'mesh',
      prefix: [],
      arguments: {
        pipeline: { type: 'enum', values: rungs.map((r) => r.value), description: 'The rung.' },
        out: { type: 'path', mode: 'write', description: 'The output folder.' },
      },
      ladder: { argument: 'pipeline', default: present(rungs[0], 'the first rung').value, rungs },
    });
    const ids = ['m-small', 'm-big', 'm-shared', 'm-plain'];
    const files: Record<string, string> = {
      'team.json': JSON.stringify({
        id: 'pack_test',
        description: 'A test pack.',
        entry: 'designer',
        members: [{ name: 'designer', recipe: 'designer.json' }],
      }),
      'designer.json': JSON.stringify({
        id: 'designer',
        image: 'default-image',
        description: 'The designer.',
        prompt: 'Design.',
        model: 'qwen3-8b-q4_k_m',
        startupTimeoutMs: 60_000,
        messageTimeoutMs: 300_000,
        chat: {},
        tools: [],
        modules: ['pack_test/draw'],
      }),
      'python/mesh/requirements.lock': LOCK,
      'python/mesh/licences.json': LICENCES,
      'python/mesh/serve.py': 'serve',
      ...Object.fromEntries(ids.map((id) => [`catalogue/${id}.json`, entry(id)])),
    };
    await writeModuleDir(
      {
        ...teamPackManifest(),
        python: [
          {
            id: 'mesh',
            mode: 'host',
            python: '3.14',
            lock: 'python/mesh/requirements.lock',
            licences: 'python/mesh/licences.json',
            // ceil(max(9.6, 14.2)): draw's least rung and edit's.
            memoryGiB: 15,
            serve: { entry: 'python/mesh/serve.py' },
          },
        ],
        commands: [
          command('draw', [rung('small', 9.6, ['m-small']), rung('big', 70, ['m-big', 'm-shared'])]),
          command('edit', [rung('esmall', 14.2, ['m-shared'])]),
        ],
        files: Object.fromEntries(Object.entries(files).map(([path, content]) => [path, sha(content)])),
      },
      files,
      srcRoot,
    );
    const budgets: unknown[][] = [];
    const taken: unknown[][] = [];
    const modelDir = join(homeDir, 'models', 'sha256-0123456789abcdef');
    const packRuntime: InstallProps['packRuntime'] = {
      images: {} as never,
      imagePresent: () => Promise.resolve(true),
      downloadWheels: () => Promise.reject(new Error('no container environment')),
      ensureImage: () => Promise.reject(new Error('no container environment')),
      ensureHostVenv: async () => {
        const venv = join(homeDir, 'models', 'python-0123456789ab');
        await mkdir(venv, { recursive: true });
        await writeFile(join(venv, 'pyvenv.cfg'), `home = ${brewKeg.pyvenvHome}\n`);
        return { venv, found: true };
      },
      signHostBundle: () => Promise.resolve(),
      // The real budget on a fake 96 GiB machine, colima at 8, beside the designer's 14.9 read from the tree's
      // catalogue: 96 − 4 − 8 − 14.9 = 69.1, so big (70) does not fit and small and esmall do.
      installBudgetGiB: async (packDir, manifest) => {
        const machine = { hwMemsizeBytes: 96 * 2 ** 30, colimaGiB: 8, otherVmsGiB: 0 };
        const residents = await packTeamResidents(packDir, manifest, REPO, machine);
        budgets.push([packDir, manifest.id, residents]);
        return ladderBudgetGiB(machine, residents);
      },
      ensureHostModels: async (catalogueDir, env, wanted) => {
        taken.push([catalogueDir, env, ids.filter((id) => wanted(id))]);
        await mkdir(modelDir, { recursive: true });
        return [];
      },
    };
    const recording = new RecordingLogger();
    const progress: string[] = [];
    await installModule({
      ...props(dir, packRuntime),
      logger: recording,
      io: { progress: (line) => progress.push(line), warn: () => {}, confirm: () => Promise.resolve(true) },
    });
    const venv = join(homeDir, 'models', 'python-0123456789ab');
    // The budget asked once, over the source the install reads; the models taken: small's, esmall's shared one (big
    // shares it, and does not fit), and the one no rung names — never big's own.
    expect({ budgets, taken }).toEqual({
      budgets: [[dir, 'pack_test', [{ name: 'qwen3-8b-q4_k_m', peakGiB: 14.9 }]]],
      taken: [[join(dir, 'catalogue'), 'mesh', ['m-small', 'm-shared', 'm-plain']]],
    });
    expect(
      recording.entries.filter((e) => e.event !== 'module.installed' && e.event !== 'module.bundle_signed'),
    ).toEqual([
      { level: 'info', event: 'module.venv_found', fields: { module: 'pack_test', env: 'mesh', venv } },
      {
        level: 'info',
        event: 'module.pipeline_skipped',
        fields: { pack: 'pack_test', pipeline: 'big', needsGiB: 70, hasGiB: 69.1 },
      },
    ]);
    expect(progress.slice(0, 2)).toEqual([
      `› python mesh: venv found at ${venv}\n`,
      '› pipeline big: skipped — it needs 70 GiB and this machine has 69.1 GiB for it beside the team, so its models are not downloaded\n',
    ]);
  });

  it("a model of the wrong size in the cache fails the install with ModelCacheCorrupt's message, nothing promoted or signed and nothing fetched, through the real packRuntime and model store (host-pack-auto-install R7; A8)", async () => {
    const weights = 'AAAA';
    const model = {
      kind: 'hosted',
      id: 'mesh-a',
      repo: 'fixture/mesh-a',
      revision: 'f'.repeat(40),
      weights: 'model.safetensors',
      files: [{ path: 'model.safetensors', size: weights.length, sha256: sha(weights) }],
      license: {
        id: 'mit',
        source: `https://huggingface.co/fixture/mesh-a/blob/${'f'.repeat(40)}/README.md`,
        verified: '2026-10-26',
      },
      serve: { env: 'h' },
    };
    const packFiles: Record<string, string> = {
      'team.json': JSON.stringify({
        id: 'pack_h',
        description: 'A test pack.',
        entry: 'designer',
        members: [{ name: 'designer', recipe: 'designer.json' }],
      }),
      'designer.json': JSON.stringify({
        id: 'designer',
        image: 'default-image',
        description: 'The designer.',
        prompt: 'Design.',
        model: 'qwen3-8b-q4_k_m',
        startupTimeoutMs: 60_000,
        messageTimeoutMs: 300_000,
        chat: {},
        tools: ['read_file'],
        modules: [],
      }),
      'python/h/requirements.lock': LOCK,
      'python/h/licences.json': LICENCES,
      'python/h/serve.py': 'serve',
      'catalogue/mesh-a.json': JSON.stringify(model),
    };
    const source = await writeModuleDir(
      {
        ...teamPackManifest(),
        id: 'pack_h',
        python: [
          {
            id: 'h',
            mode: 'host',
            python: '3.14',
            lock: 'python/h/requirements.lock',
            licences: 'python/h/licences.json',
            memoryGiB: 12,
            serve: { entry: 'python/h/serve.py' },
          },
        ],
        commands: [],
      },
      packFiles,
      join(homeDir, 'src'),
    );
    const paths = harnessPaths({ ASHA_HOME: homeDir, ASHA_MODELS_DIR: join(homeDir, 'models') });
    // The model's folder already in the cache, its one file a byte short: what a power loss or a hand can leave.
    const modelDir = join(paths.modelsDir, `sha256-${treeDigest(model.files)}`);
    await mkdir(modelDir, { recursive: true });
    await writeFile(join(modelDir, 'model.safetensors'), 'AAA');
    // python's venv makes its folder a venv; pip's install succeeds; anything else (codesign) is unscripted, and fails.
    const runner = new FakeRunner()
      .on('/opt/homebrew/bin/python3.14 -m venv', ok(''))
      .on(join(paths.modelsDir, '.staging-python-'), ok(''));
    const run = runner.run.bind(runner);
    runner.run = async (command, args, options) => {
      const result = await run(command, args, options);
      if (args[1] === 'venv') {
        await mkdir(present(args[2], 'the venv folder'), { recursive: true });
        await writeFile(join(present(args[2], 'the venv folder'), 'pyvenv.cfg'), 'home = /opt/homebrew/bin\n');
      }
      return result;
    };
    // A Hub that would serve the right file: the store, finding the folder there, must not ask it.
    const hub = new FakeFetch(() => new Response(weights));
    const runtime = new FakeRuntime();
    const recording = new RecordingLogger();
    const runtimeProgress: string[] = [];
    /** Each interpreter path asked about (the unit-test review's R2-MCK-008). */
    const interpretersAsked: string[] = [];
    const io = { progress: [] as string[], warns: [] as string[], confirmed: [] as string[] };
    const error = await installModule({
      ...props(source),
      modulesDir: paths.modulesDir,
      logger: recording,
      io: {
        progress: (line) => io.progress.push(line),
        warn: (line) => io.warns.push(line),
        confirm: (summary) => {
          io.confirmed.push(summary);
          return Promise.resolve(true);
        },
      },
      packRuntime: packRuntime(
        { root: homeDir, pid: 4242, isAlive: () => false, progress: (line) => runtimeProgress.push(line) },
        {
          runtime,
          runner,
          fetch: hub.fetch,
          interpreterPresent: (path) => {
            interpretersAsked.push(path);
            return Promise.resolve(path === '/opt/homebrew/bin/python3.14');
          },
          machine: () => Promise.reject(new Error('this pack declares no ladder')),
        },
        paths,
        recording,
      ),
    }).catch((e: unknown) => e);
    const venv = join(paths.modelsDir, `python-${sha(LOCK).slice(0, 12)}`);
    // The staging folder python made the venv in: <models>/.staging-python-<pid 4242>-<12 hex>, the hex its one
    // random part.
    const staging = dirname(present(runner.calls[0]?.args[2], "the venv's folder"));
    expect([dirname(staging), basename(staging)]).toEqual([
      paths.modelsDir,
      expect.stringMatching(/^\.staging-python-4242-[0-9a-f]{12}$/) as string,
    ]);
    expect({
      type: error instanceof ModelCacheCorrupt,
      message: (error as Error).message,
      installed: await readdir(paths.modulesDir).catch((e: unknown) => (e as NodeJS.ErrnoException).code),
      cache: (await readdir(paths.modelsDir)).sort(byCodeUnit),
      model: await readFile(join(modelDir, 'model.safetensors'), 'utf8'),
      fetched: hub.requests,
      commands: runner.calls,
      interpretersAsked,
      runtimeProgress,
      io,
      runtime: runtime.calls,
      logged: recording.entries,
    }).toEqual({
      type: true,
      message: `${join(modelDir, 'model.safetensors')}: 3 bytes, pinned size is 4: the cached model is incomplete; remove ${modelDir} and it is downloaded again`,
      // Nothing promoted: no modules folder at all.
      installed: 'ENOENT',
      // The venv made before the models; the corrupt folder left as it was, for its remedy to name.
      cache: [basename(modelDir), basename(venv)].sort(byCodeUnit),
      model: 'AAA',
      fetched: [],
      // python's venv and pip, pip installing only the lock's hashed distributions; no codesign, which comes only
      // after a promotion.
      commands: [
        {
          command: '/opt/homebrew/bin/python3.14',
          args: ['-m', 'venv', join(staging, 'venv')],
          options: { timeoutMs: 60_000 },
        },
        {
          command: join(staging, 'venv', 'bin', 'pip'),
          args: [
            'install',
            '--isolated',
            '--disable-pip-version-check',
            '--require-hashes',
            '--no-deps',
            '-r',
            join(staging, 'requirements.lock'),
          ],
          options: { timeoutMs: 1_800_000 },
        },
      ],
      interpretersAsked: ['/opt/homebrew/bin/python3.14'],
      // The venv's build said, as it began and once built; no model line (nothing fetched) and no 'signed' line.
      runtimeProgress: ['› python h: building its venv\n'],
      io: {
        progress: [`› python h: venv built at ${venv}\n`],
        warns: [],
        // Asked once, before any build, on the summary whole: the host environment and its catalogue's model.
        confirmed: [
          [
            'module pack_h 0.1.0 (TeamPack)',
            '  hosts:   none (it reaches no network)',
            '  secrets: none',
            '  cost:    local',
            '  team:    designer (qwen3-8b-q4_k_m)',
            '  python h: host, python 3.14, python/h/requirements.lock (catalogue: mesh-a [mit])',
            '',
          ].join('\n'),
        ],
      },
      runtime: [],
      logged: [{ level: 'info', event: 'module.venv_built', fields: { module: 'pack_h', env: 'h', venv } }],
    });
  });

  // The unit-test review's R2-SEM-006: the install parses each catalogue entry as the definitions do, so one whose
  // license.source is not its own repository at its pinned revision — or names a LICENSE its files do not pin — is
  // refused naming its file (licence-agreement R1, R8), before anything is asked, built, fetched or written.
  it.each([
    ['another repository', `https://huggingface.co/other/mesh-a/blob/${'f'.repeat(40)}/README.md`, 'rule'],
    ['another revision', `https://huggingface.co/fixture/mesh-a/blob/${'e'.repeat(40)}/README.md`, 'rule'],
    ['a LICENSE its files do not pin', `https://huggingface.co/fixture/mesh-a/blob/${'f'.repeat(40)}/LICENSE`, 'pin'],
  ] as const)(
    "refuses a pack whose catalogue entry's license.source is in %s, naming its file, nothing asked, run or left",
    async (_label, licenceSource, kind) => {
      const model = {
        kind: 'hosted',
        id: 'mesh-a',
        repo: 'fixture/mesh-a',
        revision: 'f'.repeat(40),
        weights: 'model.safetensors',
        files: [{ path: 'model.safetensors', size: 4, sha256: sha('AAAA') }],
        license: { id: 'mit', source: licenceSource, verified: '2026-11-04' },
        serve: { env: 'h' },
      };
      const source = await writeModuleDir(
        {
          ...teamPackManifest(),
          id: 'pack_h',
          python: [
            {
              id: 'h',
              mode: 'host',
              python: '3.14',
              lock: 'python/h/requirements.lock',
              licences: 'python/h/licences.json',
              memoryGiB: 12,
              serve: { entry: 'python/h/serve.py' },
            },
          ],
          commands: [],
        },
        {
          'team.json': JSON.stringify({
            id: 'pack_h',
            description: 'A test pack.',
            entry: 'designer',
            members: [{ name: 'designer', recipe: 'designer.json' }],
          }),
          'designer.json': JSON.stringify({
            id: 'designer',
            image: 'default-image',
            description: 'The designer.',
            prompt: 'Design.',
            model: 'qwen3-8b-q4_k_m',
            startupTimeoutMs: 60_000,
            messageTimeoutMs: 300_000,
            chat: {},
            tools: ['read_file'],
            modules: [],
          }),
          'python/h/requirements.lock': LOCK,
          'python/h/licences.json': LICENCES,
          'python/h/serve.py': 'serve',
          'catalogue/mesh-a.json': JSON.stringify(model),
        },
        join(homeDir, 'src'),
      );
      // Every use of the pack runtime recorded: none is made.
      const runtimeUsed: string[] = [];
      const runtime = new Proxy({} as NonNullable<InstallProps['packRuntime']>, {
        get: (_target, key) => {
          runtimeUsed.push(String(key));
          return () => Promise.reject(new Error(`packRuntime.${String(key)} is not expected`));
        },
      });
      const recording = new RecordingLogger();
      const io = { progress: [] as string[], warn: [] as string[], confirmed: [] as string[] };
      const error = await installModule({
        ...props(source, runtime),
        logger: recording,
        io: {
          progress: (line) => io.progress.push(line),
          warn: (line) => io.warn.push(line),
          confirm: (summary) => {
            io.confirmed.push(summary);
            return Promise.resolve(true);
          },
        },
      }).catch((e: unknown) => e);
      const file = join(source, 'catalogue', 'mesh-a.json');
      const problem =
        kind === 'pin'
          ? 'license.source names LICENSE, which files does not pin, so the licence has no fingerprint (docs/plans/archive/licence-agreement.md R1)'
          : `license.source "${licenceSource}" is not https://huggingface.co/fixture/mesh-a/blob/${'f'.repeat(40)}/ followed by LICENSE, LICENSE.md or README.md: a licence is read from the model's own repository at its pinned revision (docs/plans/archive/licence-agreement.md R1)`;
      expect(error).toStrictEqual(new InstallRefused(`✗ pack pack_h: ${file}: ${problem}`));
      expect([recording.entries, io, runtimeUsed]).toEqual([[], { progress: [], warn: [], confirmed: [] }, []]);
      expect(await readdir(modulesDir).catch((e: unknown) => (e as NodeJS.ErrnoException).code)).toEqual('ENOENT');
    },
  );

  // docs/plans/archive/model-builds.md R27, A29: a pack's own engine is parsed at the install as at the load; and its file,
  // as every pack file, is refused when its bytes are not the manifest's sha256 (checkDirectoryFiles).
  it("pack engine: a pack's diff-review engine is refused at the install naming the file and the rule, and an engine file of other bytes than its sha256 naming it; nothing is left", async () => {
    const fixtures = join(import.meta.dirname, '..', 'fixtures', 'engines');
    const release = JSON.parse(await readFile(join(fixtures, 'fixture-release.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const review = JSON.parse(await readFile(join(fixtures, 'fixture-review.json'), 'utf8')) as Record<string, unknown>;
    const record = await readFile(join(fixtures, 'analyses', 'fixture-release.md'), 'utf8');
    const engine = {
      ...release,
      id: 'tools-1.0.0',
      tools: ['quantize'],
      analysis: { ...(release['analysis'] as Record<string, unknown>), record: 'engines/analyses/tools-1.0.0.md' },
    };
    const outcomes: unknown[] = [];
    for (const [name, contents] of [
      ['review', { ...review, id: 'tools-1.0.0' }],
      ['bytes', engine],
    ] as const) {
      const source = await writeModuleDir(
        {
          ...teamPackManifest(),
          id: 'pack_h',
          python: [
            {
              id: 'h',
              mode: 'host',
              python: '3.14',
              lock: 'python/h/requirements.lock',
              licences: 'python/h/licences.json',
              memoryGiB: 12,
              serve: { entry: 'python/h/serve.py' },
            },
          ],
          commands: [
            {
              name: 'quantise',
              description: 'Quantises.',
              classes: [],
              timeoutMs: 60_000,
              env: 'h',
              prefix: [],
              arguments: {
                quantizer: {
                  type: 'engineTool',
                  engine: 'tools-1.0.0',
                  tool: 'quantize',
                  description: 'The quantiser.',
                },
              },
            },
          ],
        },
        {
          'team.json': JSON.stringify({
            id: 'pack_h',
            description: 'A test pack.',
            entry: 'designer',
            members: [{ name: 'designer', recipe: 'designer.json' }],
          }),
          'designer.json': JSON.stringify({
            id: 'designer',
            image: 'default-image',
            description: 'The designer.',
            prompt: 'Design.',
            model: 'qwen3-8b-q4_k_m',
            startupTimeoutMs: 60_000,
            messageTimeoutMs: 300_000,
            chat: {},
            tools: ['read_file'],
            modules: [],
          }),
          'python/h/requirements.lock': LOCK,
          'python/h/licences.json': LICENCES,
          'python/h/serve.py': 'serve',
          'engines/tools-1.0.0.json': JSON.stringify(contents),
          'engines/analyses/tools-1.0.0.md': record,
        },
        join(homeDir, `src-${name}`),
      );
      if (name === 'bytes')
        await writeFile(join(source, 'engines', 'tools-1.0.0.json'), JSON.stringify(contents) + ' ');
      outcomes.push(await installModule(props(source)).catch((e: unknown) => e));
    }
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
    const file = join(homeDir, 'src-review', 'pack_h', 'engines', 'tools-1.0.0.json');
    expect(outcomes).toStrictEqual([
      new InstallRefused(
        `✗ pack pack_h: ${file}: analysis.basis must be "upstream-release": a diff-review engine can only be the harness's (model-builds R27)`,
      ),
      new InstallRefused(
        `✗ module pack_h: engines/tools-1.0.0.json has sha256 ${sha(JSON.stringify(engine) + ' ')}, and its manifest says ${sha(JSON.stringify(engine))}`,
      ),
    ]);
    expect(await readdir(modulesDir).catch((e: unknown) => (e as NodeJS.ErrnoException).code)).toEqual('ENOENT');
  });

  // docs/plans/archive/model-builds.md R26, the owner's answer (d) to `model-builds-engine-sandbox-path`: the install signs the
  // path each engine tool will have, computed from the engine file, though the engine is first built at a launch.
  it("pack engine: a host environment's bundle is signed with its engine tools' paths, <real home>/engines/<pack>.<id>-<commit12>/bin/llama-quantize and convert/, the engine not built", async () => {
    const fixtures = join(import.meta.dirname, '..', 'fixtures', 'engines');
    const release = JSON.parse(await readFile(join(fixtures, 'fixture-release.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const record = await readFile(join(fixtures, 'analyses', 'fixture-release.md'), 'utf8');
    const engine = {
      ...release,
      id: 'tools-1.0.0',
      tools: ['quantize', 'convert'],
      analysis: { ...(release['analysis'] as Record<string, unknown>), record: 'engines/analyses/tools-1.0.0.md' },
    };
    const tool = (name: string) => ({ type: 'engineTool', engine: 'tools-1.0.0', tool: name, description: 'A tool.' });
    const command = (name: string, env: string, args: Record<string, unknown>) => ({
      name,
      description: 'Runs.',
      classes: [],
      timeoutMs: 60_000,
      env,
      prefix: [],
      arguments: args,
    });
    const hostEnv = (id: string) => ({
      id,
      mode: 'host',
      python: '3.14',
      lock: 'python/h/requirements.lock',
      licences: 'python/h/licences.json',
      memoryGiB: 12,
      serve: { entry: `python/${id}/serve.py` },
    });
    const source = await writeModuleDir(
      {
        ...teamPackManifest(),
        id: 'pack_h',
        python: [hostEnv('h'), hostEnv('g')],
        commands: [
          command('quantise', 'h', { quantizer: tool('quantize') }),
          command('convert', 'h', { converter: tool('convert'), again: tool('quantize') }),
          command('plain', 'g', {}),
        ],
      },
      {
        'team.json': JSON.stringify({
          id: 'pack_h',
          description: 'A test pack.',
          entry: 'designer',
          members: [{ name: 'designer', recipe: 'designer.json' }],
        }),
        'designer.json': JSON.stringify({
          id: 'designer',
          image: 'default-image',
          description: 'The designer.',
          prompt: 'Design.',
          model: 'qwen3-8b-q4_k_m',
          startupTimeoutMs: 60_000,
          messageTimeoutMs: 300_000,
          chat: {},
          tools: ['read_file'],
          modules: [],
        }),
        'python/h/requirements.lock': LOCK,
        'python/h/licences.json': LICENCES,
        'python/h/serve.py': 'serve',
        'python/g/serve.py': 'serve',
        'engines/tools-1.0.0.json': JSON.stringify(engine),
        'engines/analyses/tools-1.0.0.md': record,
      },
      join(homeDir, 'src-tools'),
    );
    const signed: { bundleId: string; entitlements: string }[] = [];
    const venv = join(homeDir, 'models', 'python-0123456789ab');
    await installModule(
      props(source, {
        images: {} as never,
        imagePresent: () => Promise.resolve(true),
        downloadWheels: () => Promise.reject(new Error('no container environment')),
        ensureImage: () => Promise.reject(new Error('no container environment')),
        ensureHostVenv: async () => {
          await mkdir(venv, { recursive: true });
          await writeFile(join(venv, 'pyvenv.cfg'), `home = ${brewKeg.pyvenvHome}\n`);
          return { venv, found: true };
        },
        signHostBundle: ({ bundleId, entitlements }) => {
          signed.push({ bundleId, entitlements });
          return Promise.resolve();
        },
        installBudgetGiB: () => Promise.reject(new Error('this pack declares no ladder')),
        ensureHostModels: () => Promise.resolve([]),
      }),
    );
    const home = await realpath(homeDir);
    const folder = join(home, 'engines', `pack_h.tools-1.0.0-${String(release['commit']).slice(0, 12)}`);
    const readOnlyOf = (entitlements: string): string[] =>
      [
        ...(
          entitlements.split('<key>com.apple.security.temporary-exception.files.absolute-path.read-write</key>')[0] ??
          ''
        ).matchAll(/<string>([^<]+)<\/string>/g),
      ].map((m) => present(m[1], 'a path'));
    expect(signed.map((s) => [s.bundleId, readOnlyOf(s.entitlements)])).toEqual([
      [
        (await hostBundleOf(venv, homeDir, 'pack_h', 'h')).bundleId,
        [
          join(folder, 'bin', 'llama-quantize'),
          `${join(folder, 'convert')}/`,
          `${brewKeg.prefix}/`,
          `${join(home, 'modules', 'pack_h', 'python', 'h')}/`,
          `${await realpath(venv)}/`,
        ].toSorted(byCodeUnit),
      ],
      // The environment none of whose commands names a tool is given none.
      [
        (await hostBundleOf(venv, homeDir, 'pack_h', 'g')).bundleId,
        [
          `${brewKeg.prefix}/`,
          `${join(home, 'modules', 'pack_h', 'python', 'g')}/`,
          `${await realpath(venv)}/`,
        ].toSorted(byCodeUnit),
      ],
    ]);
    // Signed before the engine exists: nothing was built, and no engines/ folder made.
    expect(existsSync(join(homeDir, 'engines'))).toBe(false);
  });

  // The short review's R1-SEM-001: the install checks a pack's engines against the harness's engines/ of the root it
  // is given (install.ts), which the other cases leave empty; here the root holds the repository's engines/, so an
  // install that read another root's would answer "neither an engine of this pack nor one the harness ships".
  it("pack engine: the install reads the harness's engines/ of its root: an argument naming llama-cpp-1.0.0, which lists no quantize, and a pack engine of that id are refused naming each; nothing is left", async () => {
    const root = join(homeDir, 'root');
    await cp(join(import.meta.dirname, '..', '..', 'engines'), join(root, 'engines'), { recursive: true });
    const fixtures = join(import.meta.dirname, '..', 'fixtures', 'engines');
    const release = JSON.parse(await readFile(join(fixtures, 'fixture-release.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const record = await readFile(join(fixtures, 'analyses', 'fixture-release.md'), 'utf8');
    const shipped = {
      ...release,
      id: 'llama-cpp-1.0.0',
      tools: ['quantize'],
      analysis: { ...(release['analysis'] as Record<string, unknown>), record: 'engines/analyses/llama-cpp-1.0.0.md' },
    };
    const outcomes: unknown[] = [];
    for (const [name, files] of [
      ['harness', {}],
      [
        'own',
        {
          'engines/llama-cpp-1.0.0.json': JSON.stringify(shipped),
          'engines/analyses/llama-cpp-1.0.0.md': record,
        },
      ],
    ] as const) {
      const source = await writeModuleDir(
        {
          ...teamPackManifest(),
          id: 'pack_h',
          python: [
            {
              id: 'h',
              mode: 'host',
              python: '3.14',
              lock: 'python/h/requirements.lock',
              licences: 'python/h/licences.json',
              memoryGiB: 12,
              serve: { entry: 'python/h/serve.py' },
            },
          ],
          commands: [
            {
              name: 'quantise',
              description: 'Quantises.',
              classes: [],
              timeoutMs: 60_000,
              env: 'h',
              prefix: [],
              arguments: {
                quantizer: { type: 'engineTool', engine: 'llama-cpp-1.0.0', tool: 'quantize', description: 'Q.' },
              },
            },
          ],
        },
        {
          'team.json': JSON.stringify({
            id: 'pack_h',
            description: 'A test pack.',
            entry: 'designer',
            members: [{ name: 'designer', recipe: 'designer.json' }],
          }),
          'designer.json': JSON.stringify({
            id: 'designer',
            image: 'default-image',
            description: 'The designer.',
            prompt: 'Design.',
            model: 'qwen3-8b-q4_k_m',
            startupTimeoutMs: 60_000,
            messageTimeoutMs: 300_000,
            chat: {},
            tools: ['read_file'],
            modules: [],
          }),
          'python/h/requirements.lock': LOCK,
          'python/h/licences.json': LICENCES,
          'python/h/serve.py': 'serve',
          ...files,
        },
        join(homeDir, `src-${name}`),
      );
      outcomes.push(await installModule({ ...props(source), root }).catch((e: unknown) => e));
    }
    expect(outcomes).toStrictEqual([
      new InstallRefused(
        `✗ pack pack_h: ${join(homeDir, 'src-harness', 'pack_h', 'module.json')}: commands[0].arguments.quantizer.tool: the engine llama-cpp-1.0.0 lists no tool quantize (model-builds R26)`,
      ),
      new InstallRefused(
        `✗ pack pack_h: ${join(homeDir, 'src-own', 'pack_h', 'engines', 'llama-cpp-1.0.0.json')}: id "llama-cpp-1.0.0" is an engine the harness ships; a pack's engine has an id of its own (model-builds R27)`,
      ),
    ]);
    expect(await readdir(modulesDir).catch((e: unknown) => (e as NodeJS.ErrnoException).code)).toEqual('ENOENT');
  });

  it("refuses a pack whose member names another module's model, and one whose lock entry carries no hash, each leaving no pack", async () => {
    const team = JSON.stringify({
      id: 'pack_test',
      description: 'A test pack.',
      entry: 'designer',
      members: [{ name: 'designer', recipe: 'designer.json' }],
    });
    const recipe = JSON.stringify({
      id: 'designer',
      image: 'default-image',
      description: 'The designer.',
      prompt: 'Design.',
      model: 'other_module/missing',
      startupTimeoutMs: 60_000,
      messageTimeoutMs: 300_000,
      chat: {},
      tools: ['read_file'],
    });
    const noHash = `manifold3d==3.5.4\n`;
    for (const [name, files, manifestOverrides] of [
      ['model', { 'team.json': team, 'designer.json': recipe }, { python: [], commands: [] }],
      [
        'lock',
        {
          'team.json': team,
          'designer.json': recipe.replace('other_module/missing', 'qwen3-8b-q4_k_m'),
          'python/csg/requirements.lock': noHash,
          'python/csg/licences.json': LICENCES,
        },
        {
          python: [
            {
              id: 'csg',
              mode: 'container',
              python: '3.14',
              lock: 'python/csg/requirements.lock',
              licences: 'python/csg/licences.json',
              limits: { memoryGiB: 4, cpus: 2 },
            },
          ],
          commands: [
            {
              name: 'spec_write',
              description: 'Writes the spec.',
              classes: [],
              timeoutMs: 60_000,
              env: 'csg',
              prefix: ['python', '-I', '-B', '/opt/asha/checks/spec.py'],
              arguments: {},
            },
          ],
        },
      ],
    ] as const) {
      const manifest = { ...teamPackManifest(), ...manifestOverrides };
      const source = await writeModuleDir(manifest, files);
      const recording = new RecordingLogger();
      const io = { progress: [] as string[], warn: [] as string[], confirmed: [] as string[] };
      const error = await installModule({
        ...props(source),
        logger: recording,
        io: {
          progress: (line) => io.progress.push(line),
          warn: (line) => io.warn.push(line),
          confirm: (summary) => {
            io.confirmed.push(summary);
            return Promise.resolve(true);
          },
        },
      }).catch((e: unknown) => e);
      expect(error).toStrictEqual(
        new InstallRefused(
          name === 'model'
            ? `✗ pack pack_test: member designer's model "other_module/missing" names another module's model; a pack member runs a model the tree or the pack defines (R3)`
            : '✗ pack pack_test: python/csg/requirements.lock line 1 manifold3d carries no --hash=sha256: pin (R8)',
        ),
      );
      // Refused before its summary was put to the user: nothing confirmed, announced, warned or logged — a refusal
      // is the caller's to report.
      expect([recording.entries, io]).toEqual([[], { progress: [], warn: [], confirmed: [] }]);
      // No pack is left: the home's modules/ folder holds nothing.
      expect(await readdir(modulesDir).catch((e: unknown) => (e as NodeJS.ErrnoException).code)).toEqual('ENOENT');
      await rm(source, { recursive: true, force: true });
    }
  });

  it('refuses a pack whose runModels names a member not of its team, or a model member, before its summary (model-training-team R33, A36)', async () => {
    const team = JSON.stringify({
      id: 'pack_test',
      description: 'A test pack.',
      entry: 'designer',
      members: [{ name: 'designer', recipe: 'designer.json' }],
    });
    const recipe = JSON.stringify({
      id: 'designer',
      image: 'default-image',
      description: 'The designer.',
      prompt: 'Design.',
      model: 'qwen3-8b-q4_k_m',
      startupTimeoutMs: 60_000,
      messageTimeoutMs: 300_000,
      chat: {},
      tools: ['read_file'],
    });
    const host = {
      python: [
        {
          id: 'train',
          mode: 'host',
          python: '3.14',
          lock: 'python/train/requirements.lock',
          licences: 'python/train/licences.json',
          memoryGiB: 4,
          serve: { entry: 'python/train/serve.py' },
          job: { entry: 'python/train/job.py' },
        },
      ],
      commands: [
        {
          name: 'quantise',
          description: 'Quantises.',
          classes: [],
          timeoutMs: 60_000,
          env: 'train',
          prefix: [],
          job: { gpu: true, resumable: false, diskGiB: 40, floorGiB: 24, peakGiB: 60 },
          arguments: {},
        },
      ],
    };
    const files = {
      'team.json': team,
      'designer.json': recipe,
      'python/train/requirements.lock': LOCK,
      'python/train/licences.json': LICENCES,
      'python/train/serve.py': 'x',
      'python/train/job.py': 'x',
      // The member's image, the pack's own: a model image, not a scripted one.
      'images/default-image/image.json': '{"tools": []}',
      'images/default-image/Dockerfile': 'FROM scratch\n',
    };
    for (const [member, refusal] of [
      ['stranger', `✗ pack pack_test: runModels.member: "stranger" is not a member of the pack's own team`],
      [
        'designer',
        `✗ pack pack_test: runModels.member: "designer" runs image "default-image", which is not scripted: no model is given the run-model routes`,
      ],
    ] as const) {
      const manifest = {
        ...teamPackManifest(),
        ...host,
        runModels: { member, commands: ['quantise'], bases: ['qwen3-8b-q4_k_m'] },
      };
      const source = await writeModuleDir(manifest, files);
      const confirmed: string[] = [];
      const error = await installModule({
        ...props(source),
        io: {
          progress: () => undefined,
          warn: () => undefined,
          confirm: (summary) => {
            confirmed.push(summary);
            return Promise.resolve(true);
          },
        },
      }).catch((e: unknown) => e);
      expect(error).toStrictEqual(new InstallRefused(refusal));
      expect(confirmed).toEqual([]);
      await rm(source, { recursive: true, force: true });
    }
  });

  it("a host job environment's declared models are resolved from the tree and verified with its own entries; one of no catalogue is refused before any is verified (model-training-team Answered 93)", async () => {
    // The tree is the install's root: catalogue/ holds the one chat entry the environment declares.
    await mkdir(join(homeDir, 'catalogue'), { recursive: true });
    await cp(
      join(import.meta.dirname, '..', '..', 'catalogue', 'qwen3-8b-q4_k_m.json'),
      join(homeDir, 'catalogue', 'qwen3-8b-q4_k_m.json'),
    );
    const team = JSON.stringify({
      id: 'pack_test',
      description: 'A test pack.',
      entry: 'designer',
      members: [{ name: 'designer', recipe: 'designer.json' }],
    });
    const recipe = JSON.stringify({
      id: 'designer',
      image: 'default-image',
      description: 'The designer.',
      prompt: 'Design.',
      model: 'qwen3-8b-q4_k_m',
      startupTimeoutMs: 60_000,
      messageTimeoutMs: 300_000,
      chat: {},
      tools: ['read_file'],
    });
    const host = (models: readonly string[]) => ({
      python: [
        {
          id: 'twin',
          mode: 'host',
          python: '3.14',
          lock: 'python/twin/requirements.lock',
          licences: 'python/twin/licences.json',
          job: { entry: 'python/twin/blocks.py' },
          models,
        },
      ],
      commands: [
        {
          name: 'quantise',
          description: 'Quantises.',
          classes: [],
          timeoutMs: 60_000,
          env: 'twin',
          prefix: [],
          job: { gpu: false, resumable: false, diskGiB: 1, floorGiB: 1, peakGiB: 1 },
          arguments: {},
        },
      ],
    });
    const files = {
      'team.json': team,
      'designer.json': recipe,
      'python/twin/requirements.lock': LOCK,
      'python/twin/licences.json': LICENCES,
      'python/twin/blocks.py': 'x',
    };
    const declared: unknown[][] = [];
    // The verify is the store's (cli-modules' ensureHostModels cases); here it records what it is given and stops
    // the install there.
    const stop = new Error('stopped after the models were asked for');
    const packRuntime: InstallProps['packRuntime'] = {
      images: {} as never,
      imagePresent: () => Promise.resolve(true),
      downloadWheels: () => Promise.reject(new Error('no container environment')),
      ensureImage: () => Promise.reject(new Error('no container environment')),
      ensureHostVenv: () => Promise.resolve({ venv: join(homeDir, 'models', 'python-0123456789ab'), found: true }),
      signHostBundle: () => Promise.reject(new Error('the install stops before the sign')),
      installBudgetGiB: () => Promise.reject(new Error('this pack declares no ladder')),
      ensureHostModels: (catalogueDir, env, _wanted, models) => {
        declared.push([catalogueDir, env, models.map((m) => [m.id, m.kind, m.files[0]?.size])]);
        return Promise.reject(stop);
      },
    };
    const source = await writeModuleDir({ ...teamPackManifest(), ...host(['qwen3-8b-q4_k_m']) }, files);
    expect(await installModule(props(source, packRuntime)).catch((e: unknown) => e)).toBe(stop);
    expect(declared).toEqual([[join(source, 'catalogue'), 'twin', [['qwen3-8b-q4_k_m', 'chat', 5_027_783_488]]]]);
    await rm(source, { recursive: true, force: true });
    declared.length = 0;
    const nowhere = await writeModuleDir({ ...teamPackManifest(), ...host(['nowhere-model']) }, files);
    const error = await installModule(props(nowhere, packRuntime)).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new DefinitionError(
        join(homeDir, 'catalogue', 'nowhere-model.json'),
        `pack pack_test's python[0].models names "nowhere-model", which is no catalogue entry of the pack's files or of the tree (model-training-team Answered 93)`,
      ),
    );
    expect(declared).toEqual([]);
    await rm(nowhere, { recursive: true, force: true });
  });

  it("a container environment whose image colima lacks: its wheels downloaded, the Dockerfile written — checks/ copied when the pack holds one — and the image built, the context removed after (R5; the code review's R1-COVERAGE-003)", async () => {
    const team = JSON.stringify({
      id: 'pack_test',
      description: 'A test pack.',
      entry: 'designer',
      members: [{ name: 'designer', recipe: 'designer.json' }],
    });
    const recipe = JSON.stringify({
      id: 'designer',
      image: 'default-image',
      description: 'The designer.',
      prompt: 'Design.',
      model: 'qwen3-8b-q4_k_m',
      startupTimeoutMs: 60_000,
      messageTimeoutMs: 300_000,
      chat: {},
      tools: ['read_file'],
      modules: ['pack_test/spec_write'],
    });
    const base = {
      'team.json': team,
      'designer.json': recipe,
      'python/csg/requirements.lock': LOCK,
      'python/csg/licences.json': LICENCES,
    };
    const dockerfile = (checks: boolean) =>
      [
        "# pack_test's csg environment (docs/plans/archive/nonneural-3d-modeler.md R5), built by the installer.",
        'FROM asha-harness-python-base-3.14:t',
        'COPY wheels /wheels',
        ...(checks ? ['COPY checks /opt/asha/checks'] : []),
        'USER root',
        'RUN pip install --no-index --no-cache-dir --find-links /wheels --require-hashes --no-deps -r wheels/requirements.lock',
        'USER 1000:1000',
        '',
      ].join('\n');
    for (const [checks, files] of [
      [true, { ...base, 'checks/spec.py': 'x' }],
      [false, base],
    ] as const) {
      const source = await writeModuleDir(teamPackManifest(), files);
      const calls: unknown[] = [];
      const contexts: string[] = [];
      const progress: string[] = [];
      const packRuntime: InstallProps['packRuntime'] = {
        images: {
          harness: (name: string) => {
            calls.push(['harness', name]);
            return Promise.resolve({ tag: `asha-harness-${name}:t` });
          },
        } as never,
        imagePresent: (repository, digest) => {
          calls.push(['imagePresent', repository, digest]);
          return Promise.resolve(false);
        },
        downloadWheels: async (lockPath, dir, python) => {
          calls.push(['downloadWheels', lockPath, dir.slice(dir.lastIndexOf('/') + 1), python]);
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, 'manifold3d.whl'), 'wheel');
        },
        ensureImage: async (spec) => {
          contexts.push(spec.contextDir);
          calls.push([
            'ensureImage',
            { ...spec, contextDir: '<context>' },
            await readFile(join(spec.contextDir, 'Dockerfile'), 'utf8'),
            (await readdir(spec.contextDir)).sort(byCodeUnit),
            (await readdir(join(spec.contextDir, 'wheels'))).sort(byCodeUnit),
            await readFile(join(spec.contextDir, 'wheels', 'requirements.lock'), 'utf8'),
            checks ? await readFile(join(spec.contextDir, 'checks', 'spec.py'), 'utf8') : undefined,
          ]);
          return { tag: `${spec.repository}:t`, status: 'built', labels: {} };
        },
        ensureHostVenv: () => Promise.reject(new Error('no host environment')),
        signHostBundle: () => Promise.reject(new Error('no host environment')),
        ensureHostModels: () => Promise.reject(new Error('no host environment')),
        installBudgetGiB: () => Promise.reject(new Error('no host environment')),
      };
      const recording = new RecordingLogger();
      const warned: string[] = [];
      const confirmed: string[] = [];
      const installed = await installModule({
        ...props(source, packRuntime),
        logger: recording,
        io: {
          progress: (line) => progress.push(line),
          warn: (line) => warned.push(line),
          confirm: (summary) => {
            confirmed.push(summary);
            return Promise.resolve(true);
          },
        },
      });
      const digest = (calls[0] as [string, string, string])[2];
      // The digest over the lock and checks/ (env-image.ts), pinned: a change to what it covers changes it.
      expect(digest).toBe(
        checks
          ? 'sha256:1d60a41ea79469d4b4085b89d8d73b380914e10879a569bee5f46388e1ff0f58'
          : 'sha256:4359326ec57aa58a6f588620e2e893e5ca0104c17cd08cc2872b68f543261490',
      );
      expect(calls).toEqual([
        ['imagePresent', 'asha-env-pack_test-csg', digest],
        ['harness', 'python-base-3.14'],
        ['downloadWheels', join(source, 'python', 'csg', 'requirements.lock'), 'wheels', '3.14'],
        [
          'ensureImage',
          { repository: 'asha-env-pack_test-csg', contextDir: '<context>', sourceDigest: digest, labels: {} },
          dockerfile(checks),
          checks ? ['Dockerfile', 'checks', 'wheels'] : ['Dockerfile', 'wheels'],
          ['manifold3d.whl', 'requirements.lock'],
          LOCK,
          checks ? 'x' : undefined,
        ],
      ]);
      expect(progress).toEqual(['› python csg: image built\n']);
      // The whole log, no warning, and the install confirmed once, on the summary whole.
      expect([recording.entries, warned, confirmed]).toEqual([
        [
          {
            level: 'info',
            event: 'module.installed',
            fields: { module: 'pack_test', version: '0.1.0', kind: 'TeamPack' },
          },
        ],
        [],
        [
          [
            'module pack_test 0.1.0 (TeamPack)',
            '  hosts:   none (it reaches no network)',
            '  secrets: none',
            '  cost:    local',
            '  team:    designer (qwen3-8b-q4_k_m)',
            '  python csg: container, python 3.14, python/csg/requirements.lock (no catalogue entry)',
            '  command pack_test/spec_write [no class] in csg, at most 60000 ms:',
            '    Validates and writes the build spec.',
            '  tool pack_test/spec_write [no class], at most 60000 ms:',
            '    Validates and writes the build spec.',
            '    - build: The build folder.',
            '    - spec: The spec JSON.',
            '',
          ].join('\n'),
        ],
      ]);
      // The install's result whole: the source's manifest, the installed folder, a first install.
      expect(installed).toEqual({
        manifest: parseModuleManifest(JSON.parse(await readFile(join(source, 'module.json'), 'utf8')), 'module.json'),
        dir: join(modulesDir, 'pack_test'),
        upgraded: false,
      });
      // The build context, wheels and all, is removed once the image is built.
      await expect(stat(present(contexts[0], 'the context'))).rejects.toMatchObject({ code: 'ENOENT' });
      await removeModuleDirectory(modulesDir, 'pack_test', logger);
      await rm(source, { recursive: true, force: true });
    }
  });

  it('installs a pack with no environments, its summary listing the members with their models and the commands', async () => {
    const team = JSON.stringify({
      id: 'pack_test',
      description: 'A test pack.',
      entry: 'designer',
      members: [{ name: 'designer', recipe: 'designer.json' }],
    });
    const recipe = JSON.stringify({
      id: 'designer',
      image: 'default-image',
      description: 'The designer.',
      prompt: 'Design.',
      model: 'qwen3-8b-q4_k_m',
      startupTimeoutMs: 60_000,
      messageTimeoutMs: 300_000,
      chat: {},
      tools: ['read_file'],
    });
    const io = { progress: [] as string[], warn: [] as string[], confirmed: [] as string[] };
    const source = await writeModuleDir(
      { ...teamPackManifest(), python: [], commands: [] },
      {
        'team.json': team,
        'designer.json': recipe,
      },
    );
    const recording = new RecordingLogger();
    const installed = await installModule({
      ...props(source),
      logger: recording,
      io: {
        progress: (line) => io.progress.push(line),
        warn: (line) => io.warn.push(line),
        confirm: (summary) => {
          io.confirmed.push(summary);
          return Promise.resolve(true);
        },
      },
    });
    expect(installed).toEqual({
      manifest: parseModuleManifest(JSON.parse(await readFile(join(source, 'module.json'), 'utf8')), 'module.json'),
      dir: join(modulesDir, 'pack_test'),
      upgraded: false,
    });
    // Confirmed once, on the whole summary: the member with its model, no environment and no command.
    expect([io, recording.entries]).toEqual([
      {
        progress: [],
        warn: [],
        confirmed: [
          [
            'module pack_test 0.1.0 (TeamPack)',
            '  hosts:   none (it reaches no network)',
            '  secrets: none',
            '  cost:    local',
            '  team:    designer (qwen3-8b-q4_k_m)',
            '',
          ].join('\n'),
        ],
      },
      [
        {
          level: 'info',
          event: 'module.installed',
          fields: { module: 'pack_test', version: '0.1.0', kind: 'TeamPack' },
        },
      ],
    ]);
    // --uninstall-module removes the pack (R2): the directory goes by one rename aside, the modules folder left empty.
    await removeModuleDirectory(modulesDir, 'pack_test', recording);
    expect(await readdir(modulesDir)).toEqual([]);
  });

  it('installs a pack whose member names a model ladder: printed <name> (ladder <id>), no model asked for (docs/plans/archive/model-ladder.md R10; A10)', async () => {
    const team = JSON.stringify({
      id: 'pack_test',
      description: 'A test pack.',
      entry: 'designer',
      members: [
        { name: 'designer', recipe: 'designer.json' },
        { name: 'coder', recipe: 'coder.json' },
      ],
    });
    const recipe = (id: string, named: Record<string, string>) =>
      JSON.stringify({
        id,
        image: 'default-image',
        description: `The ${id}.`,
        prompt: 'Work.',
        ...named,
        startupTimeoutMs: 60_000,
        messageTimeoutMs: 300_000,
        chat: {},
        tools: ['read_file'],
      });
    const confirmed: string[] = [];
    const source = await writeModuleDir(
      { ...teamPackManifest(), python: [], commands: [] },
      {
        'team.json': team,
        'designer.json': recipe('designer', { model: 'qwen3-8b-q4_k_m' }),
        'coder.json': recipe('coder', { modelLadder: 'coding' }),
      },
    );
    const recording = new RecordingLogger();
    // No pack runtime and no model store: the install has nothing to download a ladder's rung with, and asks for none.
    await installModule({
      ...props(source),
      logger: recording,
      io: {
        progress: () => undefined,
        warn: () => undefined,
        confirm: (summary) => {
          confirmed.push(summary);
          return Promise.resolve(true);
        },
      },
    });
    expect(confirmed.map((c) => c.split('\n').filter((l) => l.startsWith('  team:')))).toEqual([
      ['  team:    designer (qwen3-8b-q4_k_m), coder (ladder coding)'],
    ]);
    expect(recording.entries.map((e) => e.event)).toEqual(['module.installed']);
  });

  it("refuses a pack whose member names a ladder of another module: parseRecipe's does not match (R10; A10)", async () => {
    const source = await writeModuleDir(
      { ...teamPackManifest(), python: [], commands: [] },
      {
        'team.json': JSON.stringify({
          id: 'pack_test',
          description: 'A test pack.',
          entry: 'coder',
          members: [{ name: 'coder', recipe: 'coder.json' }],
        }),
        'coder.json': JSON.stringify({
          id: 'coder',
          image: 'default-image',
          description: 'The coder.',
          prompt: 'Work.',
          modelLadder: 'other/coding',
          startupTimeoutMs: 60_000,
          messageTimeoutMs: 300_000,
          chat: {},
          tools: [],
        }),
      },
    );
    await expect(installModule(props(source))).rejects.toThrow('modelLadder "other/coding" does not match');
    // Refused before anything is copied: no installed folder at all.
    expect(existsSync(join(modulesDir, 'pack_test'))).toBe(false);
  });
});

describe('Definitions resolves a pack team (R3; A3)', () => {
  let tree = '';
  beforeEach(async () => {
    tree = await mkdtemp(join(tmpdir(), 'asha-pack-roots-'));
  });
  afterEach(async () => {
    await rm(tree, { recursive: true, force: true });
  });

  /** A minimal definitions tree: one image, one model entry, one recipe, no teams. */
  async function makeTree(): Promise<void> {
    await mkdir(join(tree, 'images', 'default-image'), { recursive: true });
    await writeFile(join(tree, 'images', 'default-image', 'Dockerfile'), 'FROM x\n');
    await writeFile(join(tree, 'images', 'default-image', 'image.json'), JSON.stringify({ tools: [] }));
    await mkdir(join(tree, 'catalogue'), { recursive: true });
    await cp(
      join(import.meta.dirname, '..', '..', 'catalogue', 'qwen3-8b-q4_k_m.json'),
      join(tree, 'catalogue', 'qwen3-8b-q4_k_m.json'),
    );
    await mkdir(join(tree, 'recipes'), { recursive: true });
    await writeFile(
      join(tree, 'recipes', 'solo.json'),
      JSON.stringify({
        id: 'solo',
        image: 'default-image',
        description: 'A solo recipe.',
        prompt: 'Solo.',
        model: 'qwen3-8b-q4_k_m',
        startupTimeoutMs: 60_000,
        messageTimeoutMs: 300_000,
        chat: {},
        tools: ['read_file'],
      }),
    );
  }

  /** A pack folder under tree/modules/<id>/: team.json, one member recipe, an image, a catalogue entry. */
  async function makePack(id: string, recipeModel = 'qwen3-8b-q4_k_m'): Promise<void> {
    const dir = join(tree, 'modules', id);
    await mkdir(join(dir, 'images', 'pack-image'), { recursive: true });
    await writeFile(join(dir, 'images', 'pack-image', 'Dockerfile'), 'FROM x\n');
    await writeFile(join(dir, 'images', 'pack-image', 'image.json'), JSON.stringify({ tools: [] }));
    await cp(
      join(import.meta.dirname, '..', '..', 'catalogue', 'qwen3-8b-q4_k_m.json'),
      join(dir, 'catalogue', 'qwen3-8b-q4_k_m.json'),
    );
    const manifest = teamPackManifest();
    manifest['id'] = id;
    manifest['python'] = [];
    manifest['commands'] = [];
    const files: Record<string, string> = {
      'team.json': sha('{}'),
      'designer.json': sha('{}'),
      'images/pack-image/Dockerfile': sha('FROM x\n'),
      'images/pack-image/image.json': sha(JSON.stringify({ tools: [] })),
      'catalogue/qwen3-8b-q4_k_m.json': sha(await readFile(join(tree, 'catalogue', 'qwen3-8b-q4_k_m.json'), 'utf8')),
    };
    await writeFile(join(dir, 'module.json'), JSON.stringify({ ...manifest, files }, null, 2));
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id,
        description: `The ${id} team.`,
        entry: 'designer',
        members: [{ name: 'designer', recipe: 'designer.json' }],
      }),
    );
    await writeFile(
      join(dir, 'designer.json'),
      JSON.stringify({
        id: 'designer',
        image: id === 'pack_b' ? 'pack-image' : 'hello-world',
        description: 'The designer.',
        prompt: 'Design.',
        model: recipeModel,
        startupTimeoutMs: 60_000,
        messageTimeoutMs: 300_000,
        chat: {},
        tools: ['read_file'],
      }),
    );
  }

  it('resolves a team only in a pack, from the pack folder, with its member recipe', async () => {
    await makeTree();
    await makePack('pack_a');
    const packs = await loadPackRoots(tree, new Map());
    // The one root whole: its id, its manifest as parsed from the tree's module.json, and its tree folder.
    const dir = join(tree, 'modules', 'pack_a');
    expect(packs).toEqual([
      {
        id: 'pack_a',
        manifest: parseModuleManifest(
          JSON.parse(await readFile(join(dir, 'module.json'), 'utf8')),
          join(dir, 'module.json'),
          'pack_a',
        ),
        dir,
      },
    ]);
    const definitions = new Definitions(tree, packs);
    const team = await definitions.team('pack_a');
    expect(team.id).toBe('pack_a');
    expect(team.members[0]?.recipe.model).toBe('qwen3-8b-q4_k_m');
    expect(team.members[0]?.recipeFile).toBe(join(tree, 'modules', 'pack_a', 'designer.json'));
    const catalog = await definitions.catalog();
    expect(catalog.teams.map((t) => ('id' in t ? t.id : t))).toContainEqual('pack_a');
  });

  it('loadPackRoots: a tree with no modules/ has none; a folder with no module.json, a tree ToolModule and an installed one are no roots; a module.json that is not JSON fails, naming the file, its parse error the cause', async () => {
    await makeTree();
    // No modules/ folder at all: no roots, and no failure.
    expect(await loadPackRoots(tree, new Map())).toEqual([]);
    await makePack('pack_a');
    // A folder holding no module.json is no module, and a ToolModule in the tree is no pack: both skipped.
    await mkdir(join(tree, 'modules', 'empty'), { recursive: true });
    const toolFiles = {
      'index.mjs': 'export async function call() {}\n',
      'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}\n',
    };
    await writeModuleDir(toolModuleManifest(), toolFiles, join(tree, 'modules'));
    // An installed ToolModule of another id: installed, but no pack root either.
    const installedTool = await writeModuleDir(
      { ...toolModuleManifest(), id: 'other_tool' },
      toolFiles,
      join(tree, 'home', 'modules'),
    );
    const installed = new Map([
      [
        'other_tool',
        {
          manifest: parseModuleManifest(
            JSON.parse(await readFile(join(installedTool, 'module.json'), 'utf8')),
            join(installedTool, 'module.json'),
            'other_tool',
          ),
          dir: installedTool,
        },
      ],
    ]);
    const packDir = join(tree, 'modules', 'pack_a');
    expect(await loadPackRoots(tree, installed)).toEqual([
      {
        id: 'pack_a',
        manifest: parseModuleManifest(
          JSON.parse(await readFile(join(packDir, 'module.json'), 'utf8')),
          join(packDir, 'module.json'),
          'pack_a',
        ),
        dir: packDir,
      },
    ]);
    // A module.json that is not JSON fails the load, naming the file, with JSON.parse's own error as its cause.
    const broken = join(tree, 'modules', 'broken', 'module.json');
    await mkdir(join(tree, 'modules', 'broken'));
    await writeFile(broken, '{not json');
    const parseError = (() => {
      try {
        JSON.parse('{not json');
        return undefined;
      } catch (error) {
        return error as Error;
      }
    })();
    const error = await loadPackRoots(tree, installed).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new Error(`${broken} does not read as JSON: ${present(parseError, "JSON.parse's error").message}`, {
        cause: parseError,
      }),
    );
    expect((error as Error).cause).toBeInstanceOf(SyntaxError);
  });

  it('the installed copy of a pack shadows the tree’s of the same id (R3): the team resolves from the installed folder alone', async () => {
    await makeTree();
    await makePack('pack_a');
    // The installed copy, under the home's modules/ — a different folder the daemon staged by --install-module.
    const installedDir = join(tree, 'home', 'modules', 'pack_a');
    await mkdir(installedDir, { recursive: true });
    await writeFile(
      join(installedDir, 'module.json'),
      JSON.stringify({
        id: 'pack_a',
        version: '0.1.0',
        kind: 'TeamPack',
        licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0.txt', read: '2026-10-25' },
        cost: { model: 'local' },
        hosts: [],
        secrets: [],
        python: [],
        commands: [],
        files: {
          'team.json': createHash('sha256').update('the installed team.json bytes').digest('hex'),
          'designer.json': createHash('sha256').update('the installed r.json bytes').digest('hex'),
        },
      }),
    );
    await writeFile(
      join(installedDir, 'team.json'),
      JSON.stringify({
        id: 'pack_a',
        description: 'The installed one.',
        entry: 'designer',
        members: [{ name: 'designer', recipe: 'designer.json' }],
      }),
    );
    await writeFile(
      join(installedDir, 'designer.json'),
      JSON.stringify({
        id: 'designer',
        image: 'default-image',
        description: 'The installed designer.',
        prompt: 'Design.',
        model: 'qwen3-8b-q4_k_m',
        startupTimeoutMs: 60_000,
        messageTimeoutMs: 300_000,
        chat: {},
        tools: ['read_file'],
      }),
    );
    const installed = new Map([
      [
        'pack_a',
        {
          manifest: parseModuleManifest(
            JSON.parse(await readFile(join(installedDir, 'module.json'), 'utf8')),
            `${installedDir}/module.json`,
            'pack_a',
          ),
          dir: installedDir,
        },
      ],
    ]);
    const packs = await loadPackRoots(tree, installed);
    // The installed root alone, whole: the tree's copy of the same id is not read.
    expect(packs).toEqual([
      { id: 'pack_a', manifest: present(installed.get('pack_a'), 'pack_a').manifest, dir: installedDir },
    ]);
    const definitions = new Definitions(tree, packs);
    const team = await definitions.team('pack_a');
    expect(team.members[0]?.recipeFile).toBe(join(installedDir, 'designer.json'));
  });

  it('refuses a team, an image and a catalogue entry defined in the tree and a pack, naming both files', async () => {
    await makeTree();
    await makePack('pack_a');
    // The tree's own image of the pack's image's name: the image is defined in both.
    await mkdir(join(tree, 'images', 'pack-image'), { recursive: true });
    await writeFile(join(tree, 'images', 'pack-image', 'Dockerfile'), 'FROM x\n');
    await writeFile(join(tree, 'images', 'pack-image', 'image.json'), JSON.stringify({ tools: [] }));
    await mkdir(join(tree, 'teams', 'pack_a'), { recursive: true });
    await writeFile(
      join(tree, 'teams', 'pack_a', 'team.json'),
      JSON.stringify({
        id: 'pack_a',
        description: 'The tree one.',
        entry: 'designer',
        members: [{ name: 'designer', recipe: 'm.json' }],
      }),
    );
    await writeFile(
      join(tree, 'teams', 'pack_a', 'm.json'),
      JSON.stringify({
        id: 'm',
        image: 'default-image',
        description: 'x',
        prompt: 'x',
        model: 'qwen3-8b-q4_k_m',
        startupTimeoutMs: 60_000,
        messageTimeoutMs: 300_000,
        chat: {},
        tools: ['read_file'],
      }),
    );
    const definitions = new Definitions(tree, await loadPackRoots(tree, new Map()));
    const refused = (attempt: Promise<unknown>) =>
      attempt.then(
        () => 'resolved',
        (e: unknown) => e,
      );
    const twice = (what: string, file: string, packFile: string) =>
      `${what} is defined twice: ${join(tree, file)} and ${join(tree, 'modules', 'pack_a', packFile)} (3d-modeler R3)`;
    // Each refusal whole, its class and the two files: the tree's, then the pack's.
    expect([
      await refused(definitions.team('pack_a')),
      await refused(definitions.image('pack-image')),
      await refused(definitions.model('qwen3-8b-q4_k_m')),
    ]).toStrictEqual([
      new TeamDefinitionError(
        join(tree, 'teams', 'pack_a', 'team.json'),
        null,
        twice('team "pack_a"', 'teams/pack_a/team.json', 'team.json'),
      ),
      new DefinitionError(
        join(tree, 'images', 'pack-image', 'Dockerfile'),
        twice('image "pack-image"', 'images/pack-image/Dockerfile', 'images/pack-image/Dockerfile'),
      ),
      new DefinitionError(
        join(tree, 'catalogue', 'qwen3-8b-q4_k_m.json'),
        twice('catalogue entry "qwen3-8b-q4_k_m"', 'catalogue/qwen3-8b-q4_k_m.json', 'catalogue/qwen3-8b-q4_k_m.json'),
      ),
    ]);
  });

  it('refuses an image defined in two packs, naming both files (two packs cannot share a team id: it is the pack id, R3)', async () => {
    await makeTree();
    await makePack('pack_a');
    await makePack('pack_b');
    const definitions = new Definitions(tree, await loadPackRoots(tree, new Map()));
    // Each pack's team resolves from its own folder, its one member's recipe there.
    for (const id of ['pack_a', 'pack_b']) {
      const team = await definitions.team(id);
      expect([team.id, team.members.map((m) => [m.name, m.recipeFile])]).toEqual([
        id,
        [['designer', join(tree, 'modules', id, 'designer.json')]],
      ]);
    }
    const first = join(tree, 'modules', 'pack_a', 'images', 'pack-image', 'Dockerfile');
    await expect(definitions.image('pack-image')).rejects.toStrictEqual(
      new DefinitionError(
        first,
        `image "pack-image" is defined twice: ${first} and ${join(tree, 'modules', 'pack_b', 'images', 'pack-image', 'Dockerfile')} (3d-modeler R3)`,
      ),
    );
  });
});

describe("a pack command's container call (R4–R6; A5's unit half)", () => {
  /**
   * The calls' clock and bound timer: the clock stands still at 1,000 ms, so every duration is 0 and every bound left
   * whole; each bound armed is recorded by its ms, and each cancel counted. No real timer runs.
   */
  function clock() {
    const record = { armed: [] as number[], cancelled: 0 };
    const setTimer: SetTimer = (_callback, ms) => {
      record.armed.push(ms);
      return () => {
        record.cancelled += 1;
      };
    };
    return { record, setTimer, now: () => 1_000 };
  }
  /** The props a test does not exercise, each recording its calls: none of them may be asked here. */
  function unasked() {
    const asked: unknown[][] = [];
    return {
      asked,
      slot: (module: string, channel: string) => {
        asked.push(['slot', module, channel]);
        return Promise.resolve(undefined);
      },
      storedSecrets: () => {
        asked.push(['storedSecrets']);
        return Promise.resolve([]);
      },
      afterChecks: () => {
        asked.push(['afterChecks']);
        return Promise.resolve();
      },
    };
  }
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  /** A container no host-path test may create: the host executor never runs one. */
  const failContainer: PluginContainer = {
    create: () => Promise.reject(new Error('a host call creates no container')),
    copyIn: () => Promise.reject(new Error('a host call copies in through the call folder')),
    run: () => Promise.reject(new Error('a host call runs on the server')),
    copyOut: () => Promise.reject(new Error('a host call reads its writes back from the call folder')),
    remove: () => Promise.resolve(undefined),
  };

  /** A pack directory with one container environment, and the pack's parsed manifest. */
  async function makePack(): Promise<{ dir: string; manifest: ModuleManifest }> {
    const root = await mkdtemp(join(tmpdir(), 'asha-pack-call-'));
    const dir = join(root, 'pack_test');
    await mkdir(join(dir, 'python', 'csg'), { recursive: true });
    await writeFile(join(dir, 'python', 'csg', 'requirements.lock'), LOCK);
    await writeFile(join(dir, 'python', 'csg', 'licences.json'), LICENCES);
    const manifest = parseModuleManifest({ ...teamPackManifest(), files: teamPackFiles() }, 'module.json');
    return { dir, manifest };
  }

  /**
   * A PluginRunner whose fake container records each step it is asked for and exits 0, on the still clock; the specs
   * it was given, the probes imagePresent saw, the steps, the log and the other props' calls.
   */
  function runner(dir: string, present: boolean) {
    const specs: PluginSpec[] = [];
    const probes: [string, string][] = [];
    const steps: unknown[][] = [];
    const container: PluginContainer = {
      create: () => {
        steps.push(['create']);
        return Promise.resolve(undefined);
      },
      copyIn: (_archive, timeoutMs) => {
        steps.push(['copyIn', timeoutMs]);
        return Promise.resolve({ kind: 'exited' as const, code: 0, stderr: '' });
      },
      run: (timeoutMs, maxBytes) => {
        steps.push(['run', timeoutMs, maxBytes]);
        return Promise.resolve({
          kind: 'exited',
          code: 0,
          stdout: Buffer.from('ok'),
          stderr: Buffer.from(''),
          stdoutBytes: 2,
          stderrBytes: 0,
        });
      },
      copyOut: () => {
        throw new Error('no write set');
      },
      remove: () => {
        steps.push(['remove']);
        return Promise.resolve(undefined);
      },
    };
    const time = clock();
    const other = unasked();
    const recording = new RecordingLogger();
    const plugins = new PluginRunner({
      runtime: { pluginContainer: (spec) => (specs.push(spec), container) },
      imagePresent: (repository, digest) => {
        probes.push([repository, digest]);
        return Promise.resolve(present);
      },
      pythonServer: {
        call: () => Promise.reject(new Error('no host server in the container tests')),
      },
      pythonHostEnv: () => Promise.reject(new Error('no host environment in the container tests')),
      installCommand: TREE_COMMAND,
      slot: other.slot,
      files: {
        boundsOf: () => DEFAULT_CHANNEL_BOUNDS,
        readForPlugin: () => {
          throw new Error('no read set');
        },
        writeFromPlugin: () => {
          throw new Error('no write set');
        },
      },
      storedSecrets: other.storedSecrets,
      logger: recording,
      ashaHome: dir,
      modelsDir: join(dir, 'models'),
      checkout: join(dir, 'checkout'),
      userHome: join(dir, 'user'),
      stagingDir: dir,
      newId: () => 'a'.repeat(32),
      now: time.now,
      setTimer: time.setTimer,
      afterChecks: other.afterChecks,
    });
    return { plugins, specs, probes, steps, logger: recording, time: time.record, asked: other.asked };
  }

  /** The digest the installer built pack_test's csg image under (the lock and checks/ of makePack's folder), pinned. */
  const CSG_DIGEST = 'sha256:4359326ec57aa58a6f588620e2e893e5ca0104c17cd08cc2872b68f543261490';
  /** What every call here records of its arguments, `{"spec":"hello"}`, by sha256 (never the arguments themselves). */
  const HELLO_SHA = sha(JSON.stringify({ spec: 'hello' }));

  // The call tests' command carries a string argument only: a path argument would bring the channel space's
  // copy machinery in, which the plugins tests own (tests/unit/modules-plugins.test.ts).
  const parsedPack = parseModuleManifest(
    {
      ...teamPackManifest(),
      files: teamPackFiles(),
      commands: [
        {
          ...(teamPackManifest()['commands'] as Record<string, unknown>[])[0],
          arguments: { spec: { type: 'string', pattern: '^[a-z]{1,10}$', description: 'The spec.' } },
        },
      ],
    },
    'module.json',
  );
  const command = present(parsedPack.kind === 'TeamPack' ? parsedPack.commands[0] : undefined, 'the manifest command');

  it('runs in the environment image, on no network, with the prefix words before the arguments and no secret', async () => {
    const { dir, manifest } = await makePack();
    const r = runner(dir, true);
    const outcome = await r.plugins.call({
      agent: 'agent-1',
      channel: 'ch',
      plugin: { manifest, dir },
      command,
      arguments: { spec: 'hello' },
      roots: [],
      consequential: false,
      abandon: new AbortController().signal,
    });
    expect(outcome).toEqual({ ok: true, result: { exit_code: 0, stdout: 'ok', stderr: '' } });
    // The environment's image probed once, by its repository and the digest the installer built it under.
    expect(r.probes).toEqual([['asha-env-pack_test-csg', CSG_DIGEST]]);
    // The one container's spec whole: R5, R6 (A6) the environment's declared limits, running as 1000:1000, on no
    // network, no secret in its environment, the prefix's words before the argument.
    expect(r.specs).toEqual([
      {
        name: 'asha-env-pack_test-csg-aaaaaaaaaaaa',
        image: `asha-env-pack_test-csg:${CSG_DIGEST.slice('sha256:'.length)}`,
        network: 'none',
        entrypoint: 'python',
        args: ['-I', '-B', '/opt/asha/checks/spec.py', 'hello'],
        env: {},
        labels: { 'asha.module': 'pack_test', 'asha.channel': 'ch' },
        limits: { memoryGiB: 4, cpus: 2 },
        user: '1000:1000',
      },
    ]);
    // The container created, given the read set within the bound left (all of it, on the still clock), run within it
    // capturing at most MAX_CAPTURE_BYTES, and removed once, after the run.
    expect(r.steps).toEqual([['create'], ['copyIn', 60_000], ['run', 60_000, MAX_CAPTURE_BYTES], ['remove']]);
    // The call's bound armed once at the command's timeoutMs, and cancelled once as the call ended.
    expect(r.time).toEqual({ armed: [60_000], cancelled: 1 });
    // The secrets read and the checks' hook run once each; a pack command takes no module slot.
    expect(r.asked).toEqual([['storedSecrets'], ['afterChecks']]);
    // Said once, at info, whole: no arguments (their sha256), no paths, its 0 ms on the still clock, its exit.
    expect(r.logger.entries).toEqual([
      {
        level: 'info',
        event: 'plugin.call',
        fields: {
          agent: 'agent-1',
          plugin: 'pack_test',
          command: 'spec_write',
          argumentsSha256: HELLO_SHA,
          pathsIn: [],
          pathsBack: [],
          durationMs: 0,
          exitCode: 0,
          outcome: 'ok',
        },
      },
    ]);
  });

  it('a missing environment image fails module_unavailable, naming the install command', async () => {
    const { dir, manifest } = await makePack();
    const r = runner(dir, false);
    const outcome = await r.plugins.call({
      agent: 'agent-1',
      channel: 'ch',
      plugin: { manifest, dir },
      command,
      arguments: { spec: 'hello' },
      roots: [],
      consequential: false,
      abandon: new AbortController().signal,
    });
    const detail =
      'the image of environment csg of pack pack_test is not built: asha --install-module path=modules/pack_test --yes builds it (docs/plans/archive/nonneural-3d-modeler.md R4)';
    // The outcome whole, logged; the log's one record of it whole; no container made.
    expect(outcome).toEqual({ ok: false, reason: 'module_unavailable', detail, logged: true });
    expect(r.logger.entries).toEqual([
      {
        level: 'error',
        event: 'plugin.failed',
        fields: {
          agent: 'agent-1',
          plugin: 'pack_test',
          command: 'spec_write',
          argumentsSha256: HELLO_SHA,
          pathsIn: [],
          pathsBack: [],
          durationMs: 0,
          outcome: 'module_unavailable',
          reason: 'module_unavailable',
          error: new Error(detail),
        },
      },
    ]);
    expect([r.probes, r.specs, r.steps, r.time, r.asked]).toEqual([
      [['asha-env-pack_test-csg', CSG_DIGEST]],
      [],
      [],
      { armed: [60_000], cancelled: 1 },
      [['storedSecrets'], ['afterChecks']],
    ]);
  });

  it("a host-environment command's call goes through the host executor (R7; A8's plugins half)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'asha-pack-host-')));
    dirs.push(root);
    const dir = join(root, 'pack_test');
    await mkdir(join(dir, 'python', 'mesh'), { recursive: true });
    await writeFile(join(dir, 'python', 'mesh', 'requirements.lock'), LOCK);
    await writeFile(join(dir, 'python', 'mesh', 'licences.json'), LICENCES);
    await writeFile(join(dir, 'python', 'mesh', 'serve.py'), 'serve');
    const hostManifest = parseModuleManifest(
      {
        ...teamPackManifest(),
        python: [
          {
            id: 'mesh',
            mode: 'host',
            python: '3.13',
            lock: 'python/mesh/requirements.lock',
            licences: 'python/mesh/licences.json',
            memoryGiB: 12,
            serve: { entry: 'python/mesh/serve.py' },
          },
        ],
        commands: [
          {
            ...(teamPackManifest()['commands'] as Record<string, unknown>[])[0],
            env: 'mesh',
            prefix: [],
            arguments: {
              spec: { type: 'string', pattern: '^[a-z]{1,10}$', description: 'The spec.' },
              out: { type: 'path', mode: 'write', description: 'The output folder.' },
            },
          },
        ],
        files: {
          'team.json': sha('{}'),
          'designer.json': sha('{}'),
          'python/mesh/requirements.lock': sha(LOCK),
          'python/mesh/licences.json': sha(LICENCES),
          'python/mesh/serve.py': sha('serve'),
          'checks/spec.py': sha('x'),
        },
      },
      'module.json',
    );
    const workRoot = join(root, 'roots', 'work');
    await mkdir(workRoot, { recursive: true });
    const hostErrors: Record<string, unknown>[] = [];
    const hostLogger: Logger = {
      info() {},
      warn() {},
      error(_event, fields) {
        hostErrors.push(fields);
      },
    };
    const calls: unknown[][] = [];
    const hostEnvs: unknown[][] = [];
    const containerSpecs: PluginSpec[] = [];
    const time = clock();
    const other = unasked();
    const hostEnv = (pack: string, envId: string) => ({
      pack,
      env: envId,
      venv: '/models/python-0123456789abcdef',
      bundle: '/models/python-0123456789abcdef/Python-6f86e1882dc8.app',
      entry: join(dir, 'python', 'mesh', 'serve.py'),
      bundleId: 'ai.simplyautonomous.asha.python.6f86e1882dc8',
      memoryGiB: 4,
      models: [],
    });
    const plugins = new PluginRunner({
      runtime: { pluginContainer: (spec) => (containerSpecs.push(spec), failContainer) },
      imagePresent: () => Promise.reject(new Error('a host call probes no image')),
      pythonServer: {
        call: async (env, command, args, dir2) => {
          calls.push([env, command, args, dir2]);
          // The server makes its out folder and writes its result under the mapped out path, as serve.py would.
          await mkdir(oneArgument(args, 'out'), { recursive: true });
          await writeFile(join(oneArgument(args, 'out'), 'result.txt'), 'result');
          // Its text names host paths, the call folder's and the home's: the agent sees each as it may (R1-SECURITY-001).
          return {
            exit_code: 0,
            stdout: 'ok',
            stderr: `wrote ${oneArgument(args, 'out')}/result.txt with ${join(root, 'asha', 'models', 'm')}`,
          };
        },
      },
      pythonHostEnv: (plugin, envId) => {
        hostEnvs.push([plugin, envId]);
        return Promise.resolve(hostEnv(plugin.manifest.id, envId));
      },
      installCommand: TREE_COMMAND,
      slot: other.slot,
      files: {
        boundsOf: () => DEFAULT_CHANNEL_BOUNDS,
        readForPlugin: () => {
          throw new Error('no read set');
        },
        writeFromPlugin: () => {
          throw new Error('no write set');
        },
      },
      storedSecrets: other.storedSecrets,
      logger: hostLogger,
      ashaHome: join(root, 'asha'),
      modelsDir: join(root, 'models'),
      checkout: join(root, 'checkout'),
      userHome: join(root, 'user'),
      stagingDir: root,
      newId: () => 'b'.repeat(32),
      now: time.now,
      setTimer: time.setTimer,
      afterChecks: other.afterChecks,
    });
    const hostCommand = present(
      hostManifest.kind === 'TeamPack' ? hostManifest.commands[0] : undefined,
      'the host command',
    );
    const outcome = await plugins.call({
      agent: 'agent-1',
      channel: 'ch',
      plugin: { manifest: hostManifest, dir },
      command: hostCommand,
      arguments: { spec: 'hello', out: '/roots/work/out' },
      roots: [{ name: 'work', host: workRoot, mode: 'read-write' }],
      consequential: false,
      abandon: new AbortController().signal,
    });
    expect({ outcome, errors: hostErrors }, JSON.stringify(hostErrors)).toEqual({
      outcome: {
        ok: true,
        result: { exit_code: 0, stdout: 'ok', stderr: 'wrote /roots/work/out/result.txt with $ASHA_HOME/models/m' },
      },
      errors: [],
    });
    // The environment asked for once, for this pack and env; one call over the socket with its whole arguments, the
    // write path mapped into the call folder, in that folder; no container created.
    const callDir = join(root, 'asha', 'python-work', 'pack_test', 'mesh', 'bbbbbbbbbbbb');
    expect({ hostEnvs, calls, containerSpecs }).toEqual({
      hostEnvs: [[{ manifest: hostManifest, dir }, 'mesh']],
      calls: [
        [
          hostEnv('pack_test', 'mesh'),
          'spec_write',
          { spec: 'hello', out: join(callDir, 'out', 'roots', 'work', 'out') },
          callDir,
        ],
      ],
      containerSpecs: [],
    });
    // The bound armed once at the command's timeoutMs and cancelled once; the secrets and the checks' hook once each.
    expect([time.record, other.asked]).toEqual([
      { armed: [60_000], cancelled: 1 },
      [['storedSecrets'], ['afterChecks']],
    ]);
    // The write read back into the root, and the call folder removed on success.
    expect(await readFile(join(workRoot, 'out', 'result.txt'), 'utf8')).toBe('result');
    await expect(stat(join(root, 'asha', 'python-work', 'pack_test', 'mesh', 'bbbbbbbbbbbb'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('a link the host server left in out/ is refused by the write-back, the call folder still removed', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'asha-pack-host-')));
    dirs.push(root);
    const dir = join(root, 'pack_test');
    await mkdir(join(dir, 'python', 'mesh'), { recursive: true });
    await writeFile(join(dir, 'python', 'mesh', 'requirements.lock'), LOCK);
    await writeFile(join(dir, 'python', 'mesh', 'licences.json'), LICENCES);
    await writeFile(join(dir, 'python', 'mesh', 'serve.py'), 'serve');
    const hostManifest = parseModuleManifest(
      {
        ...teamPackManifest(),
        python: [
          {
            id: 'mesh',
            mode: 'host',
            python: '3.13',
            lock: 'python/mesh/requirements.lock',
            licences: 'python/mesh/licences.json',
            memoryGiB: 12,
            serve: { entry: 'python/mesh/serve.py' },
          },
        ],
        commands: [
          {
            ...(teamPackManifest()['commands'] as Record<string, unknown>[])[0],
            env: 'mesh',
            prefix: [],
            arguments: { out: { type: 'path', mode: 'write', description: 'The output folder.' } },
          },
        ],
        files: {
          'team.json': sha('{}'),
          'designer.json': sha('{}'),
          'python/mesh/requirements.lock': sha(LOCK),
          'python/mesh/licences.json': sha(LICENCES),
          'python/mesh/serve.py': sha('serve'),
          'checks/spec.py': sha('x'),
        },
      },
      'module.json',
    );
    const workRoot = join(root, 'roots', 'work');
    await mkdir(workRoot, { recursive: true });
    const time = clock();
    const recording = new RecordingLogger();
    const plugins = new PluginRunner({
      runtime: { pluginContainer: () => failContainer },
      imagePresent: () => Promise.resolve(true),
      pythonServer: {
        call: async (_env, _command, args) => {
          // The server makes its out folder and leaves a symbolic link in it: the write-back refuses it by name.
          const out = oneArgument(args, 'out');
          await mkdir(out, { recursive: true });
          await symlink(join(workRoot, 'elsewhere'), join(out, 'link.txt'));
          return { exit_code: 0, stdout: 'ok', stderr: '' };
        },
      },
      pythonHostEnv: (plugin, envId) =>
        Promise.resolve({
          pack: plugin.manifest.id,
          env: envId,
          venv: '/models/python-0123456789abcdef',
          bundle: '/models/python-0123456789abcdef/Python-6f86e1882dc8.app',
          entry: join(dir, 'python', 'mesh', 'serve.py'),
          bundleId: 'ai.simplyautonomous.asha.python.6f86e1882dc8',
          memoryGiB: 4,
          models: [],
        }),
      installCommand: TREE_COMMAND,
      slot: () => Promise.resolve(undefined),
      files: {
        boundsOf: () => DEFAULT_CHANNEL_BOUNDS,
        readForPlugin: () => {
          throw new Error('no read set');
        },
        writeFromPlugin: () => {
          throw new Error('no write set');
        },
      },
      storedSecrets: () => Promise.resolve([]),
      logger: recording,
      ashaHome: join(root, 'asha'),
      modelsDir: join(root, 'models'),
      checkout: join(root, 'checkout'),
      userHome: join(root, 'user'),
      stagingDir: root,
      newId: () => 'b'.repeat(32),
      now: time.now,
      setTimer: time.setTimer,
      afterChecks: () => Promise.resolve(),
    });
    const hostCommand = present(
      hostManifest.kind === 'TeamPack' ? hostManifest.commands[0] : undefined,
      'the host command',
    );
    const outcome = await plugins.call({
      agent: 'agent-1',
      channel: 'ch',
      plugin: { manifest: hostManifest, dir },
      command: hostCommand,
      arguments: { out: '/roots/work/out' },
      roots: [{ name: 'work', host: workRoot, mode: 'read-write' }],
      consequential: false,
      abandon: new AbortController().signal,
    });
    const detail = 'out/link.txt: a symbolic link is not a directory or a regular file';
    // The refusal whole, logged once whole; the bound armed and cancelled once.
    expect([outcome, recording.entries, time.record]).toEqual([
      { ok: false, reason: 'path_refused', detail, logged: true },
      [
        {
          level: 'error',
          event: 'plugin.failed',
          fields: {
            agent: 'agent-1',
            plugin: 'pack_test',
            command: 'spec_write',
            argumentsSha256: sha(JSON.stringify({ out: '/roots/work/out' })),
            pathsIn: [],
            pathsBack: ['/roots/work/out'],
            durationMs: 0,
            outcome: 'path_refused',
            reason: 'path_refused',
            error: new Error(detail),
          },
        },
      ],
      { armed: [60_000], cancelled: 1 },
    ]);
    await expect(stat(join(root, 'asha', 'python-work', 'pack_test', 'mesh', 'bbbbbbbbbbbb'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe("a launch granting a pack command (R4's launch half, R6; A6's launch half)", () => {
  /** The pack, installed at a directory holding its lock (so the launch reads the same digest the installer built). */
  async function installedPack(): Promise<InstalledModule> {
    const manifest = { ...teamPackManifest(), files: teamPackFiles() };
    const dir = await writeModuleDir(teamPackManifest(), {
      'team.json': '{}',
      'designer.json': '{}',
      'python/csg/requirements.lock': LOCK,
      'python/csg/licences.json': LICENCES,
      'checks/spec.py': 'x',
    });
    return { manifest: parseModuleManifest(manifest, 'module.json'), dir };
  }

  const RECIPE: Recipe = {
    ladder: null,
    id: 'csg',
    image: 'default-image',
    description: 'x',
    prompt: 'x',
    model: 'qwen3-8b-q4_k_m',
    startupTimeoutMs: 10_000,
    messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS,
    chat: {},
    embeddingModel: null,
    tools: [],
    documents: [],
    persist: [],
    modules: ['pack_test/spec_write'],
    roots: [],
  };

  /** The launch's module check of the pack, with every probe it made: the images by repository and digest, the VM reads. */
  async function check(
    pack: InstalledModule,
    imagePresent: boolean,
    vm: { memoryGiB: number; cpus: number },
  ): Promise<{ outcome: LaunchModules | Error; probes: unknown[][] }> {
    const probes: unknown[][] = [];
    const outcome = await checkLaunchModules(
      {
        installed: new Map([[pack.manifest.id, pack]]),
        meter: () => 'disabled',
        ashaHome: '/asha-home',
        home: '/home',
        imagePresent: (repository, digest) => {
          probes.push(['imagePresent', repository, digest]);
          return Promise.resolve(imagePresent);
        },
        vmResources: () => {
          probes.push(['vmResources']);
          return Promise.resolve(vm);
        },
        hostBundlePresent: () => Promise.reject(new Error('a container environment has no host bundle')),
        installCommand: TREE_COMMAND,
        installFailure: () => undefined,
        loadRefusal: () => undefined,
        missingSecrets: () => Promise.resolve([]),
      },
      RECIPE,
      'recipes/csg.json',
      [],
      false,
      'hello-world',
    ).catch((e: unknown) => e as Error);
    return { outcome, probes };
  }
  /** The csg image's digest over installedPack()'s lock and checks/: the one the installer builds it under. */
  const LAUNCH_DIGEST = 'sha256:1d60a41ea79469d4b4085b89d8d73b380914e10879a569bee5f46388e1ff0f58';
  /** A container environment's probes: the VM read once, then the image probed once. */
  const PROBED = [['vmResources'], ['imagePresent', 'asha-env-pack_test-csg', LAUNCH_DIGEST]];

  it('passes with the image built and the limits inside the VM, the pack acting as installed for grants', async () => {
    const pack = await installedPack();
    const { outcome, probes } = await check(pack, true, { memoryGiB: 8, cpus: 4 });
    expect(probes).toEqual(PROBED);
    const command = present((pack.manifest as TeamPackManifest).commands[0], 'the command');
    // The one tool, whole: its wire name, the pack, the command's declaration; nothing cloud, no root, trusted input.
    expect(outcome).toEqual({
      grants: [{ module: 'pack_test', command: 'spec_write' }],
      tools: new Map([
        [
          'pack_test__spec_write',
          {
            wire: 'pack_test__spec_write',
            module: 'pack_test',
            tool: 'spec_write',
            installed: pack,
            classes: [],
            timeoutMs: 60_000,
            description: 'Validates and writes the build spec.',
            // The model sees each argument as a described string, both required; no pattern, no path mode.
            parameters: {
              type: 'object',
              properties: {
                build: { type: 'string', description: 'The build folder.' },
                spec: { type: 'string', description: 'The spec JSON.' },
              },
              required: ['build', 'spec'],
            },
            kind: 'command',
            declaration: command,
          },
        ],
      ]),
      // A team pack acquires no container or network of its own.
      acquire: [],
      cloudGranted: false,
      cloud: [],
      chat: undefined,
      embedding: undefined,
      roots: [],
      untrustedInput: false,
      off: [],
    });
  });

  it('a missing environment image is refused, naming the environment and the install command (R4)', async () => {
    const pack = await installedPack();
    const { outcome, probes } = await check(pack, false, { memoryGiB: 8, cpus: 4 });
    expect(outcome).toStrictEqual(
      new ModuleRefused(
        'recipes/csg.json: it grants pack_test/spec_write, and environment csg of pack pack_test has no built image: asha --install-module path=modules/pack_test --yes builds it (docs/plans/archive/nonneural-3d-modeler.md R4)',
      ),
    );
    expect(probes).toEqual(PROBED);
  });

  it('an environment asking more memory than the VM has is refused, naming the values (R6)', async () => {
    const pack = await installedPack();
    const { outcome, probes } = await check(pack, true, { memoryGiB: 3, cpus: 4 });
    expect(outcome).toStrictEqual(
      new ModuleRefused(
        "recipes/csg.json: it grants pack_test/spec_write, and environment csg of pack pack_test asks for 4 GiB and 2 CPUs, over the colima VM's 3 GiB and 4 CPUs (docs/plans/archive/nonneural-3d-modeler.md R6)",
      ),
    );
    // Refused on its limits before the image is probed.
    expect(probes).toEqual([['vmResources']]);
  });

  it('an environment asking more CPUs than the VM has is refused, naming the values (R6)', async () => {
    const pack = await installedPack();
    const { outcome, probes } = await check(pack, true, { memoryGiB: 8, cpus: 1 });
    expect(outcome).toStrictEqual(
      new ModuleRefused(
        "recipes/csg.json: it grants pack_test/spec_write, and environment csg of pack pack_test asks for 4 GiB and 2 CPUs, over the colima VM's 8 GiB and 1 CPUs (docs/plans/archive/nonneural-3d-modeler.md R6)",
      ),
    );
    // Refused on its limits before the image is probed.
    expect(probes).toEqual([['vmResources']]);
  });

  it('a container environment with no limits, which the parser never yields, fails loudly — no default stands in (R5-DESIGN-006)', async () => {
    const pack = await installedPack();
    const manifest = pack.manifest as TeamPackManifest;
    const python = manifest.python.map((env) => ({ ...env, limits: undefined }));
    const noLimits: InstalledModule = { ...pack, manifest: { ...manifest, python } };
    const { outcome, probes } = await check(noLimits, true, { memoryGiB: 8, cpus: 4 });
    // A plain Error naming the broken invariant, not a refusal; the VM read, no image probed.
    expect([outcome, probes]).toStrictEqual([
      new Error(
        "environment csg of pack pack_test's limits (a container environment's) is missing (received undefined); the caller's invariant does not hold",
      ),
      [['vmResources']],
    ]);
  });

  it('a host environment without its venv is refused, naming the environment and the install command (R7)', async () => {
    const dir = join(await homeOfLaunch(), 'pack_test');
    await mkdir(join(dir, 'python', 'mesh'), { recursive: true });
    await writeFile(join(dir, 'python', 'mesh', 'requirements.lock'), LOCK);
    await writeFile(join(dir, 'python', 'mesh', 'licences.json'), LICENCES);
    const hostManifest = parseModuleManifest(
      {
        ...teamPackManifest(),
        python: [
          {
            id: 'mesh',
            mode: 'host',
            python: '3.14',
            lock: 'python/mesh/requirements.lock',
            licences: 'python/mesh/licences.json',
            memoryGiB: 12,
            serve: { entry: 'python/mesh/serve.py' },
          },
        ],
        commands: [
          {
            ...(teamPackManifest()['commands'] as Record<string, unknown>[])[0],
            env: 'mesh',
            prefix: [],
          },
        ],
        files: {
          'team.json': sha('{}'),
          'designer.json': sha('{}'),
          'python/mesh/requirements.lock': sha(LOCK),
          'python/mesh/licences.json': sha(LICENCES),
          'python/mesh/serve.py': sha('serve'),
          'checks/spec.py': sha('x'),
        },
      },
      'module.json',
    );
    const pack = { manifest: hostManifest, dir };
    const recipe = { ...RECIPE, modules: ['pack_test/spec_write'] };
    const asked: (readonly string[])[] = [];
    await expect(
      checkLaunchModules(
        {
          installed: new Map([[pack.manifest.id, pack]]),
          meter: () => 'disabled',
          ashaHome: '/asha-home',
          home: '/home',
          imagePresent: () => Promise.resolve(true),
          vmResources: () => Promise.resolve({ memoryGiB: 8, cpus: 4 }),
          hostBundlePresent: (lock, packId, env) => {
            asked.push([lock, packId, env]);
            return Promise.resolve(false);
          },
          installCommand: TREE_COMMAND,
          installFailure: () => undefined,
          loadRefusal: () => undefined,
          missingSecrets: () => Promise.resolve([]),
        },
        recipe,
        'recipes/csg.json',
        [],
        false,
        'hello-world',
      ),
    ).rejects.toStrictEqual(
      new ModuleRefused(
        'recipes/csg.json: it grants pack_test/spec_write, and environment mesh of pack pack_test has no venv or no bundle for this home: asha --install-module path=modules/pack_test --yes builds them (docs/plans/archive/host-pack-auto-install.md R5, R10)',
      ),
    );
    // The check asks for this home's bundle of exactly this pack's environment, by its lock's sha256
    // (host-pack-auto-install R10).
    expect(asked).toEqual([[sha(LOCK), 'pack_test', 'mesh']]);
    // With the bundle present the launch passes: the one grant, its tool, nothing acquired.
    const passed = await checkLaunchModules(
      {
        installed: new Map([[pack.manifest.id, pack]]),
        meter: () => 'disabled',
        ashaHome: '/asha-home',
        home: '/home',
        imagePresent: () => Promise.reject(new Error('a host environment has no image')),
        vmResources: () => Promise.resolve({ memoryGiB: 8, cpus: 4 }),
        hostBundlePresent: () => Promise.resolve(true),
        installCommand: TREE_COMMAND,
        installFailure: () => undefined,
        loadRefusal: () => undefined,
        missingSecrets: () => Promise.resolve([]),
      },
      recipe,
      'recipes/csg.json',
      [],
      false,
      'hello-world',
    );
    const command = present((hostManifest as TeamPackManifest).commands[0], 'the command');
    // The outcome whole: the one grant, its tool in the host environment, nothing acquired, nothing cloud, no root.
    expect(passed).toEqual({
      grants: [{ module: 'pack_test', command: 'spec_write' }],
      tools: new Map([
        [
          'pack_test__spec_write',
          {
            wire: 'pack_test__spec_write',
            module: 'pack_test',
            tool: 'spec_write',
            installed: pack,
            classes: [],
            timeoutMs: 60_000,
            description: 'Validates and writes the build spec.',
            parameters: {
              type: 'object',
              properties: {
                build: { type: 'string', description: 'The build folder.' },
                spec: { type: 'string', description: 'The spec JSON.' },
              },
              required: ['build', 'spec'],
            },
            kind: 'command',
            declaration: command,
          },
        ],
      ]),
      acquire: [],
      cloudGranted: false,
      cloud: [],
      chat: undefined,
      embedding: undefined,
      roots: [],
      untrustedInput: false,
      off: [],
    });
    // The boot's latest install of the pack failed (host-pack-auto-install R5): its copy is not used, bundle or not,
    // and the refusal carries the failure; a pack not installed at all carries it too.
    const failure = new Error('model hidream-o1-image: the Hub did not answer');
    const failedProps = {
      meter: () => 'disabled' as const,
      ashaHome: '/asha-home',
      home: '/home',
      imagePresent: () => Promise.resolve(true),
      vmResources: () => Promise.resolve({ memoryGiB: 8, cpus: 4 }),
      hostBundlePresent: () => Promise.resolve(true),
      installCommand: TREE_COMMAND,
      installFailure: (id: string) => (id === 'pack_test' ? failure : undefined),
      loadRefusal: () => undefined,
      missingSecrets: () => Promise.resolve([]),
    };
    const refusal = (installed: Map<string, typeof pack>) =>
      checkLaunchModules({ ...failedProps, installed }, recipe, 'recipes/csg.json', [], false, 'hello-world');
    await expect(refusal(new Map([[pack.manifest.id, pack]]))).rejects.toStrictEqual(
      new ModuleRefused(
        "recipes/csg.json: it grants pack_test/spec_write, and module pack_test is not ready — its install at the daemon's start failed: model hidream-o1-image: the Hub did not answer: asha --install-module path=modules/pack_test --yes installs it again (docs/plans/archive/host-pack-auto-install.md R5)",
      ),
    );
    await expect(refusal(new Map())).rejects.toStrictEqual(
      new ModuleRefused(
        "recipes/csg.json: it grants pack_test/spec_write, and module pack_test is not installed — its install at the daemon's start failed: model hidream-o1-image: the Hub did not answer: asha --install-module path=modules/pack_test --yes installs it (docs/plans/archive/host-pack-auto-install.md R5)",
      ),
    );
  });

  /** The launch tests' pack directory's parent, a fresh temp folder (helper of the host-venv refusal). */
  const launchDirs: string[] = [];
  afterEach(async () => {
    for (const dir of launchDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  async function homeOfLaunch(): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), 'asha-pack-launch-'));
    launchDirs.push(home);
    return home;
  }
});
