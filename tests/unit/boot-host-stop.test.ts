// A daemon's stop during the boot ensure's host stage (docs/plans/archive/host-pack-auto-install.md R8, R1; A9): the real
// ensure and the real install of a host pack — its venv built through pip, its model downloaded through the store, its
// bundle signed through codesign — run under the composed daemon (src/daemon/compose.ts), only the command runner, the
// fetch and the interpreter check faked. With pip, the download or codesign held until its signal aborts, the
// daemon's stop completes; the held step's signal is aborted with the stop's reason; nothing is promoted that was not
// promoted before the stop came; no staging folder is left; nothing runs or is fetched after the abort; and the log
// holds no error-level line.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startDaemon } from '../../src/daemon/compose.js';
import { treeDigest } from '../../src/daemon/model-store/index.js';
import type { RunOptions } from '../../src/daemon/process/index.js';
import { hostBundleOf } from '../../src/daemon/python/bundle.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import {
  FAKE_PROCESSES,
  FAKE_VM,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  TEST_LIFETIME,
  fixtureRoot,
  NO_DATASET_HOST,
} from '../helpers/daemon-fakes.js';
import { FakeFetch, FakeRunner, ManualSchedule, RecordingLogger, ok } from '../helpers/fakes.js';
import { writeModuleDir } from '../helpers/modules.js';
import { portalStub } from '../helpers/portal-folders.js';

/** The folders each test made, each registered as it is made, removed after it; a removal that fails fails the test. */
const made: string[] = [];
/** The daemons each test started, stopped after it however it ended (a stop is idempotent): before their folders go. */
const daemons: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

const sha256 = (content: string): string => createHash('sha256').update(content).digest('hex');

const HASH = 'a'.repeat(64);
const LOCK = `numpy==2.4.4 \\\n  --hash=sha256:${HASH}\n`;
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

/** A host pack the installer accepts: one member, one host environment `h` on Python 3.14, one model it serves. */
async function writeHostPack(root: string): Promise<void> {
  const manifest = {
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
  const team = {
    id: 'pack_h',
    description: 'A test pack.',
    entry: 'designer',
    members: [{ name: 'designer', recipe: 'designer.json' }],
  };
  const recipe = {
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
  };
  await writeModuleDir(
    manifest,
    {
      'team.json': JSON.stringify(team),
      'designer.json': JSON.stringify(recipe),
      'python/h/requirements.lock': LOCK,
      'python/h/licences.json': LICENCES,
      'python/h/serve.py': 'serve',
      'catalogue/mesh-a.json': JSON.stringify(MODEL),
    },
    join(root, 'modules'),
  );
}

/** Which step of the host install is held until the stop's signal aborts it. */
type Held = 'pip' | 'download' | 'sign';

/** Settles only through `signal`: rejected with its reason when it aborts, as the real runner and fetch are. */
function untilAborted(signal: AbortSignal | null | undefined, what: string): Promise<never> {
  const given = present(signal ?? undefined, `${what}'s signal`);
  return new Promise<never>((_resolve, reject) => {
    if (given.aborted) reject(given.reason as Error);
    given.addEventListener(
      'abort',
      () => {
        reject(given.reason as Error);
      },
      { once: true },
    );
  });
}

/** Every entry under `dir`, relative to it, in code-unit order: what is there, never what it holds. */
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

/**
 * A daemon over the fakes on a root shipping the host pack alone, its runner and fetch answering the host install
 * as the machine would — `python3.14 -m venv` making a venv whose pyvenv.cfg names a Homebrew keg in a scratch
 * folder, pip, the download and codesign succeeding — except `held`, which hangs until its signal aborts.
 */
async function started(held: Held) {
  const home = await mkdtemp(join(tmpdir(), 'asha-host-stop-'));
  made.push(home);
  const paths = harnessPaths({ ASHA_HOME: home });
  const root = await fixtureRoot();
  made.push(root);
  await writeHostPack(root);
  const base = await realpath(await mkdtemp(join(tmpdir(), 'asha-keg-')));
  made.push(base);
  const keg = join(base, 'Cellar', 'python@3.14', '3.14.0');
  const framework = join(keg, 'Frameworks', 'Python.framework', 'Versions', '3.14', 'bin');
  await mkdir(framework, { recursive: true });
  await writeFile(join(framework, 'python3.14'), 'the framework python');
  await mkdir(join(keg, 'bin'));

  let reached!: () => void;
  const holding = new Promise<void>((resolve) => (reached = resolve));
  /** The signal each held step was given, undefined when it was given none. */
  const heldSignals: (AbortSignal | undefined)[] = [];
  // Exactly the three commands the host install runs — venv, the staged venv's pip, codesign; any other is
  // unscripted, and fails.
  const runner = new FakeRunner()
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
    const step = { pip: args[0] === 'install', sign: command === '/usr/bin/codesign', download: false }[held]
      ? held
      : undefined;
    if (step === undefined) return result;
    heldSignals.push(options.signal);
    reached();
    return untilAborted(options.signal, step);
  };
  const fetches = new FakeFetch((url, init) => {
    if (url !== MODEL_URL) return Promise.reject(new TypeError(`unexpected ${url}`));
    if (held !== 'download') return new Response(WEIGHTS);
    heldSignals.push(init?.signal ?? undefined);
    reached();
    return untilAborted(init?.signal, 'the download');
  });
  const interpretersAsked: string[] = [];
  const logger = new RecordingLogger();
  const runtime = new FakeRuntime('127.0.0.1');
  const modelServer = new FakeModelServer('http://127.0.0.1:1');
  const store = new FakeStore();
  const portal = await portalStub();
  made.push(dirname(portal.staticDir));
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
      modelServer,
      store,
      ...FAKE_VM,
      stateFs: (await import('../../src/daemon/state/index.js')).nodeStateFs,
      insideGitTree: () => Promise.resolve(false),
      fetch: fetches.fetch,
      interpreterPresent: (path) => {
        interpretersAsked.push(path);
        return Promise.resolve(path === '/opt/homebrew/bin/python3.14');
      },
    },
    heartbeatMs: 1_000,
    chatTimeoutMs: 1_000,
    schedule: new ManualSchedule().schedule,
    lifetime: TEST_LIFETIME,
    portal,
  });
  daemons.push(daemon);
  return {
    home,
    paths,
    logger,
    daemon,
    holding,
    heldSignals,
    interpretersAsked,
    runner,
    fetches,
    runtime,
    modelServer,
    store,
  };
}

/** entries(dir), or the one error code its read failed with (`ENOENT` before an install has made the folder). */
const listing = (dir: string): Promise<string[]> =>
  entries(dir).catch((e: unknown) => [String((e as NodeJS.ErrnoException).code)]);

const VENV = `python-${sha256(LOCK).slice(0, 12)}`;
/** The model's cache folder, as the store names it: its files' tree digest. */
const MODEL_DIR = `sha256-${treeDigest(MODEL.files)}`;
/**
 * A staging folder's name with its random 12 hex shown as `<hex>`: the one part of a listing the fixture cannot know.
 * `.staging-python-7-0123456789ab/venv` becomes `.staging-python-7-<hex>/venv`; `python-0123456789ab` is kept.
 */
const masked = (path: string): string => path.replace(/^(\.staging-[^/]*-)[0-9a-f]{12}(?=$|\/)/, '$1<hex>');
/** pack_h's promoted folder, whole: the pack's files as the tree ships them. */
const PACK_H = [
  'pack_h',
  'pack_h/catalogue',
  'pack_h/catalogue/mesh-a.json',
  'pack_h/designer.json',
  'pack_h/module.json',
  'pack_h/python',
  'pack_h/python/h',
  'pack_h/python/h/licences.json',
  'pack_h/python/h/requirements.lock',
  'pack_h/python/h/serve.py',
  'pack_h/team.json',
];

/**
 * The model cache and modules folder, whole, when the stop comes and once it is done, by the step held; `bundle` is
 * this home's bundle's folder name in the venv. pip's: the venv's staging, its lock and venv — then nothing. The
 * download's: the venv promoted, the store's resume folder and its per-folder lock — then the venv and the resume
 * folder, kept for the next start (model-builds R17). The sign's: the
 * pack, the venv and the model promoted, the bundle written and not yet signed — all of it left as it was, the
 * unsigned bundle included: the stop promotes and removes nothing there, and the next start's ensure finds the bundle
 * does not verify and installs the pack again (R7).
 */
function trees(held: Held, bundle: string): { atStop: [string[], string[]]; after: [string[], string[]] } {
  const pid = String(process.pid);
  const venv = [VENV, `${VENV}/pyvenv.cfg`];
  if (held === 'pip') {
    const staging = `.staging-python-${pid}-<hex>`;
    const staged = [staging, `${staging}/requirements.lock`, `${staging}/venv`, `${staging}/venv/pyvenv.cfg`];
    return { atStop: [staged, ['ENOENT']], after: [[], ['ENOENT']] };
  }
  if (held === 'download') {
    // The store's resume folder is the entry's, and outlives the stop, so that the next start fetches only what is
    // missing (model-builds R17): nothing of it was verified yet, so it holds no file.
    const downloading = [`.lock-${MODEL_DIR}`, `.resume-${MODEL_DIR}`];
    return { atStop: [[...downloading, ...venv], ['ENOENT']], after: [[`.resume-${MODEL_DIR}`, ...venv], ['ENOENT']] };
  }
  const signed = [
    VENV,
    `${VENV}/${bundle}`,
    `${VENV}/${bundle}.entitlements`,
    `${VENV}/${bundle}/Info.plist`,
    `${VENV}/${bundle}/Python`,
    `${VENV}/pyvenv.cfg`,
    MODEL_DIR,
    `${MODEL_DIR}/model.safetensors`,
  ];
  return { atStop: [signed, PACK_H], after: [signed, PACK_H] };
}

/** Each run as these tests compare it: the command line, its bound, and whether it was given the daemon's stop `signal`. */
const runs = (u: Awaited<ReturnType<typeof started>>, signal: AbortSignal) =>
  u.runner.calls.map((call) => ({
    line: [call.command, ...call.args],
    timeoutMs: call.options.timeoutMs,
    stop: call.options.signal === signal,
  }));

/** The runs the host install makes up to the step held, in order, each given the stop's signal. */
function runsUpTo(held: Held, staging: string, bundle: string): unknown[] {
  const venv = {
    line: ['/opt/homebrew/bin/python3.14', '-m', 'venv', join(staging, 'venv')],
    timeoutMs: 60_000,
    stop: true,
  };
  const pip = {
    line: [
      join(staging, 'venv', 'bin', 'pip'),
      ...['install', '--isolated', '--disable-pip-version-check', '--require-hashes', '--no-deps'],
      ...['-r', join(staging, 'requirements.lock')],
    ],
    timeoutMs: 1_800_000,
    stop: true,
  };
  const codesign = {
    line: ['/usr/bin/codesign', '-s', '-', '-f', '--entitlements', `${bundle}.entitlements`, bundle],
    timeoutMs: 30_000,
    stop: true,
  };
  return held === 'sign' ? [venv, pip, codesign] : [venv, pip];
}

/** The whole log, from the start to the end of the stop, by the step held: `error` is the stop's reason. */
function logged(held: Held, u: Awaited<ReturnType<typeof started>>, error: unknown): unknown[] {
  const progress = (line: string) => ({ level: 'info', event: 'module.install_progress', fields: { line } });
  const venv = join(u.paths.modelsDir, VENV);
  const model = join(u.paths.modelsDir, MODEL_DIR);
  // The tree's progress line, the venv's "building".
  const building = [
    progress("module pack_h: not installed; installing the repository's copy"),
    progress('› python h: building its venv'),
  ];
  // The venv built and told; the model's download begun and told.
  const downloading = [
    { level: 'info', event: 'module.venv_built', fields: { module: 'pack_h', env: 'h', venv } },
    progress(`› python h: venv built at ${venv}`),
    { level: 'info', event: 'model.file_downloading', fields: { model: 'mesh-a', path: 'model.safetensors', size: 4 } },
    progress('› model mesh-a: model.safetensors 0 GiB of 0 GiB'),
  ];
  // The model downloaded and verified, the pack promoted.
  const promoted = [
    { level: 'info', event: 'model.downloaded', fields: { model: 'mesh-a', dir: model } },
    {
      level: 'info',
      event: 'module.model_verified',
      fields: { module: 'pack_h', env: 'h', model: 'mesh-a', dir: model, status: 'downloaded' },
    },
    { level: 'info', event: 'module.installed', fields: { module: 'pack_h', version: '0.1.0', kind: 'TeamPack' } },
  ];
  const install = {
    pip: building,
    download: [...building, ...downloading],
    sign: [...building, ...downloading, ...promoted],
  }[held];
  return [
    {
      level: 'info',
      event: 'daemon.started',
      fields: {
        pid: process.pid,
        port: u.daemon.port,
        version: 't',
        build: 't',
        home: u.home,
        // 8 random hex, as `5c5c6aeb`: only its form is knowable.
        runId: expect.stringMatching(/^[0-9a-f]{8}$/) as unknown,
      },
    },
    ...install,
    { level: 'info', event: 'daemon.stop_requested', fields: { source: 'call' } },
    { level: 'info', event: 'daemon.stopping', fields: {} },
    // The ensure's end at info, the stop's doing, its error the stop's reason; then the adoption of a promoted pack.
    { level: 'info', event: 'daemon.module_ensure_stopped', fields: { error } },
    ...(held === 'sign' ? [{ level: 'info', event: 'modules.loaded', fields: { modules: ['pack_h'] } }] : []),
    { level: 'info', event: 'daemon.stopped', fields: {} },
  ];
}

/** Each double the host install has no use for, as a daemon that started and stopped and was asked nothing else leaves it. */
const doubles = (u: Awaited<ReturnType<typeof started>>) => ({
  calls: u.runtime.calls,
  reclaimed: u.modelServer.reclaimed,
  served: u.modelServer.served,
  unloadCalls: u.modelServer.unloadCalls,
  stoppedIdle: u.modelServer.stoppedIdle,
  stopped: u.modelServer.stopped,
  ensured: u.store.ensured,
});
const STOPPED = {
  calls: ['reclaim', 'pruneImages', 'reclaim'],
  reclaimed: 1,
  served: [],
  unloadCalls: [],
  stoppedIdle: [],
  stopped: 1,
  ensured: [],
};

describe("a daemon's stop during the boot's host-pack install (host-pack-auto-install R8, R1; A9)", () => {
  it.each<[Held, string]>([
    ['pip', 'its venv staged, pip running'],
    ['download', 'its venv promoted, the model downloading'],
    ['sign', 'the pack promoted, codesign running'],
  ])(
    'a stop with %s held (%s) completes, the held signal aborted, nothing newly promoted, no staging left, nothing run or fetched after, no error logged',
    async (held) => {
      const u = await started(held);
      await u.holding;
      // The held step's own end never comes: only the stop's abort can settle it, so the stop's completing is its doing.
      expect(u.heldSignals.map((given) => given?.aborted)).toEqual([false]);
      const signal = present(u.heldSignals[0], 'the held step was given a signal');
      const staging = dirname(present(u.runner.calls[0]?.args[2], "the venv's folder"));
      // The daemon's stop signal, as the install's first run was given it: pip and codesign are held on it itself; the
      // download on the store's own, which joins it with its stall bound.
      const stop = present(u.runner.calls[0]?.options.signal, "the venv's run was given the stop's signal");
      expect(signal === stop).toBe(held !== 'download');
      const { bundle } = await hostBundleOf(join(u.paths.modelsDir, VENV), u.home, 'pack_h', 'h');
      const expected = trees(held, basename(bundle));
      // The step held is the one named, the trees whole: what each step before it made, and what it has begun.
      expect([(await entries(u.paths.modelsDir)).map(masked), await listing(u.paths.modulesDir)]).toEqual(
        expected.atStop,
      );
      // The venv's staging is this install's own (`.staging-python-<pid>-<12 hex>`); every run so far given the stop's
      // signal; the model fetched once, unless pip is held.
      expect([
        new RegExp(`^\\.staging-python-${String(process.pid)}-[0-9a-f]{12}$`).test(
          relative(u.paths.modelsDir, staging),
        ),
        runs(u, stop),
        u.fetches.requests.map((r) => r.url),
      ]).toEqual([true, runsUpTo(held, staging, bundle), held === 'pip' ? [] : [MODEL_URL]]);

      await u.daemon.stop();

      // The stop's signal aborted, and the held step's with the stop's own reason.
      expect([stop.aborted, signal.aborted, (stop.reason as Error).message]).toEqual([
        true,
        true,
        'the daemon is stopping',
      ]);
      expect(signal.reason).toBe(stop.reason);
      // Nothing promoted that was not before the stop, every staging folder and lock gone; nothing run or fetched after.
      expect([await entries(u.paths.modelsDir), await listing(u.paths.modulesDir)]).toEqual(expected.after);
      expect([runs(u, stop), u.fetches.requests.map((r) => r.url)]).toEqual([
        runsUpTo(held, staging, bundle),
        held === 'pip' ? [] : [MODEL_URL],
      ]);
      // The whole log, no error-level line; the ensure's end logged with the stop's own reason, that very object.
      expect(u.logger.entries).toEqual(logged(held, u, signal.reason));
      const ended = u.logger.entries.find((entry) => entry.event === 'daemon.module_ensure_stopped');
      expect(ended?.fields['error']).toBe(signal.reason);
      expect(u.interpretersAsked).toEqual(['/opt/homebrew/bin/python3.14']);
      // The runtime, the model servers and the store: the start's and the stop's, the host install asking nothing.
      expect(doubles(u)).toEqual(STOPPED);
    },
  );
});
