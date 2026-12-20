// One host pack installed into two homes that share a model cache (docs/plans/archive/host-pack-auto-install.md R10; A11's
// unit half): the real install — installModule over packRuntime, only the command runner (python's venv, pip, codesign,
// plutil), the fetch and the interpreter check faked — run for the same pack into two scratch homes, then each home's
// real PythonServer (src/daemon/python/server.ts) verifying through the real verifyBundle and launching. Each home gets
// its own bundle `Python-<key>.app` in the one shared venv, its own identifier and its own entitlements file; the
// second install leaves the first's bundle and entitlements byte for byte, and neither runs codesign on the other's
// bundle; each home's server verifies and launches its own bundle, under its own identifier, and never the other's.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { installModule, readHandle } from '../../src/daemon/modules/install.js';
import { packRuntime } from '../../src/daemon/modules/pack-runtime.js';
import { treeDigest } from '../../src/daemon/model-store/index.js';
import type { LaunchedProcess, ProcessExit, ProcessLauncher, RunOptions } from '../../src/daemon/process/index.js';
import {
  bundleIdFor,
  bundleKeyFor,
  homebrewPrefixOf,
  hostBundleOf,
  kegOfVenv,
  realDir,
  renderEntitlements,
  renderInfoPlist,
  sandboxSocketPath,
  verifyBundle,
} from '../../src/daemon/python/bundle.js';
import { PythonServer, pythonWorkDir, type HostEnvironment } from '../../src/daemon/python/server.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { FakeRuntime, fixtureRoot } from '../helpers/daemon-fakes.js';
import { ADMIT_ALL, FakeFetch, FakeRunner, RecordingLogger, ok } from '../helpers/fakes.js';
import { writeModuleDir } from '../helpers/modules.js';

/** The folders the test made, each registered as it is made, removed after it; a removal that fails fails the test. */
const made: string[] = [];
/** The servers the test started, each registered as it is made, stopped after it. */
const servers: PythonServer[] = [];
afterEach(async () => {
  // Every server stopped and every folder removed, each attempted whatever the others do; any failure fails the test.
  const stopped = await Promise.allSettled(servers.splice(0).map(async (server) => server.stopAll()));
  const removed = await Promise.allSettled(
    made.splice(0).map(async (dir) => rm(dir, { recursive: true, force: true })),
  );
  const failures = [...stopped, ...removed].flatMap((r): unknown[] => (r.status === 'rejected' ? [r.reason] : []));
  if (failures.length > 0) throw new AggregateError(failures, 'the cleanup failed');
});

const sha256 = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex');

const LOCK = `numpy==2.4.4 \\\n  --hash=sha256:${'a'.repeat(64)}\n`;
const LICENCES = JSON.stringify([
  {
    distribution: 'numpy',
    version: '2.4.4',
    licence: 'BSD-3-Clause',
    url: 'https://example.com/n',
    read: '2026-10-25',
  },
]);
/** The one model file the environment's catalogue entry pins. */
const WEIGHTS = 'AAAA';
const MODEL = {
  kind: 'hosted',
  id: 'mesh-a',
  repo: 'fixture/mesh-a',
  revision: 'f'.repeat(40),
  weights: 'model.safetensors',
  files: [{ path: 'model.safetensors', size: WEIGHTS.length, sha256: sha256(WEIGHTS) }],
  license: {
    id: 'mit',
    source: `https://huggingface.co/fixture/mesh-a/blob/${'f'.repeat(40)}/README.md`,
    verified: '2026-10-26',
  },
  serve: { env: 'h' },
};
const MODEL_URL = `https://huggingface.co/fixture/mesh-a/resolve/${'f'.repeat(40)}/model.safetensors`;
/** The venv's folder in the shared cache: `python-<12 hex of the lock's sha256>`. */
const VENV = `python-${sha256(LOCK).slice(0, 12)}`;
/** The model's folder in the shared cache: its files' tree digest. */
const MODEL_DIR = `sha256-${treeDigest(MODEL.files)}`;

/** The host pack both homes install: one member, one host environment `h` on Python 3.14, one model. */
const MANIFEST = {
  id: 'pack_h',
  kind: 'TeamPack',
  version: '0.1.0',
  licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-25' },
  hosts: [],
  secrets: [],
  cost: { model: 'local' },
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
};
/** The pack's files beside its manifest, by path. */
const PACK_FILES: Record<string, string> = {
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
  'catalogue/mesh-a.json': JSON.stringify(MODEL),
};
/** The manifest an install of the pack reads: the source's, its files listed by their sha256. */
const INSTALLED_MANIFEST = {
  ...MANIFEST,
  files: Object.fromEntries(Object.entries(PACK_FILES).map(([path, content]) => [path, sha256(content)])),
};
/** The summary each home's install asks the user to confirm, the same for both. */
const SUMMARY = [
  'module pack_h 0.1.0 (TeamPack)',
  '  hosts:   none (it reaches no network)',
  '  secrets: none',
  '  cost:    local',
  '  team:    designer (qwen3-8b-q4_k_m)',
  '  python h: host, python 3.14, python/h/requirements.lock (catalogue: mesh-a [mit])',
  '',
].join('\n');

/**
 * The key's formula, written here apart from bundleKeyFor: 12 hex of the sha256 of the real home, the pack id and the
 * environment id, each NUL-terminated. Pinned below against keys `shasum -a 256` gave by hand.
 */
const keyOf = (realHome: string): string =>
  createHash('sha256').update(`${realHome}\0pack_h\0h\0`).digest('hex').slice(0, 12);

/**
 * A fake codesign and the commands an install runs beside it: `python3.14 -m venv <dir>` makes <dir> a venv whose
 * pyvenv.cfg names `keg`'s bin; pip's install succeeds; `codesign -s` succeeds; `codesign --verify` succeeds;
 * `codesign -d --entitlements :- <bundle>` prints the entitlements the bundle was signed with (its `.entitlements`
 * file, as the install wrote it); `plutil -convert json` prints its file as it is. Anything else is unscripted, and
 * fails. `scripted` names the commands this runner answers: an install's (`venv`, `pip`, `sign`) or a server's (`verify`).
 */
function fakeCommands(keg: string, scripted: readonly ('venv' | 'pip' | 'sign' | 'verify')[], cache: string) {
  const runner = new FakeRunner();
  if (scripted.includes('venv')) runner.on('/opt/homebrew/bin/python3.14 -m venv', ok(''));
  if (scripted.includes('pip')) runner.on(join(cache, '.staging-python-'), ok(''));
  if (scripted.includes('sign')) runner.on('/usr/bin/codesign -s', ok(''));
  if (scripted.includes('verify'))
    runner
      .on('/usr/bin/codesign --verify --strict', ok(''))
      .on('/usr/bin/codesign -d', ok(''))
      .on('/usr/bin/plutil', ok(''));
  const run = runner.run.bind(runner);
  runner.run = async (command, args, options: RunOptions) => {
    const result = await run(command, args, options);
    if (args[1] === 'venv') {
      const venv = present(args[2], 'the venv folder');
      await mkdir(venv, { recursive: true });
      await writeFile(join(venv, 'pyvenv.cfg'), `home = ${join(keg, 'bin')}\n`);
    }
    if (command === '/usr/bin/codesign' && args[0] === '-d')
      return ok(await readFile(`${present(args[3], 'the bundle')}.entitlements`, 'utf8'));
    if (command === '/usr/bin/plutil') return ok(await readFile(present(args[4], 'the plist'), 'utf8'));
    return result;
  };
  return runner;
}

/** Every file and folder under `dir`, relative to it, in code-unit order. */
async function entries(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const name of await readdir(at)) {
      const path = join(at, name);
      out.push(relative(dir, path));
      if ((await stat(path)).isDirectory()) await walk(path);
    }
  };
  await walk(dir);
  return out.sort(byCodeUnit);
}

/** A bundle's files and its entitlements file, each by its path: its sha256, inode and mtime — what a write changes. */
async function snapshot(bundle: string): Promise<Record<string, unknown>> {
  const files = [join(bundle, 'Python'), join(bundle, 'Info.plist'), `${bundle}.entitlements`];
  const out: Record<string, unknown> = {};
  for (const file of files) {
    const s = await stat(file);
    out[file] = { sha256: sha256(await readFile(file)), ino: s.ino, mtimeMs: s.mtimeMs };
  }
  return out;
}

/** A launched server that never exits by itself, only once it is killed: the test asks nothing of it after its start. */
class HeldProcess implements LaunchedProcess {
  readonly pid = 4321;
  readonly kills: NodeJS.Signals[] = [];
  private readonly exit = Promise.withResolvers<ProcessExit>();
  readonly exited = this.exit.promise;
  kill(signal: NodeJS.Signals): void {
    this.kills.push(signal);
    this.exit.resolve({ code: null, signal });
  }
}

describe('one host pack installed into two homes sharing a model cache (host-pack-auto-install R10; A11)', () => {
  it("the key's formula, pinned: 12 hex `shasum -a 256` gave for the real home, pack and environment, each NUL-terminated", () => {
    // printf '/homes/a\0pack_h\0h\0' | shasum -a 256 → c7785a94be7e…; '/homes/b…' → 4f6da71ac85e…
    expect([keyOf('/homes/a'), keyOf('/homes/b')]).toEqual(['c7785a94be7e', '4f6da71ac85e']);
    expect([bundleKeyFor('/homes/a', 'pack_h', 'h'), bundleKeyFor('/homes/b', 'pack_h', 'h')]).toEqual([
      'c7785a94be7e',
      '4f6da71ac85e',
    ]);
  });

  it("gives each home its own bundle, identifier and entitlements in the shared venv, the second install touching nothing of the first's; each home's server verifies and launches its own", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'asha-two-homes-')));
    made.push(base);
    const cache = join(base, 'models');
    const keg = join(base, 'Cellar', 'python@3.14', '3.14.0');
    const framework = join(keg, 'Frameworks', 'Python.framework', 'Versions', '3.14', 'bin');
    await mkdir(framework, { recursive: true });
    await writeFile(join(framework, 'python3.14'), 'the framework python');
    await mkdir(join(keg, 'bin'));
    const source = await writeModuleDir(MANIFEST, PACK_FILES, join(base, 'src'));
    const root = await fixtureRoot();
    made.push(root);
    const homes = { a: join(base, 'home-a'), b: join(base, 'home-b') };
    await mkdir(homes.a);
    await mkdir(homes.b);
    const venv = join(cache, VENV);
    const model = join(cache, MODEL_DIR);
    // Each home's key, by the formula above over its real path; the bundles and identifiers they name.
    const keys = { a: keyOf(await realpath(homes.a)), b: keyOf(await realpath(homes.b)) };
    const bundles = { a: join(venv, `Python-${keys.a}.app`), b: join(venv, `Python-${keys.b}.app`) };
    const ids = { a: `ai.simplyautonomous.asha.python.${keys.a}`, b: `ai.simplyautonomous.asha.python.${keys.b}` };
    expect([keys.a === keys.b, ids.a === ids.b, [ids.a, ids.b].map((id) => bundleIdFor(id.slice(-12)))]).toEqual([
      false,
      false,
      [ids.a, ids.b],
    ]);

    /**
     * One home's install of the pack, through the real installModule and packRuntime over the shared cache: every
     * double it is given records what it is asked — the VM, the container runtime, the confirmation, both progress
     * streams and the logger — for the test to assert whole.
     */
    const install = async (home: string, runner: FakeRunner, fetches: FakeFetch) => {
      const paths = harnessPaths({ ASHA_HOME: home, ASHA_MODELS_DIR: cache });
      const logger = new RecordingLogger();
      const warned: string[] = [];
      const progress: string[] = [];
      const runtimeProgress: string[] = [];
      const confirmed: string[] = [];
      const vmCalls: string[] = [];
      const runtime = new FakeRuntime();
      const installed = await installModule({
        source,
        archive: undefined,
        root,
        home: paths.home,
        modulesDir: paths.modulesDir,
        logger,
        vm: {
          ensureRunning: () => {
            vmCalls.push('ensureRunning');
            return Promise.resolve('ready');
          },
          vmArchitecture: () => {
            vmCalls.push('vmArchitecture');
            return Promise.resolve('aarch64');
          },
        },
        insideGitTree: () => Promise.resolve(false),
        beforeStaging: () => Promise.resolve(undefined),
        readArchive: readHandle,
        packRuntime: packRuntime(
          {
            root,
            pid: process.pid,
            isAlive: (pid) => pid === process.pid,
            progress: (line) => runtimeProgress.push(line),
          },
          {
            runtime,
            runner,
            fetch: fetches.fetch,
            interpreterPresent: (path) => Promise.resolve(path === '/opt/homebrew/bin/python3.14'),
            machine: () => Promise.reject(new Error('this pack declares no ladder')),
          },
          paths,
          logger,
        ),
        io: {
          progress: (line) => progress.push(line),
          warn: (line) => warned.push(line),
          confirm: (summary) => {
            confirmed.push(summary);
            return Promise.resolve(true);
          },
        },
      });
      return {
        installed,
        warned,
        progress,
        runtimeProgress,
        confirmed,
        vmCalls,
        runtime: { calls: runtime.calls, images: runtime.images },
        logged: logger.entries,
      };
    };
    const fetchWeights = () =>
      new FakeFetch((url) =>
        url === MODEL_URL ? new Response(WEIGHTS) : Promise.reject(new TypeError(`unexpected ${url}`)),
      );
    /** What home `h`'s entitlements admit: the venv, the keg's prefix, its installed pack's folder, the model, its work folder. */
    const entitlementsOf = async (home: string) =>
      renderEntitlements({
        readOnly: [`${venv}/`, `${base}/`, `${await realpath(home)}/modules/pack_h/python/h/`, `${model}/`],
        readWrite: [`${await realpath(home)}/python-work/pack_h/h/`],
      });
    const codesignOf = (bundle: string) => ({
      command: '/usr/bin/codesign',
      args: ['-s', '-', '-f', '--entitlements', `${bundle}.entitlements`, bundle],
      options: { timeoutMs: 30_000 },
    });

    // Home a: the venv built in the shared cache, the model downloaded into it, the pack installed, a's bundle signed.
    const runnerA = fakeCommands(keg, ['venv', 'pip', 'sign'], cache);
    const fetchesA = fetchWeights();
    const a = await install(homes.a, runnerA, fetchesA);
    const staging = dirname(present(runnerA.calls[0]?.args[2], "the venv's staging folder"));
    // This install's own staging folder, `.staging-python-<this pid>-<12 hex>`: with pid 7, `.staging-python-7-0123456789ab`
    // matches, `.staging-python-0123456789ab` (no pid) and `.staging-python-8-0123456789ab` (another's) do not.
    expect(relative(cache, staging)).toMatch(new RegExp(`^\\.staging-python-${String(process.pid)}-[0-9a-f]{12}$`));
    expect({
      runs: runnerA.calls,
      fetched: fetchesA.requests.map((r) => r.url),
      ...a,
      venv: await entries(venv),
    }).toEqual({
      runs: [
        {
          command: '/opt/homebrew/bin/python3.14',
          args: ['-m', 'venv', join(staging, 'venv')],
          options: { timeoutMs: 60_000 },
        },
        {
          command: join(staging, 'venv', 'bin', 'pip'),
          args: [
            ...['install', '--isolated', '--disable-pip-version-check', '--require-hashes', '--no-deps'],
            ...['-r', join(staging, 'requirements.lock')],
          ],
          options: { timeoutMs: 1_800_000 },
        },
        codesignOf(bundles.a),
      ],
      fetched: [MODEL_URL],
      installed: { manifest: INSTALLED_MANIFEST, dir: join(homes.a, 'modules', 'pack_h'), upgraded: false },
      warned: [],
      // Asked once, with the pack's summary; the venv built and the model downloaded, then a's bundle signed.
      confirmed: [SUMMARY],
      progress: [`› python h: venv built at ${venv}\n`, '› python h: bundle signed\n'],
      runtimeProgress: ['› python h: building its venv\n', '› model mesh-a: model.safetensors 0 GiB of 0 GiB\n'],
      // A host-only pack: the VM never started or asked, no container runtime call, no image built.
      vmCalls: [],
      runtime: { calls: [], images: [] },
      logged: [
        { level: 'info', event: 'module.venv_built', fields: { module: 'pack_h', env: 'h', venv } },
        {
          level: 'info',
          event: 'model.file_downloading',
          fields: { model: 'mesh-a', path: 'model.safetensors', size: 4 },
        },
        { level: 'info', event: 'model.downloaded', fields: { model: 'mesh-a', dir: model } },
        {
          level: 'info',
          event: 'module.model_verified',
          fields: { module: 'pack_h', env: 'h', model: 'mesh-a', dir: model, status: 'downloaded' },
        },
        { level: 'info', event: 'module.installed', fields: { module: 'pack_h', version: '0.1.0', kind: 'TeamPack' } },
        {
          level: 'info',
          event: 'module.bundle_signed',
          fields: { module: 'pack_h', env: 'h', venv, bundle: bundles.a },
        },
      ],
      venv: [
        `Python-${keys.a}.app`,
        `Python-${keys.a}.app.entitlements`,
        `Python-${keys.a}.app/Info.plist`,
        `Python-${keys.a}.app/Python`,
        'pyvenv.cfg',
      ],
    });
    const firstBefore = await snapshot(bundles.a);

    // Home b: the venv and the model found in the shared cache, nothing built or fetched, b's own bundle signed.
    const runnerB = fakeCommands(keg, ['sign'], cache);
    const fetchesB = fetchWeights();
    const b = await install(homes.b, runnerB, fetchesB);
    expect({ runs: runnerB.calls, fetched: fetchesB.requests.map((r) => r.url), ...b }).toEqual({
      runs: [codesignOf(bundles.b)],
      fetched: [],
      installed: { manifest: INSTALLED_MANIFEST, dir: join(homes.b, 'modules', 'pack_h'), upgraded: false },
      warned: [],
      // Asked once, with the same summary; the venv found, nothing built or downloaded, then b's own bundle signed.
      confirmed: [SUMMARY],
      progress: [`› python h: venv found at ${venv}\n`, '› python h: bundle signed\n'],
      runtimeProgress: [],
      vmCalls: [],
      runtime: { calls: [], images: [] },
      logged: [
        { level: 'info', event: 'module.venv_found', fields: { module: 'pack_h', env: 'h', venv } },
        { level: 'info', event: 'model.cache_hit', fields: { model: 'mesh-a', dir: model } },
        {
          level: 'info',
          event: 'module.model_verified',
          fields: { module: 'pack_h', env: 'h', model: 'mesh-a', dir: model, status: 'cached' },
        },
        { level: 'info', event: 'module.installed', fields: { module: 'pack_h', version: '0.1.0', kind: 'TeamPack' } },
        {
          level: 'info',
          event: 'module.bundle_signed',
          fields: { module: 'pack_h', env: 'h', venv, bundle: bundles.b },
        },
      ],
    });

    // The shared venv holds two bundles and two entitlements files, no shared Python.app; a's untouched by b's install.
    // In code-unit order, as entries() lists: the two keys' order is the scratch homes' paths' doing.
    expect(await entries(venv)).toEqual(
      [
        `Python-${keys.a}.app`,
        `Python-${keys.a}.app.entitlements`,
        `Python-${keys.a}.app/Info.plist`,
        `Python-${keys.a}.app/Python`,
        `Python-${keys.b}.app`,
        `Python-${keys.b}.app.entitlements`,
        `Python-${keys.b}.app/Info.plist`,
        `Python-${keys.b}.app/Python`,
        'pyvenv.cfg',
      ].sort(byCodeUnit),
    );
    expect(await snapshot(bundles.a)).toEqual(firstBefore);
    // Each bundle carries its own identifier, each entitlements file its own home's paths.
    const version = sha256(LOCK).slice(0, 12);
    expect(
      await Promise.all([
        readFile(join(bundles.a, 'Info.plist'), 'utf8'),
        readFile(join(bundles.b, 'Info.plist'), 'utf8'),
        readFile(`${bundles.a}.entitlements`, 'utf8'),
        readFile(`${bundles.b}.entitlements`, 'utf8'),
      ]),
    ).toEqual([
      renderInfoPlist(ids.a, version),
      renderInfoPlist(ids.b, version),
      await entitlementsOf(homes.a),
      await entitlementsOf(homes.b),
    ]);
    expect(await entitlementsOf(homes.a)).not.toBe(await entitlementsOf(homes.b));

    /**
     * Home `home`'s server: the real PythonServer over a fake launcher and socket, verifying through the real
     * verifyBundle on the fake codesign. Its entitlements renderer is a copy of the closure src/daemon/compose.ts gives
     * the daemon's PythonServer (with `home` for its ashaHome), and its environment is built as compose's pythonHostEnv
     * builds one, its bundle and identifier hostBundleOf's: both are closures inside startDaemon, out of a test's reach,
     * and tests/unit/daemon-start.test.ts pins compose's own. Every double records what it is asked, for the test to
     * assert whole; the server is registered for afterEach to stop.
     */
    const serve = async (home: string) => {
      const runner = fakeCommands(keg, ['verify'], cache);
      const launches: {
        command: string;
        args: readonly string[];
        options: Omit<Parameters<ProcessLauncher['launch']>[2], 'onLine'>;
      }[] = [];
      const processes: HeldProcess[] = [];
      const requests: unknown[][] = [];
      const userHome = join(home, 'user');
      const logger = new RecordingLogger();
      const server = new PythonServer({
        launcher: {
          launch: (command, args, { onLine, ...options }) => {
            expect(typeof onLine).toBe('function');
            launches.push({ command, args, options });
            const launched = new HeldProcess();
            processes.push(launched);
            return launched;
          },
        },
        logger,
        ashaHome: home,
        userHome,
        now: () => 0,
        setTimer: () => () => undefined,
        request: (...args) => {
          requests.push(args);
          return Promise.resolve({ status: 200, body: { ok: true, sandboxed: true } });
        },
        renderEntitlements: async (env) =>
          renderEntitlements({
            readOnly: [
              await realDir(env.venv),
              homebrewPrefixOf(await kegOfVenv(env.venv)) + '/',
              await realDir(join(home, 'modules', env.pack, 'python', env.env)),
              ...(await Promise.all(env.models.map((m) => realDir(m.folder)))),
            ],
            readWrite: [await realDir(pythonWorkDir(home, env.pack, env.env))],
          }),
        verify: (bundle, entitlements) => verifyBundle(runner, bundle, entitlements),
        scheduler: ADMIT_ALL,
        startedAtOf: ADMIT_ALL.startedAtOf,
      });
      servers.push(server);
      const { bundle, bundleId } = await hostBundleOf(venv, home, 'pack_h', 'h');
      const env: HostEnvironment = {
        pack: 'pack_h',
        env: 'h',
        venv,
        bundle,
        entry: join(home, 'modules', 'pack_h', 'python', 'h', 'serve.py'),
        bundleId,
        memoryGiB: 4,
        models: [{ id: 'mesh-a', folder: model }],
      };
      const running = await server.ensureStarted(env);
      const keyFile = await readFile(join(home, 'python-work', 'pack_h', 'h', 'server.key'), 'utf8');
      return {
        running: { pid: running.pid, socketPath: running.socketPath, key: running.key },
        keyFile,
        runs: runner.calls.map((call) => ({ command: call.command, args: call.args, options: call.options })),
        launched: launches,
        kills: processes.map((p) => p.kills),
        requests,
        logged: logger.entries,
      };
    };
    /**
     * What home `home`'s server is asked and does: its own bundle verified — codesign's two calls, then plutil over the
     * printed and the re-rendered entitlements, both in the one temporary folder of `plists` — its own bundle's Python
     * launched with its own key file, work folder and venv, and one /health polled on its own identifier's socket with
     * `key`, the key file's content. Nothing logged, nothing killed.
     */
    const servedOf = (home: string, bundle: string, id: string, key: string, plists: string) => {
      const work = join(home, 'python-work', 'pack_h', 'h');
      const socketPath = sandboxSocketPath(id, join(home, 'user'));
      return {
        running: { pid: 4321, socketPath, key },
        keyFile: key,
        runs: [
          { command: '/usr/bin/codesign', args: ['--verify', '--strict', bundle], options: { timeoutMs: 10_000 } },
          {
            command: '/usr/bin/codesign',
            args: ['-d', '--entitlements', ':-', bundle],
            options: { timeoutMs: 10_000 },
          },
          {
            command: '/usr/bin/plutil',
            args: ['-convert', 'json', '-o', '-', join(plists, 'printed.plist')],
            options: { timeoutMs: 10_000 },
          },
          {
            command: '/usr/bin/plutil',
            args: ['-convert', 'json', '-o', '-', join(plists, 'rendered.plist')],
            options: { timeoutMs: 10_000 },
          },
        ],
        launched: [
          {
            command: join(bundle, 'Python'),
            args: [
              ...['-I', '-B', join(home, 'modules', 'pack_h', 'python', 'h', 'serve.py')],
              ...['--key-file', join(work, 'server.key'), `--model mesh-a=${model}`],
            ],
            options: {
              cwd: work,
              env: { PATH: `${join(venv, 'bin')}:/usr/bin:/bin`, TMPDIR: work, PYTHONNOUSERSITE: '1' },
              logFile: null,
              dieWithParent: true,
            },
          },
        ],
        kills: [[]],
        requests: [[socketPath, 'GET', '/health', key, undefined, 500]],
        logged: [],
      };
    };
    /** The temporary folder a server's verify gave plutil its two plists in: one `asha-entitlements-` folder of tmpdir(). */
    const plistsOf = (served: { runs: readonly { args: readonly string[] }[] }) => {
      const plists = dirname(present(served.runs[2]?.args[4], "the verify's printed plist"));
      expect(relative(tmpdir(), plists)).toMatch(/^asha-entitlements-[0-9A-Za-z]{6}$/);
      return plists;
    };

    // Two servers, one per home: each verifies its own bundle against its own entitlements, launches its own bundle's
    // Python with its own key file and work folder, and polls the socket of its own identifier's container with its
    // own key — the exact lists, so never the other's.
    const [servedA, servedB] = [await serve(homes.a), await serve(homes.b)];
    expect(servedA.keyFile).toMatch(/^[0-9a-f]{64}$/);
    expect(servedB.keyFile).toMatch(/^[0-9a-f]{64}$/);
    expect(servedA.keyFile).not.toBe(servedB.keyFile);
    expect([servedA, servedB]).toEqual([
      servedOf(homes.a, bundles.a, ids.a, servedA.keyFile, plistsOf(servedA)),
      servedOf(homes.b, bundles.b, ids.b, servedB.keyFile, plistsOf(servedB)),
    ]);
    expect(servedA.running.socketPath).toBe(
      join(
        homes.a,
        'user',
        'Library',
        'Containers',
        `ai.simplyautonomous.asha.python.${keys.a}`,
        'Data',
        'python.sock',
      ),
    );
  });
});
