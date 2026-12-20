// A pack `host` command's call through PluginRunner (docs/plans/archive/nonneural-3d-modeler.md R7, B6; extension-modules R30,
// R32, R33): the read set unpacked into the call folder's in/ — its folders made and its files written whole — the
// server's text cut at the capture bound on a whole character, and out/ read back through the write-back rules: a
// nested folder written into the root, a link or a hard link refused by name, a folder the host cannot list failing
// the call — its detail naming the folder as the agent sees it, never a host path (docs/architecture/modules.md, the
// unit-test review's R2-SEM-002). The host server is a fake that acts on the call folder as serve.py would; the files
// are real.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import {
  appendFile,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

// A test's hooks on the daemon's file calls, each run once on a path ending in its `suffix`: `lstat` and `open` before
// the real call, `lstatAfter` and `readdir` after it returns, `opened` on the handle an open returned — what a server
// still running can do while the daemon fills in/ and reads out/ back (the code review's R2-SECURITY-003,
// R1-SECURITY-001/002).
const hook = vi.hoisted(() => ({
  lstat: undefined as { suffix: string; act: () => Promise<void> } | undefined,
  lstatAfter: undefined as { suffix: string; act: () => Promise<void> } | undefined,
  open: undefined as { suffix: string; act: () => Promise<void> } | undefined,
  opened: undefined as { suffix: string; act: (handle: FileHandle) => void } | undefined,
  readdir: undefined as { suffix: string; act: () => Promise<void> } | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  /** The armed hook `which` when `path` ends in its suffix, disarmed as it is taken. */
  const take = <K extends keyof typeof hook>(which: K, path: unknown): (typeof hook)[K] => {
    const armed = hook[which];
    if (armed === undefined || typeof path !== 'string' || !path.endsWith(armed.suffix)) return undefined;
    hook[which] = undefined;
    return armed;
  };
  return {
    ...real,
    lstat: async (...args: Parameters<typeof real.lstat>) => {
      await take('lstat', args[0])?.act();
      const info = await real.lstat(...args);
      await take('lstatAfter', args[0])?.act();
      return info;
    },
    open: async (...args: Parameters<typeof real.open>) => {
      await take('open', args[0])?.act();
      const handle = await real.open(...args);
      take('opened', args[0])?.act(handle);
      return handle;
    },
    readdir: async (...args: Parameters<typeof real.readdir>) => {
      const entries = await real.readdir(...args);
      await take('readdir', args[0])?.act();
      return entries;
    },
  };
});

import type { PluginContainer } from '../../src/daemon/container-runtime/index.js';
import { asAgentSees, captureHostText, MAX_CAPTURE_BYTES, PluginRunner } from '../../src/daemon/modules/plugins.js';
import type { StepProgress } from '../../src/daemon/modules/tool-progress.js';
import { sandboxSocketPath, verifyBundle } from '../../src/daemon/python/bundle.js';
import { PythonServerFailed, PythonServerRefused, type HostEnvironment } from '../../src/daemon/python/server.js';
import { EngineFailed } from '../../src/daemon/engine-store/index.js';
import { tarDirectory, tarFile } from '../../src/daemon/state/tar.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest, type ModuleManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { oneArgument, TestTimers } from '../helpers/modules.js';
import { skipOffMacOS } from '../helpers/host-platform.js';
import { DEFAULT_CHANNEL_BOUNDS } from '../../src/shared/allowance.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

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

/**
 * A TeamPack with one host environment and one command: a recursive read path `src`, a write path `out` and a
 * free-text `note`, a string argument (as image_generation's prompt is) given to the server as it is.
 */
const MANIFEST: ModuleManifest = parseModuleManifest(
  {
    id: 'pack_host',
    kind: 'TeamPack',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-25' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [
      {
        id: 'mesh',
        mode: 'host',
        python: '3.13',
        lock: 'python/mesh/requirements.lock',
        licences: 'python/mesh/licences.json',
        memoryGiB: 12,
        serve: { entry: 'python/mesh/serve.py' },
        job: { entry: 'python/mesh/job.py' },
      },
    ],
    commands: [
      {
        name: 'render',
        description: 'Renders the source into the output folder.',
        classes: [],
        timeoutMs: 60_000,
        env: 'mesh',
        prefix: [],
        arguments: {
          src: { type: 'path', mode: 'read', recursive: true, description: 'The source folder.' },
          out: { type: 'path', mode: 'write', description: 'The output folder.' },
          note: { type: 'string', pattern: String.raw`^[^-][\s\S]{0,1999}$`, description: 'A note.' },
        },
        required: ['src', 'out'],
      },
      {
        // docs/plans/archive/film-crew.md R24b: a list of channel files, then a write path.
        name: 'join',
        description: 'Joins the parts into the output folder.',
        classes: [],
        timeoutMs: 60_000,
        env: 'mesh',
        prefix: [],
        arguments: {
          parts: { type: 'paths', mode: 'read', min: 1, max: 3, description: 'The parts, in order.' },
          out: { type: 'path', mode: 'write', description: 'The output folder.' },
        },
        required: ['parts', 'out'],
      },
      {
        // Two read paths, a recursive one and a list, any of which may name what another does (the code review of
        // film-crew R24b, R1-DESIGN-001).
        name: 'mix',
        description: 'Reads what it is given into the output folder.',
        classes: [],
        timeoutMs: 60_000,
        env: 'mesh',
        prefix: [],
        arguments: {
          first: { type: 'path', mode: 'read', description: 'One file.' },
          second: { type: 'path', mode: 'read', description: 'Another, or the same.' },
          dir: { type: 'path', mode: 'read', recursive: true, description: 'A folder, read whole.' },
          parts: { type: 'paths', mode: 'read', min: 1, max: 3, description: 'A list.' },
          out: { type: 'path', mode: 'write', description: 'The output folder.' },
        },
        required: ['out'],
      },
      {
        // docs/plans/archive/model-builds.md R26: an engineTool argument, whose value is the daemon's path to the tool.
        name: 'quantise',
        description: 'Quantises the source into the output folder.',
        classes: [],
        timeoutMs: 60_000,
        env: 'mesh',
        prefix: [],
        arguments: {
          src: { type: 'path', mode: 'read', recursive: true, description: 'The source folder.' },
          out: { type: 'path', mode: 'write', description: 'The output folder.' },
          quantizer: { type: 'engineTool', engine: 'llama-cpp-1.0.0', tool: 'quantize', description: 'The quantiser.' },
        },
        required: ['src', 'out'],
      },
      {
        // docs/plans/archive/resource-scheduler.md R14, R15: a job, given a read path, a write path and an earlier job.
        name: 'train',
        description: 'Trains on the source into the output folder.',
        classes: [],
        timeoutMs: 600_000,
        env: 'mesh',
        prefix: [],
        job: { gpu: true, resumable: true, diskGiB: 10, floorGiB: 4, peakGiB: 30.5 },
        arguments: {
          src: { type: 'path', mode: 'read', recursive: true, description: 'The source folder.' },
          out: { type: 'path', mode: 'write', description: 'The output folder.' },
          base: { type: 'job', command: 'train', description: 'An earlier run.' },
          sets: { type: 'jobs', command: 'train', min: 1, max: 64, description: 'Earlier runs.' },
        },
        required: ['src', 'out'],
      },
    ],
    files: {
      'team.json': sha('{}'),
      'python/mesh/requirements.lock': sha(LOCK),
      'python/mesh/licences.json': sha(LICENCES),
      'python/mesh/serve.py': sha('serve'),
      'python/mesh/job.py': sha('job'),
    },
  },
  'module.json',
);

const COMMAND = present(MANIFEST.kind === 'TeamPack' ? MANIFEST.commands[0] : undefined, 'the render command');
const JOIN = present(MANIFEST.kind === 'TeamPack' ? MANIFEST.commands[1] : undefined, 'the join command');
const MIX = present(MANIFEST.kind === 'TeamPack' ? MANIFEST.commands[2] : undefined, 'the mix command');
const QUANTISE = present(MANIFEST.kind === 'TeamPack' ? MANIFEST.commands[3] : undefined, 'the quantise command');
const TRAIN = present(MANIFEST.kind === 'TeamPack' ? MANIFEST.commands[4] : undefined, 'the train command');

/** The command a call of these tests makes: `render`, unless it reads the channel space — then `join`, or `mix` when asked. */
function commandOf(joining: { readonly command?: 'mix' } | undefined): typeof COMMAND {
  if (joining === undefined) return COMMAND;
  return joining.command === 'mix' ? MIX : JOIN;
}

/** A host call's arguments as the daemon maps them: a string each, a list for a `paths` argument. */
type MappedArguments = Readonly<Record<string, string | readonly string[]>>;

/** The arguments of every call of these tests but one: the source folder and the output folder of the work root. */
const ARGUMENTS: Readonly<Record<string, string>> = { src: '/roots/work/src', out: '/roots/work/out' };

/** A host call creates no container: any use of one fails the call loudly. */
const NO_CONTAINER: PluginContainer = {
  create: () => Promise.reject(new Error('a host call creates no container')),
  copyIn: () => Promise.reject(new Error('a host call copies in through the call folder')),
  run: () => Promise.reject(new Error('a host call runs on the server')),
  copyOut: () => Promise.reject(new Error('a host call reads its writes back from the call folder')),
  remove: () => Promise.resolve(undefined),
};

/** What the fake server saw of one call: every argument it was given, and the files under in/ with their bytes. */
interface Seen {
  readonly env: HostEnvironment;
  readonly command: string;
  readonly args: MappedArguments;
  readonly dir: string;
  readonly timeoutMs: number;
  readonly inFiles: Record<string, string>;
}

/** The environment the fake `pythonHostEnv` answers for (pack, env). */
const hostEnvOf = (pack: string, env: string): HostEnvironment => ({
  pack,
  env,
  venv: '/models/python-0123456789abcdef',
  bundle: '/models/python-0123456789abcdef/Python-6f86e1882dc8.app',
  entry: '/pack/python/mesh/serve.py',
  bundleId: 'ai.simplyautonomous.asha.python.6f86e1882dc8',
  memoryGiB: 4,
  models: [],
});

/** The call's arguments' sha256, over their canonical JSON (keys in code-unit order) written out by hand. */
const ARGUMENTS_SHA256 = sha('{"out":"/roots/work/out","src":"/roots/work/src"}');

/** Every file under `dir`, by its path relative to it, with its text; each folder as `<path>/`. */
async function tree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir, { recursive: true })).toSorted(byCodeUnit)) {
    const path = join(dir, name);
    out[name] = (await stat(path)).isDirectory() ? '/' : await readFile(path, 'utf8');
  }
  return out;
}

const roots: string[] = [];
afterEach(async () => {
  hook.lstat = hook.lstatAfter = hook.open = hook.opened = hook.readdir = undefined;
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

/**
 * A runner over a scratch home whose host server runs `serve`: given the mapped arguments and the call folder, it
 * acts on out/ and answers the call's result. The work root holds the source folder `src/` the test fills. The
 * user's home is the scratch home; the model cache and the checkout are folders of their own outside it, as
 * ASHA_MODELS_DIR may be (docs/cli/index.md) and a checkout is. `hostEnv`, when given, answers `pythonHostEnv`;
 * `args`, when given, is the call's arguments in place of {@link ARGUMENTS}, made from the scratch home.
 */
async function host(
  serve: (
    args: MappedArguments,
    onStep?: (progress: StepProgress) => void,
  ) => Promise<{ exit_code: number; stdout: string; stderr: string }>,
  hostEnv?: (checkout: string) => Promise<HostEnvironment>,
  args?: (home: string) => Record<string, unknown>,
  /** The `join` command's world (R24b): the channel space as `docker cp` gives each path, and the read bounds. */
  joining?: { readonly space: ReadonlyMap<string, Buffer>; readonly readBytes: number; readonly command?: 'mix' },
  /** The `quantise` command (model-builds R26) in place of `render`, with the call's engineTool paths as given. */
  engineTools?: () => Promise<ReadonlyMap<string, string>>,
  /** The command called in place of `render` (resource-scheduler R11: a laddered one). */
  command?: typeof COMMAND,
  /** The scratch home's name up to its random tail: the run's temporary folder, unless a test needs a short path under it. */
  homePrefix: string = join(tmpdir(), 'asha-plugin-host-'),
) {
  // Its realpath: the daemon names the call folder by the work folder's (R1-SECURITY-001), and tmpdir() is a link on macOS.
  const home = await realpath(await mkdtemp(homePrefix));
  const modelsDir = await mkdtemp(join(tmpdir(), 'asha-plugin-models-'));
  const checkout = await mkdtemp(join(tmpdir(), 'asha-plugin-checkout-'));
  roots.push(home, modelsDir, checkout);
  const ashaHome = join(home, 'asha');
  const work = join(home, 'work');
  await mkdir(join(work, 'src'), { recursive: true });
  await mkdir(ashaHome, { recursive: true });
  const seen: Seen[] = [];
  /** Each path copied out of the channel space, in order: one `readForPlugin` (one `docker cp`) each. */
  const channelReads: string[] = [];
  /** Each write-back into a file space: its team space (undefined for the channel's) and its tar. */
  const spaceWrites: {
    readonly space: string | undefined;
    readonly tar: Buffer;
    readonly keep: readonly string[] | undefined;
  }[] = [];
  const hostEnvAsked: (readonly [string, string])[] = [];
  /** Each call's rung peak, as the server was given it (resource-scheduler R11): undefined for a command with no ladder. */
  const peaks: (number | undefined)[] = [];
  const logger = new RecordingLogger();
  const timers = new TestTimers();
  const runner = new PluginRunner({
    runtime: { pluginContainer: () => NO_CONTAINER },
    imagePresent: () => Promise.resolve(true),
    pythonServer: {
      call: async (env, command, args, dir, timeoutMs, onStep, rungPeakGiB) => {
        peaks.push(rungPeakGiB);
        seen.push({ env, command, args, dir, timeoutMs, inFiles: await tree(join(dir, 'in')) });
        return serve(args, onStep);
      },
    },
    pythonHostEnv: (plugin, envId) => {
      hostEnvAsked.push([plugin.manifest.id, envId]);
      return hostEnv === undefined ? Promise.resolve(hostEnvOf(plugin.manifest.id, envId)) : hostEnv(checkout);
    },
    installCommand: (id) => `asha --install-module path=modules/${id} --yes`,
    slot: () => Promise.resolve(undefined),
    files: {
      boundsOf: () => DEFAULT_CHANNEL_BOUNDS,
      // A team space's path is keyed `<space>:<rel>` (model-training-team R29).
      readForPlugin: async (_channel, rel, onChunk, _signal, teamSpace) => {
        if (joining === undefined) throw new Error('no channel read in these tests');
        const key = teamSpace === undefined ? rel : `${teamSpace}:${rel}`;
        channelReads.push(key);
        const tar = joining.space.get(key);
        if (tar === undefined) return { ok: false, detail: `Could not find the file /space/${rel}` };
        await onChunk(tar);
        return { ok: true };
      },
      // A write-back into a file space: recorded, its tar's entries by name, and answered ok.
      writeFromPlugin: async (_channel, _adds, archive, _signal, teamSpace, keep) => {
        const parts: Buffer[] = [];
        for await (const chunk of archive()) parts.push(Buffer.from(chunk));
        spaceWrites.push({ space: teamSpace, tar: Buffer.concat(parts), keep });
        return { ok: true };
      },
    },
    ...(joining === undefined
      ? {}
      : { bounds: { readFiles: 10, readBytes: joining.readBytes, writeEntries: 10, writeBytes: 1024 } }),
    storedSecrets: () => Promise.resolve([]),
    logger,
    ashaHome,
    modelsDir,
    checkout,
    userHome: home,
    stagingDir: join(ashaHome, 'staging'),
    newId: () => 'c'.repeat(32),
    now: () => 1_000_000,
    setTimer: timers.setTimer,
    afterChecks: () => Promise.resolve(),
  });
  const callFolder = join(ashaHome, 'python-work', 'pack_host', 'mesh', 'c'.repeat(12));
  const abandon = new AbortController();
  // A command given in place of render is the manifest's too, as an installed pack's granted command is.
  const manifest: ModuleManifest =
    command === undefined || MANIFEST.kind !== 'TeamPack'
      ? MANIFEST
      : { ...MANIFEST, commands: [command, ...MANIFEST.commands.filter((c) => c.name !== command.name)] };
  const call = (onStep?: (progress: StepProgress) => void, spaces?: readonly string[]) =>
    runner.call({
      agent: 'agent-1',
      channel: 'ch',
      ...(spaces === undefined ? {} : { spaces }),
      plugin: { manifest, dir: join(checkout, 'modules', 'pack_host') },
      command: command ?? (engineTools === undefined ? commandOf(joining) : QUANTISE),
      ...(engineTools === undefined ? {} : { engineTools }),
      arguments: args === undefined ? ARGUMENTS : args(home),
      roots: [{ name: 'work', host: work, mode: 'read-write' }],
      consequential: false,
      abandon: abandon.signal,
      ...(onStep === undefined ? {} : { onStep }),
    });
  /** The same request at a job's start (resource-scheduler R15–R17). */
  const job = (command: typeof COMMAND = TRAIN, spaces?: readonly string[]) =>
    runner.jobArguments({
      agent: 'agent-1',
      channel: 'ch',
      plugin: { manifest: MANIFEST, dir: join(checkout, 'modules', 'pack_host') },
      command,
      arguments: args === undefined ? ARGUMENTS : args(home),
      roots: [{ name: 'work', host: work, mode: 'read-write' }],
      ...(spaces === undefined ? {} : { spaces }),
      consequential: false,
      abandon: abandon.signal,
    });
  /** A job's collect (resource-scheduler R29): its write paths from `sealedOut`, the record's `outputs` given. */
  const collect = (
    sealedOut: string,
    outputs: readonly { readonly path: string; readonly size: number }[],
    tools?: () => Promise<ReadonlyMap<string, string>>,
    spaces?: readonly string[],
  ) =>
    runner.collectJob({
      ...(spaces === undefined ? {} : { spaces }),
      ...(tools === undefined ? {} : { engineTools: tools }),
      agent: 'agent-1',
      channel: 'ch',
      plugin: { manifest: MANIFEST, dir: join(checkout, 'modules', 'pack_host') },
      command: TRAIN,
      arguments: args === undefined ? ARGUMENTS : args(home),
      roots: [{ name: 'work', host: work, mode: 'read-write' }],
      consequential: false,
      abandon: abandon.signal,
      sealedOut,
      outputs,
    });
  return {
    home,
    modelsDir,
    checkout,
    work,
    seen,
    channelReads,
    spaceWrites,
    hostEnvAsked,
    peaks,
    logger,
    call,
    job,
    collect,
    callFolder,
    abandon,
    timers,
  };
}

/** The mapped write path in the call folder, where the fake server writes. */
const outOf = (args: MappedArguments): string => oneArgument(args, 'out');

/** What the fake server is given on every call of these tests: env mesh, command render, the paths mapped. */
const seenCall = (callFolder: string, inFiles: Record<string, string>): Seen => ({
  env: hostEnvOf('pack_host', 'mesh'),
  command: 'render',
  args: {
    src: join(callFolder, 'in', 'roots', 'work', 'src'),
    out: join(callFolder, 'out', 'roots', 'work', 'out'),
  },
  dir: callFolder,
  timeoutMs: 60_000,
  inFiles,
});

/** The read set of a call whose source folder is empty: in/ holds only the folders down to it. */
const EMPTY_SOURCE = { roots: '/', 'roots/work': '/', 'roots/work/src': '/' };

/** The log fields every call of these tests carries: one read path in, one write path back, no time passed. */
const CALL_FIELDS = {
  agent: 'agent-1',
  plugin: 'pack_host',
  command: 'render',
  argumentsSha256: ARGUMENTS_SHA256,
  pathsIn: ['/roots/work/src'],
  pathsBack: ['/roots/work/out'],
  durationMs: 0,
};

/** The one `plugin.call` line of a call that answered `exit_code` 0 on env mesh. */
const CALLED = {
  level: 'info',
  event: 'plugin.call',
  fields: { ...CALL_FIELDS, env: 'mesh', exitCode: 0, outcome: 'ok' },
};

/** The one `plugin.failed` line of a call that failed `reason`, its error the detail the log keeps. */
const failedLine = (reason: string, detail: string) => ({
  level: 'error',
  event: 'plugin.failed',
  fields: { ...CALL_FIELDS, outcome: reason, reason, error: new Error(detail) },
});

describe("a host command's read set, unpacked into in/ (R7)", () => {
  it('makes each folder and writes each file whole, mapping the read and write paths into the call folder', async () => {
    const h = await host(() => Promise.resolve({ exit_code: 0, stdout: 'ok', stderr: '' }));
    await mkdir(join(h.work, 'src', 'sub', 'deeper'), { recursive: true });
    await mkdir(join(h.work, 'src', 'empty'));
    await writeFile(join(h.work, 'src', 'a.txt'), 'A');
    await writeFile(join(h.work, 'src', 'sub', 'b.txt'), 'B'.repeat(5_000));
    await writeFile(join(h.work, 'src', 'sub', 'deeper', 'c.txt'), '');
    expect(await h.call()).toEqual({ ok: true, result: { exit_code: 0, stdout: 'ok', stderr: '' } });
    expect(h.seen).toEqual([
      seenCall(h.callFolder, {
        ...EMPTY_SOURCE,
        'roots/work/src/a.txt': 'A',
        'roots/work/src/empty': '/',
        'roots/work/src/sub': '/',
        'roots/work/src/sub/b.txt': 'B'.repeat(5_000),
        'roots/work/src/sub/deeper': '/',
        'roots/work/src/sub/deeper/c.txt': '',
      }),
    ]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([CALLED]);
    // The server made nothing under out/: the write-back is the empty folder itself; the call folder is gone.
    expect(await tree(join(h.work, 'out'))).toEqual({});
    await expect(stat(h.callFolder)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it("hands the server the call's step callback, so each step line reaches the caller (image-generation R25)", async () => {
    const h = await host((_args, onStep) => {
      onStep?.({ step: 1, total: 2 });
      onStep?.({ step: 2, total: 2 });
      return Promise.resolve({ exit_code: 0, stdout: 'ok', stderr: '' });
    });
    const steps: StepProgress[] = [];
    expect(await h.call((p) => steps.push(p))).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'ok', stderr: '' },
    });
    expect(steps).toEqual([
      { step: 1, total: 2 },
      { step: 2, total: 2 },
    ]);
  });
});

describe("a laddered host call's rung (resource-scheduler R11; A11)", () => {
  /** `render` with a ladder of two rungs over a `pipeline` argument, the default the small one. */
  const LADDERED: typeof COMMAND = {
    ...COMMAND,
    arguments: {
      ...COMMAND.arguments,
      pipeline: { type: 'enum', values: ['small', 'large'], description: 'The pipeline.' },
    },
    ladder: {
      argument: 'pipeline',
      default: 'small',
      rungs: [
        { value: 'small', peakGiB: 6.5, benchmarkSeconds: 9, steps: 4, summary: 'small', models: [] },
        { value: 'large', peakGiB: 60, benchmarkSeconds: 90, steps: 30, summary: 'large', models: [] },
      ],
    },
  };

  it("free now: gives the server the called rung's peak, the default's when none is named, and none for a command with no ladder", async () => {
    const ok = () => Promise.resolve({ exit_code: 0, stdout: '', stderr: '' });
    const named = await host(
      ok,
      undefined,
      () => ({ ...ARGUMENTS, pipeline: 'large' }),
      undefined,
      undefined,
      LADDERED,
    );
    const answered = { ok: true, result: { exit_code: 0, stdout: '', stderr: '' } };
    expect(await named.call()).toEqual(answered);
    const defaulted = await host(ok, undefined, undefined, undefined, undefined, LADDERED);
    expect(await defaulted.call()).toEqual(answered);
    const plain = await host(ok);
    expect(await plain.call()).toEqual(answered);
    expect([named.peaks, defaulted.peaks, plain.peaks]).toEqual([[60], [6.5], [undefined]]);
  });

  it("free now: a rung the scheduler refuses fails insufficient_resources with R7's detail, logged plugin.failed", async () => {
    const detail = 'insufficient resources: pack_host/mesh needs 53.5 GiB and 20.0 GiB is free (…)';
    const h = await host(
      () => Promise.reject(new PythonServerRefused(detail, 'rung')),
      undefined,
      undefined,
      undefined,
      undefined,
      LADDERED,
    );
    const answer = await h.call();
    expect(answer).toEqual({ ok: false, reason: 'insufficient_resources', detail, logged: true });
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'plugin.failed',
        fields: {
          agent: 'agent-1',
          plugin: 'pack_host',
          command: 'render',
          argumentsSha256: 'ba9c8cc6b92de4dfbe64fa05a95cd08ef616ca8baa9dbfd169bf9809dad997e3',
          pathsIn: ['/roots/work/src'],
          pathsBack: [],
          durationMs: 0,
          outcome: 'insufficient_resources',
          reason: 'insufficient_resources',
          error: new Error(detail),
        },
      },
    ]);
  });

  it("a laddered command's refused server start is the server's refusal, module_unavailable, not its rung's (the rs4 review R1-DESIGN-003)", async () => {
    const detail = 'insufficient resources: pack_host/mesh needs 4 GiB and 1.0 GiB is free (…)';
    const h = await host(
      () => Promise.reject(new PythonServerRefused(detail, 'start')),
      undefined,
      undefined,
      undefined,
      undefined,
      LADDERED,
    );
    expect(await h.call()).toEqual({ ok: false, reason: 'module_unavailable', detail, logged: true });
  });

  it('a refused start of a command with no ladder stays module_unavailable, as before R11', async () => {
    const detail = 'insufficient resources: pack_host/mesh needs 4 GiB and 1.0 GiB is free (…)';
    const h = await host(() => Promise.reject(new PythonServerRefused(detail, 'start')));
    expect(await h.call()).toEqual({ ok: false, reason: 'module_unavailable', detail, logged: true });
  });
});

describe("a job's arguments at its start (resource-scheduler R15–R17)", () => {
  it("checks the read set before anything is made; fill unpacks it into the job's in/ and maps reads to in/, writes to out/", async () => {
    const h = await host(() => Promise.reject(new Error('a job start calls no server')));
    await mkdir(join(h.work, 'src'), { recursive: true });
    await writeFile(join(h.work, 'src', 'a.txt'), 'A');
    const prepared = await h.job();
    if (!prepared.ok) throw new Error(prepared.detail);
    // The arguments' canonical text, kept for the collect (R29), is what the sha256 is of.
    expect([prepared.argumentsSha256, prepared.argumentsJson, prepared.jobs]).toEqual([
      ARGUMENTS_SHA256,
      '{"out":"/roots/work/out","src":"/roots/work/src"}',
      [],
    ]);
    // The job's environment and entry, and its numbers from the command's job block (R14, R17).
    expect([prepared.environment, prepared.jobEntry, prepared.job]).toEqual([
      hostEnvOf('pack_host', 'mesh'),
      join(h.checkout, 'modules', 'pack_host', 'python', 'mesh', 'job.py'),
      { gpu: true, resumable: true, diskGiB: 10, floorGiB: 4, peakGiB: 30.5 },
    ]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    const folders = { in: join(h.home, 'job', 'in'), out: join(h.home, 'job', 'out') };
    await mkdir(folders.in, { recursive: true });
    expect(await prepared.fill(folders, new AbortController().signal)).toEqual({
      src: join(folders.in, 'roots', 'work', 'src'),
      out: join(folders.out, 'roots', 'work', 'out'),
    });
    expect(await tree(folders.in)).toEqual({ ...EMPTY_SOURCE, 'roots/work/src/a.txt': 'A' });
    expect([h.seen, h.logger.entries]).toEqual([[], []]);
  });

  it("fill stops at the job's stop: an aborted stop signal unpacks nothing into in/ and rejects with its reason (the evening review's R1-RELIABILITY-002)", async () => {
    const h = await host(() => Promise.reject(new Error('a job start calls no server')));
    await mkdir(join(h.work, 'src'), { recursive: true });
    await writeFile(join(h.work, 'src', 'a.txt'), 'A');
    const prepared = await h.job();
    if (!prepared.ok) throw new Error(prepared.detail);
    const folders = { in: join(h.home, 'job', 'in'), out: join(h.home, 'job', 'out') };
    await mkdir(folders.in, { recursive: true });
    const stop = new AbortController();
    const reason = new Error('job 9f3c2a7b1d4e5f60 was stopped (cancel) while it was being prepared');
    stop.abort(reason);
    await expect(prepared.fill(folders, stop.signal)).rejects.toBe(reason);
    expect(await tree(folders.in)).toEqual({});
    expect([h.seen, h.logger.entries]).toEqual([[], []]);
  });

  it("an integer argument reaches the job's args.json as its decimal string, as every value does (resource-scheduler step 6's run 1)", async () => {
    // The suite pack's gpu job read `seconds` as a number and failed on the studio (20261127T212922Z): the values
    // fill answers, which the job's args.json holds, are strings, an integer's its decimal form.
    const train = {
      ...TRAIN,
      arguments: {
        ...TRAIN.arguments,
        seconds: { type: 'integer' as const, minimum: 10, maximum: 1800, description: 'seconds' },
      },
    };
    const h = await host(
      () => Promise.reject(new Error('a job start calls no server')),
      undefined,
      () => ({ ...ARGUMENTS, seconds: 60 }),
    );
    await mkdir(join(h.work, 'src'), { recursive: true });
    const prepared = await h.job(train);
    if (!prepared.ok) throw new Error(prepared.detail);
    const folders = { in: join(h.home, 'job', 'in'), out: join(h.home, 'job', 'out') };
    await mkdir(folders.in, { recursive: true });
    expect(await prepared.fill(folders, new AbortController().signal)).toEqual({
      src: join(folders.in, 'roots', 'work', 'src'),
      out: join(folders.out, 'roots', 'work', 'out'),
      seconds: '60',
    });
  });

  it('a job argument is kept apart as its id; a command that is not a job is refused, naming it', async () => {
    const h = await host(
      () => Promise.reject(new Error('a job start calls no server')),
      undefined,
      () => ({ ...ARGUMENTS, base: '9f3c2a7b1d4e5f60' }),
    );
    await mkdir(join(h.work, 'src'), { recursive: true });
    const prepared = await h.job();
    expect(prepared.ok && prepared.jobs).toEqual([{ name: 'base', id: '9f3c2a7b1d4e5f60', command: 'train' }]);
    expect(await (await host(() => Promise.reject(new Error('none')))).job(COMMAND)).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      detail: 'render is not a job: call it with modules/call',
    });
  });

  it('a jobs argument is kept apart, each id with its place, and fill maps no value for it (resource-scheduler R15a)', async () => {
    const sets = ['0000000000000001', '0000000000000002'];
    const h = await host(
      () => Promise.reject(new Error('a job start calls no server')),
      undefined,
      () => ({ ...ARGUMENTS, sets }),
    );
    await mkdir(join(h.work, 'src'), { recursive: true });
    const prepared = await h.job();
    if (!prepared.ok) throw new Error(prepared.detail);
    expect(prepared.jobs).toEqual([
      { name: 'sets', id: '0000000000000001', command: 'train', index: 0 },
      { name: 'sets', id: '0000000000000002', command: 'train', index: 1 },
    ]);
    const folders = { in: join(h.home, 'job', 'in'), out: join(h.home, 'job', 'out') };
    await mkdir(folders.in, { recursive: true });
    expect(await prepared.fill(folders, new AbortController().signal)).toEqual({
      src: join(folders.in, 'roots', 'work', 'src'),
      out: join(folders.out, 'roots', 'work', 'out'),
    });
  });

  it('a read path that is a link is invalid_arguments led by path_refused, logged plugin.failed, nothing made', async () => {
    const h = await host(() => Promise.reject(new Error('a job start calls no server')));
    await mkdir(join(h.home, 'elsewhere'));
    await rm(join(h.work, 'src'), { recursive: true });
    await symlink(join(h.home, 'elsewhere'), join(h.work, 'src'));
    const prepared = await h.job();
    expect(prepared).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      detail: 'path_refused: /roots/work/src: a symbolic link at src',
    });
    expect(h.logger.entries.map((e) => [e.event, e.fields['reason']])).toEqual([['plugin.failed', 'path_refused']]);
  });
});

/** The one `plugin.failed` line of a collect of TRAIN that failed `reason`, its error the detail the log keeps. */
const collectFailed = (reason: string, detail: string) => ({
  level: 'error',
  event: 'plugin.failed',
  fields: {
    agent: 'agent-1',
    plugin: 'pack_host',
    command: 'train',
    argumentsSha256: ARGUMENTS_SHA256,
    outcome: reason,
    reason,
    error: new Error(detail),
  },
});

describe("a job's collect (resource-scheduler R29; A20)", () => {
  /** A sealed out/ as the seal leaves it: the write path's file, and a file no write path names. */
  async function sealed(home: string): Promise<string> {
    const out = join(home, 'sealed', 'out');
    await mkdir(join(out, 'roots', 'work', 'out', 'sub'), { recursive: true });
    await mkdir(join(out, 'roots', 'work', 'adapter'), { recursive: true });
    await writeFile(join(out, 'roots', 'work', 'out', 'sub', 'r.txt'), 'RR');
    await writeFile(join(out, 'roots', 'work', 'adapter', 'weights.bin'), 'WWWW');
    return out;
  }
  const OUTPUTS = [
    { path: 'roots/work/adapter/weights.bin', size: 4 },
    { path: 'roots/work/out/sub/r.txt', size: 2 },
  ];

  it('copies each write path, and nothing else, from the sealed output to the place it named; a second collect copies again', async () => {
    const h = await host(() => Promise.reject(new Error('a collect calls no server')));
    const out = await sealed(h.home);
    expect(await h.collect(out, OUTPUTS)).toEqual({ ok: true, paths: ['/roots/work/out'] });
    expect(await tree(join(h.work, 'out'))).toEqual({ sub: '/', 'sub/r.txt': 'RR' });
    expect(existsSync(join(h.work, 'adapter'))).toBe(false);
    // The sealed output is as it was: the file no write path names is still there.
    expect(await tree(out)).toEqual({
      roots: '/',
      'roots/work': '/',
      'roots/work/adapter': '/',
      'roots/work/adapter/weights.bin': 'WWWW',
      'roots/work/out': '/',
      'roots/work/out/sub': '/',
      'roots/work/out/sub/r.txt': 'RR',
    });
    await rm(join(h.work, 'out'), { recursive: true });
    expect(await h.collect(out, OUTPUTS)).toEqual({ ok: true, paths: ['/roots/work/out'] });
    expect(await tree(join(h.work, 'out'))).toEqual({ sub: '/', 'sub/r.txt': 'RR' });
    expect([h.seen, h.logger.entries]).toEqual([[], []]);
  });

  it('refuses write paths holding over 4 GiB in all, naming the total, copying nothing', async () => {
    const h = await host(() => Promise.reject(new Error('a collect calls no server')));
    const out = await sealed(h.home);
    const over = [{ path: 'roots/work/out/sub/r.txt', size: 4 * 2 ** 30 + 1 }];
    expect(await h.collect(out, over)).toEqual({
      ok: false,
      reason: 'output_too_large',
      detail: 'the write paths hold 4294967297 bytes, over the 4294967296 one collect copies (R29)',
    });
    expect(existsSync(join(h.work, 'out'))).toBe(false);
    expect(h.logger.entries).toEqual([
      collectFailed(
        'output_too_large',
        'the write paths hold 4294967297 bytes, over the 4294967296 one collect copies (R29)',
      ),
    ]);
  });

  it('refuses a link in the sealed output by the write-back rules, path_refused', async () => {
    const h = await host(() => Promise.reject(new Error('a collect calls no server')));
    const out = await sealed(h.home);
    await symlink('/etc/hosts', join(out, 'roots', 'work', 'out', 'sub', 'l'));
    expect(await h.collect(out, OUTPUTS)).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: 'out/sub/l: a symbolic link is not a directory or a regular file',
    });
    expect(existsSync(join(h.work, 'out', 'sub', 'l'))).toBe(false);
    expect(h.logger.entries.map((e) => [e.level, e.event, e.fields['reason']])).toEqual([
      ['error', 'plugin.failed', 'path_refused'],
    ]);
  });

  it("a collect past its 600,000 ms bound is a timeout, logged plugin.failed (the late review's R1-RELIABILITY-002, R1-DESIGN-002)", async () => {
    const h = await host(() => Promise.reject(new Error('a collect calls no server')));
    const out = await sealed(h.home);
    const collecting = h.collect(out, OUTPUTS);
    expect(h.timers.fire(600_000)).toBe(1);
    // The copy the bound cut short reports the timeout itself, which is kept as it is (reasonOf).
    expect(await collecting).toEqual({
      ok: false,
      reason: 'timeout',
      detail: 'the copy out of /roots/work/out failed: the call ended while its writes were read back',
    });
    expect(h.logger.entries.map((e) => [e.level, e.event, e.fields['reason']])).toEqual([
      ['error', 'plugin.failed', 'timeout'],
    ]);
    expect(h.timers.pending()).toBe(0);
  });

  it("a collect failing after its bound, with an error not its own, is a timeout, not an abandoned call (the late review's R1-DESIGN-002)", async () => {
    const h = await host(() => Promise.reject(new Error('a collect calls no server')));
    let fail!: (error: Error) => void;
    const collecting = h.collect(
      await sealed(h.home),
      OUTPUTS,
      () => new Promise<ReadonlyMap<string, string>>((_resolve, reject) => (fail = reject)),
    );
    expect(h.timers.fire(600_000)).toBe(1);
    fail(new Error('EIO: i/o error, lstat'));
    expect(await collecting).toEqual({
      ok: false,
      reason: 'timeout',
      detail: 'the collect passed its bound of 600000 ms',
    });
    expect(h.logger.entries).toEqual([collectFailed('timeout', 'the collect passed its bound of 600000 ms')]);
  });

  it('a collect that ends cancels its bound', async () => {
    const h = await host(() => Promise.reject(new Error('a collect calls no server')));
    expect(await h.collect(await sealed(h.home), OUTPUTS)).toEqual({ ok: true, paths: ['/roots/work/out'] });
    expect(h.timers.pending()).toBe(0);
  });
});

// model-training-team R29: no sandboxed process sees a space — a job reads a file of one as a copy in its in/, and
// what it wrote for one reaches it only by a collect of a member of that space.
describe("a job's team space paths (model-training-team R29)", () => {
  const SPACE_ARGUMENTS = { src: 'space:train/rows.jsonl', out: 'space:train/out' };

  it("reads space:<name>/… into the job's in/spaces/<name>/…, and maps its write path to out/spaces/<name>/…", async () => {
    const h = await host(
      () => Promise.reject(new Error('a job start calls no server')),
      undefined,
      () => SPACE_ARGUMENTS,
      {
        space: new Map([
          ['train:rows.jsonl', Buffer.concat([tarFile('rows.jsonl', Buffer.from('{}'), 0), Buffer.alloc(1024)])],
        ]),
        readBytes: 1024,
      },
    );
    const prepared = await h.job(TRAIN, ['train']);
    if (!prepared.ok) throw new Error(prepared.detail);
    const folders = { in: join(h.home, 'job', 'in'), out: join(h.home, 'job', 'out') };
    await mkdir(folders.in, { recursive: true });
    expect(await prepared.fill(folders, new AbortController().signal)).toEqual({
      src: join(folders.in, 'spaces', 'train', 'rows.jsonl'),
      out: join(folders.out, 'spaces', 'train', 'out'),
    });
    expect((await tree(folders.in))['spaces/train/rows.jsonl']).toBe('{}');
    expect(h.channelReads).toEqual(['train:rows.jsonl', 'train:rows.jsonl']);
  });

  it('a job of a member of no such space is refused invalid_arguments naming the space, nothing read', async () => {
    const h = await host(
      () => Promise.reject(new Error('a job start calls no server')),
      undefined,
      () => SPACE_ARGUMENTS,
      { space: new Map(), readBytes: 1024 },
    );
    expect(await h.job(TRAIN, ['eval'])).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      detail: 'argument src: names the space train, and its caller is not a member of it',
    });
    expect(h.channelReads).toEqual([]);
  });

  it("a collect writes the sealed out/spaces/<name>/… back into that space, in its holder's form", async () => {
    const h = await host(
      () => Promise.reject(new Error('a collect calls no server')),
      undefined,
      () => SPACE_ARGUMENTS,
    );
    const out = join(h.home, 'sealed', 'out');
    await mkdir(join(out, 'spaces', 'train', 'out'), { recursive: true });
    await writeFile(join(out, 'spaces', 'train', 'out', 'r.jsonl'), 'RR');
    const outputs = [{ path: 'spaces/train/out/r.jsonl', size: 2 }];
    expect(await h.collect(out, outputs, undefined, ['train'])).toEqual({ ok: true, paths: ['/spaces/train/out'] });
    expect(h.spaceWrites.map((w) => [w.space, tarNames(w.tar)])).toEqual([
      ['train', ['channel/out', 'channel/out/r.jsonl']],
    ]);
    // What the job read in that space, as at its start: an eviction there keeps its build (image-generation R40, the
    // round-2 short review's low 11).
    expect(h.spaceWrites.map((w) => w.keep)).toEqual([['rows.jsonl']]);
    // From a member of another space only: refused, nothing written.
    expect(await h.collect(out, outputs, undefined, ['eval'])).toMatchObject({
      ok: false,
      reason: 'invalid_arguments',
      detail: 'argument out: names the space train, and its caller is not a member of it',
    });
    expect(h.spaceWrites).toHaveLength(1);
  });
});

/** The entry names of a tar, in order, padding and data skipped. */
function tarNames(tar: Buffer): string[] {
  const names: string[] = [];
  for (let at = 0; at + 512 <= tar.length;) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const raw = h.subarray(0, 100).toString('utf8');
    names.push(raw.slice(0, raw.indexOf('\0') === -1 ? 100 : raw.indexOf('\0')).replace(/\/$/, ''));
    const size = parseInt(h.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim() || '0', 8);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

// image-generation R40 (the round-3 short review's R3-BEHAVIOUR-001): the host call's write-back — the path Image
// Generation's `edit` takes — hands the file space the root names its own call read there, so that write's eviction
// never takes the build the call read; a read in a team space, or under a named root, names nothing in the channel's.
describe("a host call's write-back keeps what the call read (image-generation R40)", () => {
  const ok = () => Promise.resolve({ exit_code: 0, stdout: 'ok', stderr: '' });
  const done = { ok: true, result: { exit_code: 0, stdout: 'ok', stderr: '' } };
  const PNG = Buffer.concat([tarFile('b1.png', Buffer.from('PNG'), 0), Buffer.alloc(1024)]);

  it('a read of /channel/b1.png, written to /channel/, keeps exactly b1.png', async () => {
    const h = await host(ok, undefined, () => ({ parts: ['/channel/b1.png'], out: '/channel/' }), {
      space: new Map([['b1.png', PNG]]),
      readBytes: 1024,
    });
    expect(await h.call()).toEqual(done);
    expect(h.spaceWrites.map((w) => [w.space, w.keep])).toEqual([[undefined, ['b1.png']]]);
  });

  it("a read in a team space keeps nothing in the channel's space", async () => {
    const h = await host(ok, undefined, () => ({ first: 'space:eval/b1.png', out: '/channel/' }), {
      space: new Map([['eval:b1.png', PNG]]),
      readBytes: 1024,
      command: 'mix',
    });
    expect(await h.call(undefined, ['eval'])).toEqual(done);
    expect(h.spaceWrites.map((w) => [w.space, w.keep])).toEqual([[undefined, []]]);
  });

  it("a read under a named root keeps nothing in the channel's space", async () => {
    const h = await host(ok, undefined, () => ({ first: '/roots/work/src/b1.png', out: '/channel/' }), {
      space: new Map(),
      readBytes: 1024,
      command: 'mix',
    });
    await writeFile(join(h.work, 'src', 'b1.png'), 'PNG');
    expect(await h.call()).toEqual(done);
    expect(h.spaceWrites.map((w) => [w.space, w.keep])).toEqual([[undefined, []]]);
  });
});

describe("a host command's list of channel files (docs/plans/archive/film-crew.md R24b)", () => {
  /** The space as `docker cp` gives a path: a tar whose top entry is the path's last component. */
  const SPACE = new Map([
    ['a.mp4', Buffer.concat([tarFile('a.mp4', Buffer.from('AAAA'), 0), Buffer.alloc(1024)])],
    ['sub/b.mp4', Buffer.concat([tarFile('b.mp4', Buffer.from('BB'), 0), Buffer.alloc(1024)])],
  ]);
  const PARTS = { parts: ['/channel/sub/b.mp4', '/channel/a.mp4', '/channel/sub/b.mp4'], out: '/roots/work/out' };
  /** The log fields of a `join` call of {@link PARTS} that read both files and wrote nothing back. */
  const JOIN_FIELDS = {
    agent: 'agent-1',
    plugin: 'pack_host',
    command: 'join',
    argumentsSha256: sha(
      '{"out":"/roots/work/out","parts":["/channel/sub/b.mp4","/channel/a.mp4","/channel/sub/b.mp4"]}',
    ),
    pathsIn: ['/channel/sub/b.mp4', '/channel/a.mp4'],
    pathsBack: [],
    durationMs: 0,
  };
  const ok = () => Promise.resolve({ exit_code: 0, stdout: 'ok', stderr: '' });

  it('copies each path out by its own copy, a path named twice once, and gives the server the mapped paths as a list in the order given', async () => {
    // 4 + 2 bytes: the read set is exactly at its bound, so the path named twice was counted once.
    const h = await host(ok, undefined, () => PARTS, { space: SPACE, readBytes: 6 });
    expect(await h.call()).toEqual({ ok: true, result: { exit_code: 0, stdout: 'ok', stderr: '' } });
    const inChannel = join(h.callFolder, 'in', 'channel');
    expect(h.seen).toEqual([
      {
        env: hostEnvOf('pack_host', 'mesh'),
        command: 'join',
        args: {
          parts: [join(inChannel, 'sub', 'b.mp4'), join(inChannel, 'a.mp4'), join(inChannel, 'sub', 'b.mp4')],
          out: join(h.callFolder, 'out', 'roots', 'work', 'out'),
        },
        dir: h.callFolder,
        timeoutMs: 60_000,
        inFiles: { channel: '/', 'channel/a.mp4': 'AAAA', 'channel/sub': '/', 'channel/sub/b.mp4': 'BB' },
      },
    ]);
    // One copy a path at the check and one again as the read set is unpacked: never one copy of /channel.
    expect(h.channelReads).toEqual(['sub/b.mp4', 'a.mp4', 'sub/b.mp4', 'a.mp4']);
    expect(h.logger.entries).toEqual([
      {
        level: 'info',
        event: 'plugin.call',
        fields: {
          agent: 'agent-1',
          plugin: 'pack_host',
          command: 'join',
          argumentsSha256: sha(
            '{"out":"/roots/work/out","parts":["/channel/sub/b.mp4","/channel/a.mp4","/channel/sub/b.mp4"]}',
          ),
          pathsIn: ['/channel/sub/b.mp4', '/channel/a.mp4'],
          pathsBack: ['/roots/work/out'],
          durationMs: 0,
          env: 'mesh',
          exitCode: 0,
          outcome: 'ok',
        },
      },
    ]);
  });

  it("sums the list's files into the read set: one byte over its bound is refused before the server is called", async () => {
    const h = await host(ok, undefined, () => PARTS, { space: SPACE, readBytes: 5 });
    expect(await h.call()).toEqual({
      ok: false,
      reason: 'input_too_large',
      detail: 'the read set is over 10 files or 5 bytes',
      logged: true,
    });
    expect(h.seen).toEqual([]);
    expect(h.channelReads).toEqual(['sub/b.mp4', 'a.mp4']);
    // The one record of the refusal: both paths named as read, nothing written back.
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'plugin.failed',
        fields: {
          ...JOIN_FIELDS,
          pathsIn: ['/channel/sub/b.mp4', '/channel/a.mp4'],
          outcome: 'input_too_large',
          reason: 'input_too_large',
          error: new Error('the read set is over 10 files or 5 bytes'),
        },
      },
    ]);
  });

  it('refuses a list naming a file the space does not hold, naming it, before the server is called', async () => {
    const h = await host(ok, undefined, () => ({ ...PARTS, parts: ['/channel/a.mp4', '/channel/none.mp4'] }), {
      space: SPACE,
      readBytes: 6,
    });
    expect(await h.call()).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/channel/none.mp4: no such file in the space',
      logged: true,
    });
    expect(h.seen).toEqual([]);
    // One copy each at the check, the second finding nothing; no second pass, since nothing was unpacked.
    expect(h.channelReads).toEqual(['a.mp4', 'none.mp4']);
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'plugin.failed',
        fields: {
          ...JOIN_FIELDS,
          argumentsSha256: sha('{"out":"/roots/work/out","parts":["/channel/a.mp4","/channel/none.mp4"]}'),
          pathsIn: ['/channel/a.mp4', '/channel/none.mp4'],
          outcome: 'path_refused',
          reason: 'path_refused',
          error: new Error('/channel/none.mp4: no such file in the space'),
        },
      },
    ]);
  });

  // The code review of film-crew R24b, R1-DESIGN-001: the read set holds a file once, and every argument naming it
  // is still mapped — at 5600eddd the second was given to the server as the agent spelt it.
  it('two read paths naming one channel file are both mapped into in/, the file read, counted and copied once; a list naming it too is mapped the same', async () => {
    const args = {
      first: '/channel/a.mp4',
      second: '/channel/sub/../a.mp4',
      parts: ['/channel/a.mp4', '/channel/sub/b.mp4'],
      out: '/roots/work/out',
    };
    // 4 + 2 bytes exactly at the bound: a.mp4, named three times, was counted once.
    const h = await host(ok, undefined, () => args, { space: SPACE, readBytes: 6, command: 'mix' });
    expect(await h.call()).toEqual({ ok: true, result: { exit_code: 0, stdout: 'ok', stderr: '' } });
    const inChannel = join(h.callFolder, 'in', 'channel');
    expect(h.seen.map((s) => [s.command, s.args, s.inFiles])).toEqual([
      [
        'mix',
        {
          first: join(inChannel, 'a.mp4'),
          second: join(inChannel, 'a.mp4'),
          parts: [join(inChannel, 'a.mp4'), join(inChannel, 'sub', 'b.mp4')],
          out: join(h.callFolder, 'out', 'roots', 'work', 'out'),
        },
        { channel: '/', 'channel/a.mp4': 'AAAA', 'channel/sub': '/', 'channel/sub/b.mp4': 'BB' },
      ],
    ]);
    expect(h.channelReads).toEqual(['a.mp4', 'sub/b.mp4', 'a.mp4', 'sub/b.mp4']);
  });

  it('a list naming a folder is refused as a directory though a recursive path names the same folder: each is its own read', async () => {
    const folder = Buffer.concat([
      tarDirectory('sub', 0),
      tarFile('sub/b.mp4', Buffer.from('BB'), 0),
      Buffer.alloc(1024),
    ]);
    const h = await host(
      ok,
      undefined,
      () => ({ dir: '/channel/sub', parts: ['/channel/sub'], out: '/roots/work/out' }),
      { space: new Map([...SPACE, ['sub', folder]]), readBytes: 100, command: 'mix' },
    );
    expect(await h.call()).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/channel/sub: a directory, and argument parts is not read recursively',
      logged: true,
    });
    expect(h.seen).toEqual([]);
    // The recursive read of the folder, then the list's own read of it, which is the one refused.
    expect(h.channelReads).toEqual(['sub', 'sub']);
  });
});

describe("a host command's text, cut at the capture bound (R33)", () => {
  // One byte, then 131,072 two-byte characters: 262,145 bytes. The longest prefix of whole characters within the
  // bound ends one character short (262,143 bytes), and 2 bytes are past it — never half a character.
  const stdout = `a${'é'.repeat(131_072)}`;

  it('keeps the longest whole-character prefix within 262,144 bytes and names the bytes past it', () => {
    expect(MAX_CAPTURE_BYTES).toBe(262_144);
    expect(captureHostText(stdout, [])).toBe(`a${'é'.repeat(131_071)} [2 bytes past the 262144-byte capture]`);
    // At the bound exactly, nothing is cut and nothing named; a secret is redacted before the text is measured.
    expect(captureHostText(stdout.slice(0, -1), [])).toBe(stdout.slice(0, -1));
    expect(captureHostText('key=s3cret', ['s3cret'])).toBe('key=[redacted]');
  });

  it('maps only the kept 262,144 bytes and cuts the mapped text to the bound again, both cuts counted', () => {
    // 300,000 bytes of '/,' mapped by a mapping that grows each '/' elevenfold: it is given the first 262,144 bytes
    // only, and of its 1,572,864 bytes 262,144 are shown: 37,856 bytes cut before it and 1,310,720 after.
    const given: number[] = [];
    const shown = captureHostText('/,'.repeat(150_000), [], (kept) => {
      given.push(kept.length);
      return kept.replaceAll('/', '<host path>');
    });
    expect(given).toEqual([262_144]);
    expect(shown).toBe(`${'<host path>,'.repeat(21_845)}<hos [1348576 bytes past the 262144-byte capture]`);
  });

  it('answers the captured text cut to the 8,192-byte result, the bytes cut named', async () => {
    const h = await host(() => Promise.resolve({ exit_code: 0, stdout, stderr: 'fine' }));
    // The captured stdout is 1 + 262,142 + 39 (its marker) = 262,182 bytes, and the result's JSON 43 bytes more:
    // 254,033 past 8,192. The cut keeps 262,182 - 254,033 - 64 = 8,085 bytes ('a' and 4,042 é), cutting 254,097.
    expect(await h.call()).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: `a${'é'.repeat(4_042)} [254097 bytes cut]`, stderr: 'fine' },
    });
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([CALLED]);
  });
});

describe("a host command's writes, read back from out/ (R7, R30, R32)", () => {
  it('writes a nested folder and its files into the root', async () => {
    const h = await host(async (args) => {
      await mkdir(join(outOf(args), 'sub', 'deeper'), { recursive: true });
      await writeFile(join(outOf(args), 'top.txt'), 'T');
      await writeFile(join(outOf(args), 'sub', 'deeper', 'd.txt'), 'D'.repeat(700));
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });
    expect(await h.call()).toEqual({ ok: true, result: { exit_code: 0, stdout: 'wrote', stderr: '' } });
    expect(await tree(join(h.work, 'out'))).toEqual({
      sub: '/',
      'sub/deeper': '/',
      'sub/deeper/d.txt': 'D'.repeat(700),
      'top.txt': 'T',
    });
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([CALLED]);
  });

  it('refuses a symbolic link and a hard link the server made, by name, nothing written into the root', async () => {
    const refusedAs = async (make: (out: string) => Promise<void>) => {
      const h = await host(async (args) => {
        await mkdir(outOf(args), { recursive: true });
        await make(outOf(args));
        return { exit_code: 0, stdout: 'wrote', stderr: '' };
      });
      const outcome = await h.call();
      expect(await tree(join(h.work, 'out'))).toEqual({});
      await expect(stat(h.callFolder)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
      expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
      expect(h.logger.entries).toEqual([failedLine('path_refused', outcome.ok ? '' : outcome.detail)]);
      return outcome;
    };
    expect(await refusedAs((out) => symlink('/etc/passwd', join(out, 'link')))).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: 'out/link: a symbolic link is not a directory or a regular file',
      logged: true,
    });
    // Two names of one file: the first in code-unit order is refused as the hard link it is.
    expect(
      await refusedAs(async (out) => {
        await writeFile(join(out, 'a.txt'), 'A');
        await link(join(out, 'a.txt'), join(out, 'b.txt'));
      }),
    ).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: 'out/a.txt: a hard link is not a directory or a regular file',
      logged: true,
    });
  });

  it('fails the call naming the folder as the agent sees it when the host cannot list one the server made (EACCES)', async () => {
    let locked = '';
    const h = await host(async (args) => {
      locked = join(outOf(args), 'locked');
      await mkdir(locked, { recursive: true });
      await chmod(locked, 0o000);
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });
    try {
      const outcome = await h.call();
      // The agent's detail names the folder by its write path, never by its host path in the call folder: no host
      // path reaches the agent (R2-SEM-002). The log keeps the host's own error, path and all.
      expect(outcome).toEqual({
        ok: false,
        reason: 'module_unavailable',
        detail: "the copy out of /roots/work/out failed: EACCES: permission denied, scandir '/roots/work/out/locked'",
        logged: true,
      });
      expect(JSON.stringify(outcome)).not.toContain(h.home);
      expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
      expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
      expect(h.logger.entries).toEqual([
        failedLine(
          'module_unavailable',
          `the copy out of /roots/work/out failed: EACCES: permission denied, scandir '${locked}'`,
        ),
      ]);
    } finally {
      // The call folder is normally gone already (the run removes it); any other failure to restore fails the test.
      if (locked !== '')
        await chmod(locked, 0o700).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
    }
  });

  it("refuses a write through a link in the root by the root's name, never its host path", async () => {
    const h = await host(async (args) => {
      await mkdir(join(outOf(args), 'sub'), { recursive: true });
      await writeFile(join(outOf(args), 'sub', 'x.txt'), 'X');
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });
    // The root's out/sub is a link the server's write would follow out of the root.
    const elsewhere = join(h.home, 'elsewhere');
    await mkdir(elsewhere);
    await mkdir(join(h.work, 'out'));
    await symlink(elsewhere, join(h.work, 'out', 'sub'));
    const outcome = await h.call();
    expect(outcome).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/work/out/sub is a symbolic link or not a directory',
      logged: true,
    });
    expect(JSON.stringify(outcome)).not.toContain(h.home);
    expect(await readdir(elsewhere)).toEqual([]);
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([
      failedLine('path_refused', `${join(h.work, 'out', 'sub')} is a symbolic link or not a directory`),
    ]);
  });
});

describe("a host command's call folder, filled and read back through no link the server made (the code review's R2-SECURITY-003, R1-SECURITY-001/002)", () => {
  /** A folder outside the call folder holding `private.txt`: what a link would make the daemon read. */
  const secretIn = async (dir: string): Promise<string> => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'private.txt'), 'TOP-SECRET-BYTES');
    return dir;
  };
  /** The call folder of a mapped write path: `<call>/out/roots/work/out`. */
  const callOf = (out: string): string => dirname(dirname(dirname(dirname(out))));
  /** The work root after a refusal made before the write-back began, and after one made inside the write path. */
  const NO_OUT = { src: '/' };
  const OUT = { src: '/', out: '/' };

  /**
   * The call refused as `path_refused` with `detail`, the work root left exactly `workTree` (the write path's top
   * folder is made before a refusal inside it arrives), the call folder gone, the server called once, one line.
   */
  const refused = async (h: Awaited<ReturnType<typeof host>>, detail: string, workTree: Record<string, string>) => {
    const outcome = await h.call();
    expect(outcome).toEqual({ ok: false, reason: 'path_refused', detail, logged: true });
    expect(JSON.stringify(outcome)).not.toContain(h.home);
    expect(await tree(h.work)).toEqual(workTree);
    await expect(stat(h.callFolder)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([failedLine('path_refused', detail)]);
  };

  /** The call failed `module_unavailable` reading its writes back, with `error` the host's own, the root `workTree`. */
  const copyFailed = async (h: Awaited<ReturnType<typeof host>>, error: string, workTree: Record<string, string>) => {
    const outcome = await h.call();
    expect(outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: `the copy out of /roots/work/out failed: ${error}`,
      logged: true,
    });
    expect(await tree(h.work)).toEqual(workTree);
    await expect(stat(h.callFolder)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([
      failedLine('module_unavailable', `the copy out of /roots/work/out failed: ${error}`),
    ]);
  };

  /** A server that writes `out/a.txt` holding `A` and arms `arm` with the folder it wrote it in. */
  const writesA = (arm: (out: string) => void) =>
    host(async (args) => {
      const out = outOf(args);
      await mkdir(out, { recursive: true });
      await writeFile(join(out, 'a.txt'), 'A');
      arm(out);
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });

  it('refuses a write path the server made a symbolic link, reading nothing it points to', async () => {
    const h = await host(async (args) => {
      await mkdir(dirname(outOf(args)), { recursive: true });
      await symlink(await secretIn(join(callOf(outOf(args)), '..', 'elsewhere')), outOf(args));
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });
    await refused(h, '/roots/work/out is a symbolic link or not a directory', NO_OUT);
  });

  it('refuses a write path under a folder the server made a symbolic link, reading nothing it points to', async () => {
    const h = await host(async (args) => {
      // out/roots/work is a link to a folder whose out/private.txt the write path would name.
      const secret = join(callOf(outOf(args)), '..', 'elsewhere');
      await secretIn(join(secret, 'out'));
      await mkdir(dirname(dirname(outOf(args))), { recursive: true });
      await symlink(secret, dirname(outOf(args)));
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });
    await refused(h, '/roots/work/out: a folder above it is a symbolic link or not a directory', NO_OUT);
  });

  it('refuses a call folder the server replaced with a symbolic link to a tree of the same shape (R1-SECURITY-002)', async () => {
    const h = await host(async (args) => {
      const call = callOf(outOf(args));
      const elsewhere = join(call, '..', 'elsewhere');
      await secretIn(join(elsewhere, 'out', 'roots', 'work', 'out'));
      await rename(call, `${call}-moved`);
      await symlink(elsewhere, call);
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });
    await refused(h, '/roots/work/out: a folder above it is a symbolic link or not a directory', NO_OUT);
  });

  it('refuses a file the server swaps for a symbolic link after the walk saw it', async () => {
    const h = await writesA((out) => {
      hook.open = {
        suffix: '/out/roots/work/out/a.txt',
        act: async () => {
          const secret = await secretIn(join(callOf(out), '..', 'elsewhere'));
          await rm(join(out, 'a.txt'));
          await symlink(join(secret, 'private.txt'), join(out, 'a.txt'));
        },
      };
    });
    await refused(h, 'out/a.txt: it changed after it was checked', OUT);
  });

  it('refuses a file the server replaces after the walk saw it, its descriptor not the file walked', async () => {
    const h = await writesA((out) => {
      hook.open = {
        suffix: '/out/roots/work/out/a.txt',
        act: async () => {
          // The walked file is kept, so its inode cannot be reused by the new one on any filesystem.
          await rename(join(out, 'a.txt'), join(dirname(out), 'kept.txt'));
          await writeFile(join(out, 'a.txt'), 'B');
        },
      };
    });
    await refused(h, 'out/a.txt: it changed after it was checked', OUT);
  });

  it('refuses a file the server swaps for a FIFO after the walk saw it, the open not blocking', async () => {
    const h = await writesA((out) => {
      hook.open = {
        suffix: '/out/roots/work/out/a.txt',
        act: async () => {
          await rename(join(out, 'a.txt'), join(dirname(out), 'kept.txt'));
          await new Promise<void>((resolve, reject) => {
            execFile('mkfifo', [join(out, 'a.txt')], (error) => {
              if (error === null) resolve();
              else reject(new Error(`mkfifo failed: ${error.message}`, { cause: error }));
            });
          });
        },
      };
    });
    await refused(h, 'out/a.txt: it changed after it was checked', OUT);
  });

  it('refuses a file the server swaps for a socket after the walk saw it', async () => {
    // A socket's path is bounded (104 bytes on macOS): it is made in a short folder and moved into place.
    const short = await mkdtemp('/tmp/asha-sock-');
    roots.push(short);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(join(short, 's'), resolve));
    try {
      const h = await writesA((out) => {
        hook.open = {
          suffix: '/out/roots/work/out/a.txt',
          act: async () => {
            await rename(join(out, 'a.txt'), join(dirname(out), 'kept.txt'));
            await rename(join(short, 's'), join(out, 'a.txt'));
          },
        };
      });
      await refused(h, 'out/a.txt: it changed after it was checked', OUT);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it.skipIf(skipOffMacOS('noFollowAny'))(
    'refuses a file under a folder the server swaps for a symbolic link between the listing and the file’s lstat',
    async () => {
      const h = await host(async (args) => {
        const out = outOf(args);
        await mkdir(join(out, 'sub'), { recursive: true });
        await writeFile(join(out, 'sub', 'mine.txt'), 'mine');
        // The outside folder holds the same name, so the file's lstat through the swapped link finds a file.
        const secret = await secretIn(join(callOf(out), '..', 'elsewhere'));
        await writeFile(join(secret, 'mine.txt'), 'TOP-SECRET-BYTES');
        hook.lstat = {
          suffix: '/out/roots/work/out/sub/mine.txt',
          act: async () => {
            await rename(join(out, 'sub'), join(out, 'kept'));
            await symlink(secret, join(out, 'sub'));
          },
        };
        return { exit_code: 0, stdout: 'wrote', stderr: '' };
      });
      // The open follows no link in any component, so the outside file is never opened.
      await refused(h, 'out/sub/mine.txt: it changed after it was checked', { ...OUT, 'out/sub': '/' });
    },
  );

  /** A server that writes `out/sub/mine.txt` and an outside folder holding `inner/`, swapped in for sub by `arm`. */
  const subAndOutside = (arm: (swap: () => Promise<void>, back: () => Promise<void>) => void) =>
    host(async (args) => {
      const out = outOf(args);
      await mkdir(join(out, 'sub'), { recursive: true });
      await writeFile(join(out, 'sub', 'mine.txt'), 'mine');
      const outside = join(callOf(out), '..', 'elsewhere');
      await mkdir(join(outside, 'inner'), { recursive: true });
      await writeFile(join(outside, 'mine.txt'), 'TOP-SECRET-BYTES');
      const sub = join(out, 'sub');
      arm(
        async () => {
          await rename(sub, join(out, 'kept'));
          await symlink(outside, sub);
        },
        async () => {
          await rm(sub);
          await rename(join(out, 'kept'), sub);
        },
      );
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });

  it('refuses a folder swapped for a link after the walk saw it, before it is listed, so no outside name is read', async () => {
    const h = await subAndOutside((swap, back) => {
      hook.lstatAfter = { suffix: '/out/roots/work/out/sub', act: swap };
      // Swapped back once listed: only the check before the listing can see the swap.
      hook.readdir = { suffix: '/out/roots/work/out/sub', act: back };
    });
    await refused(h, 'out/sub: it changed while its writes were read back', { ...OUT, 'out/sub': '/' });
  });

  it('refuses a folder swapped for a link while it is listed, before any listed name is used', async () => {
    const h = await subAndOutside((swap) => {
      hook.readdir = { suffix: '/out/roots/work/out/sub', act: swap };
    });
    await refused(h, 'out/sub: it changed while its writes were read back', { ...OUT, 'out/sub': '/' });
  });

  it('refuses a file that grows after the walk saw it, reading no byte past the size its header gave', async () => {
    let read = 0;
    const h = await writesA((out) => {
      hook.open = { suffix: '/out/roots/work/out/a.txt', act: () => appendFile(join(out, 'a.txt'), 'MORE') };
      hook.opened = {
        suffix: '/out/roots/work/out/a.txt',
        act: (handle) => {
          const stream = handle.createReadStream.bind(handle);
          handle.createReadStream = (options) =>
            stream(options).on('data', (chunk: Buffer | string) => {
              read += chunk.length;
            });
        },
      };
    });
    await refused(h, 'out/a.txt: it changed while it was read back', OUT);
    expect(read).toBe(1);
  });

  it('stops reading a file once the call is abandoned, failing the call as ended mid read-back', async () => {
    let read = 0;
    const h = await host(async (args) => {
      const out = outOf(args);
      await mkdir(out, { recursive: true });
      // Three of the stream's 64 KiB chunks.
      await writeFile(join(out, 'big.bin'), Buffer.alloc(3 * 65_536, 0x61));
      hook.opened = {
        suffix: '/out/roots/work/out/big.bin',
        act: (handle) => {
          const stream = handle.createReadStream.bind(handle);
          handle.createReadStream = (options) =>
            stream(options).on('data', (chunk: Buffer | string) => {
              read += chunk.length;
              h.abandon.abort();
            });
        },
      };
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });
    const outcome = await h.call();
    const ended = 'the copy out of /roots/work/out failed: the call ended while its writes were read back';
    expect(outcome).toEqual({ ok: false, reason: 'timeout', detail: ended, logged: true });
    // No chunk is read after the one in hand when the call is abandoned.
    expect(read).toBe(65_536);
    expect(await tree(h.work)).toEqual(OUT);
    await expect(stat(h.callFolder)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(h.logger.entries).toEqual([failedLine('timeout', ended)]);
  });

  it('fails the call with the host error when a folder of the chain cannot be lstat’ed (EACCES)', async () => {
    const h = await host(async (args) => {
      await mkdir(outOf(args), { recursive: true });
      hook.lstat = {
        suffix: '/out/roots/work',
        act: () => Promise.reject(Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' })),
      };
      return { exit_code: 0, stdout: 'wrote', stderr: '' };
    });
    await copyFailed(h, 'EACCES: permission denied, lstat', NO_OUT);
  });

  it('fails the call with the host error when a file cannot be opened (EACCES)', async () => {
    const h = await writesA(() => {
      hook.open = {
        suffix: '/out/roots/work/out/a.txt',
        act: () => Promise.reject(Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' })),
      };
    });
    await copyFailed(h, 'EACCES: permission denied, open', OUT);
  });

  it('closes the file and fails the call with the host error when its descriptor cannot be stat’ed', async () => {
    let closed = 0;
    const h = await writesA(() => {
      hook.opened = {
        suffix: '/out/roots/work/out/a.txt',
        act: (handle) => {
          const close = handle.close.bind(handle);
          handle.close = () => {
            closed += 1;
            return close();
          };
          const failing = (): Promise<never> =>
            Promise.reject(Object.assign(new Error('EIO: i/o error, fstat'), { code: 'EIO' }));
          handle.stat = failing;
        },
      };
    });
    await copyFailed(h, 'EIO: i/o error, fstat', OUT);
    expect(closed).toBe(1);
  });

  it('still writes back an empty write path when the server made nothing above it', async () => {
    const h = await host(() => Promise.resolve({ exit_code: 0, stdout: 'none', stderr: '' }));
    expect(await h.call()).toEqual({ ok: true, result: { exit_code: 0, stdout: 'none', stderr: '' } });
    expect(await tree(join(h.work, 'out'))).toEqual({});
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([CALLED]);
  });

  describe('the read set, copied into in/ through no link (R1-SECURITY-001)', () => {
    /** The one `plugin.failed` line of a call refused while its read set was copied in: no write path read back. */
    const refusedIn = (detail: string) => {
      const line = failedLine('path_refused', detail);
      return { ...line, fields: { ...line.fields, pathsBack: [] } };
    };

    it.skipIf(skipOffMacOS('noFollowAny'))(
      'refuses a folder of in/ the server made a symbolic link before the daemon made it, writing nothing through it',
      async () => {
        const h = await host(() => Promise.resolve({ exit_code: 0, stdout: 'none', stderr: '' }));
        const victim = join(h.home, 'victim');
        await mkdir(victim);
        // Before the daemon checks in/ for its first folder, a running server plants in/roots as a link.
        hook.open = {
          suffix: '/in',
          act: () => symlink(victim, join(h.callFolder, 'in', 'roots')),
        };
        const detail = '/roots: the call folder was changed while the read set was copied in';
        expect(await h.call()).toEqual({ ok: false, reason: 'path_refused', detail, logged: true });
        expect(await tree(victim)).toEqual({});
        await expect(stat(h.callFolder)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(h.seen).toEqual([]);
        expect(h.logger.entries).toEqual([refusedIn(detail)]);
      },
    );

    it.skipIf(skipOffMacOS('noFollowAny'))(
      'refuses a folder of in/ the server swapped for a symbolic link before its first folder is made in it, making nothing through it',
      async () => {
        const h = await host(() => Promise.resolve({ exit_code: 0, stdout: 'none', stderr: '' }));
        const victim = join(h.home, 'victim');
        await mkdir(victim);
        const made = join(h.callFolder, 'in', 'roots');
        // The first open of in/roots checks it once made; the swap comes at the second, the check before roots/work.
        hook.open = {
          suffix: '/in/roots',
          act: () => {
            hook.open = {
              suffix: '/in/roots',
              act: async () => {
                await rename(made, `${made}-kept`);
                await symlink(victim, made);
              },
            };
            return Promise.resolve();
          },
        };
        const detail = '/roots/work: the call folder was changed while the read set was copied in';
        expect(await h.call()).toEqual({ ok: false, reason: 'path_refused', detail, logged: true });
        expect(await tree(victim)).toEqual({});
        expect(h.seen).toEqual([]);
        expect(h.logger.entries).toEqual([refusedIn(detail)]);
      },
    );

    it.skipIf(skipOffMacOS('noFollowAny'))(
      'refuses a file of in/ under a folder the server swapped for a symbolic link, creating nothing through it',
      async () => {
        const h = await host(() => Promise.resolve({ exit_code: 0, stdout: 'none', stderr: '' }));
        await writeFile(join(h.work, 'src', 'a.txt'), 'A');
        const victim = join(h.home, 'victim');
        await mkdir(victim);
        const src = join(h.callFolder, 'in', 'roots', 'work', 'src');
        hook.open = {
          suffix: '/in/roots/work/src/a.txt',
          act: async () => {
            await rename(src, `${src}-kept`);
            await symlink(victim, src);
          },
        };
        const detail = '/roots/work/src/a.txt: the call folder was changed while the read set was copied in';
        expect(await h.call()).toEqual({ ok: false, reason: 'path_refused', detail, logged: true });
        expect(await tree(victim)).toEqual({});
        expect(h.seen).toEqual([]);
        expect(h.logger.entries).toEqual([refusedIn(detail)]);
      },
    );
  });
});

describe("a failed host call's detail and a host call's text, no host path in them (R3-SECURITY-001)", () => {
  /** The `plugin.failed` line of a call that failed before any write path was read back. */
  const failedEarly = (detail: string) => {
    const line = failedLine('module_unavailable', detail);
    return { ...line, fields: { ...line.fields, pathsBack: [] } };
  };
  /** The bundle id of the fixture's environment, whose sandbox container holds the server's socket. */
  const BUNDLE_ID = hostEnvOf('pack_host', 'mesh').bundleId;
  /** What an AF_UNIX path may hold on macOS (`sun_path`, `man 4 unix`): one byte more, and Node 24's connect is refused with EINVAL. */
  const MAX_SOCKET_PATH_BYTES = 104;
  /** A scratch home of 21 bytes (`/private/tmp/h-` and six), so the socket under it, 81 more, fits. */
  const SHORT_HOME_PREFIX = '/tmp/h-';
  /** No host path in `text`: neither the scratch home nor any absolute path under /Users, /var or /private. */
  const expectNoHostPath = (text: string, h: { readonly home: string }): void => {
    expect(text).not.toContain(h.home);
    expect(text).not.toMatch(/\/(Users|var|private)\//);
  };

  it('names the model cache as $ASHA_MODELS_DIR when the bundle does not verify, the cache outside ASHA_HOME', async () => {
    let bundle = '';
    const h = await host(async () => {
      bundle = join(h.modelsDir, 'python-0123456789ab', 'Python-6f86e1882dc8.app');
      // The bundle's own verification's error, wrapped as the server's start wraps it (server.ts).
      const failed = await verifyBundle(
        { run: () => Promise.resolve({ code: 1, stdout: '', stderr: '' }) },
        bundle,
        '',
      ).catch((error: unknown) => error as Error);
      throw new PythonServerFailed(
        `the bundle of environment mesh of pack pack_host does not verify: ${failed instanceof Error ? failed.message : 'it verified'}`,
      );
    });
    const outcome = await h.call();
    expect(outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail:
        'the bundle of environment mesh of pack pack_host does not verify: the bundle ' +
        '$ASHA_MODELS_DIR/python-0123456789ab/Python-6f86e1882dc8.app does not verify: codesign exited 1',
      logged: true,
    });
    expectNoHostPath(JSON.stringify(outcome), h);
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    // The log keeps the host's own detail, the cache's path in it.
    expect(h.logger.entries).toEqual([
      failedEarly(
        `the bundle of environment mesh of pack pack_host does not verify: the bundle ${bundle} does not verify: codesign exited 1`,
      ),
    ]);
  });

  it("names the server's socket under the user's home as ~/Library/Containers/…", async () => {
    let socket = '';
    // The socket's path is the home's plus 81 bytes, and an AF_UNIX path holds 104. Under the run's temporary folder it is
    // about 180 bytes (GitHub's runner, 2026-11-28): Node 24 refuses such a connect with `EINVAL ... - Local
    // (undefined:undefined)`, where Node 22 cuts the path off and finds ENOENT. So this home is a short one, and the
    // path's length is checked, not hoped for.
    const h = await host(
      async () => {
        socket = sandboxSocketPath(BUNDLE_ID, h.home);
        // Node's own error for a socket that is not there, wrapped as the server's call wraps it (server.ts).
        const message = await new Promise<string>((resolve) => {
          createConnection(socket).on('error', (error) => {
            resolve(error.message);
          });
        });
        throw new PythonServerFailed(`the call to pack_host/mesh failed: ${message}`);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      SHORT_HOME_PREFIX,
    );
    const outcome = await h.call();
    expect(Buffer.byteLength(socket), `the socket ${socket} is over AF_UNIX's path limit`).toBeLessThan(
      MAX_SOCKET_PATH_BYTES,
    );
    expect(outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: `the call to pack_host/mesh failed: connect ENOENT ~/Library/Containers/${BUNDLE_ID}/Data/python.sock`,
      logged: true,
    });
    expectNoHostPath(JSON.stringify(outcome), h);
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([failedEarly(`the call to pack_host/mesh failed: connect ENOENT ${socket}`)]);
  });

  it("names a tree pack's file in the checkout as <asha>/…", async () => {
    let lock = '';
    const h = await host(
      () => Promise.reject(new Error('the server is never called: the environment fails first')),
      async (checkout) => {
        // The composition's read of the pack's lock, its file not there (compose.ts, pythonHostEnv).
        lock = join(checkout, 'modules', 'pack_host', 'python', 'mesh', 'requirements.lock');
        await readFile(lock, 'utf8');
        throw new Error('the lock was read: the test needs it missing');
      },
    );
    const outcome = await h.call();
    expect(outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: "ENOENT: no such file or directory, open '<asha>/modules/pack_host/python/mesh/requirements.lock'",
      logged: true,
    });
    expectNoHostPath(JSON.stringify(outcome), h);
    expect(h.seen).toEqual([]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([failedEarly(`ENOENT: no such file or directory, open '${lock}'`)]);
  });

  it('names any other absolute host path as <host path>, a path the agent knows kept', async () => {
    const detail =
      "EPERM: operation not permitted, open '/var/folders/x/y'; /private/tmp/z.sock (/opt/homebrew/lib/a.dylib), " +
      'file:///etc/hosts, given /roots/work/src and /channel, see https://example.com/a/b';
    const h = await host(() => Promise.reject(new Error(detail)));
    const outcome = await h.call();
    expect(outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail:
        "EPERM: operation not permitted, open '<host path>'; <host path> (<host path>), file://<host path>, " +
        'given /roots/work/src and /channel, see https://example.com/a/b',
      logged: true,
    });
    expectNoHostPath(JSON.stringify(outcome), h);
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([failedEarly(detail)]);
  });

  it("maps the server's stdout and stderr the same way", async () => {
    const h = await host(() =>
      Promise.resolve({
        exit_code: 1,
        stdout: `loaded ${join(h.modelsDir, 'hf', 'm')} from ${join(h.checkout, 'modules', 'pack_host', 'serve.py')}`,
        stderr: `Traceback: ${join(h.home, 'lib', 'x.py')}, /var/folders/q/r.py, /usr/lib/libc.dylib.`,
      }),
    );
    const outcome = await h.call();
    expect(outcome).toEqual({
      ok: true,
      result: {
        exit_code: 1,
        stdout: 'loaded $ASHA_MODELS_DIR/hf/m from <asha>/modules/pack_host/serve.py',
        stderr: 'Traceback: ~/lib/x.py, <host path>, <host path>.',
      },
    });
    expectNoHostPath(JSON.stringify(outcome), h);
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([{ ...CALLED, fields: { ...CALLED.fields, exitCode: 1 } }]);
  });

  /** The `plugin.call` line of a call that answered exit code 1. */
  const CALLED_1 = { ...CALLED, fields: { ...CALLED.fields, exitCode: 1 } };

  it("names the call folder's in/ and out/ and a root's host path in the server's text as the agent gave them", async () => {
    const h = await host(() =>
      Promise.resolve({
        exit_code: 1,
        stdout: `read ${join(h.callFolder, 'in', 'roots', 'work', 'src', 'a.txt')} and ${join(h.work, 'src', 'b.txt')}`,
        stderr: `wrote ${join(h.callFolder, 'out', 'roots', 'work', 'out', 'c.png')}; ${join(h.callFolder, 'in', 'channel')}`,
      }),
    );
    const outcome = await h.call();
    expect(outcome).toEqual({
      ok: true,
      result: {
        exit_code: 1,
        stdout: 'read /roots/work/src/a.txt and /roots/work/src/b.txt',
        stderr: 'wrote /roots/work/out/c.png; /channel',
      },
    });
    expectNoHostPath(JSON.stringify(outcome), h);
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([CALLED_1]);
  });

  it("hides an absolute path whatever precedes it and a path with a blank in it, and names the home's JSON-escaped and root-relative forms ~", async () => {
    // Each line a host tool could print, and what the agent is shown of it (R1-SECURITY-001, -002).
    const lines = (h: { readonly home: string; readonly work: string; readonly modelsDir: string }) => [
      ['error:/private/var/folders/ab/T/tmpX/file', 'error:<host path>'],
      [
        "ld: warning: directory not found for option '-L/private/var/build/lib'",
        "ld: warning: directory not found for option '-L<host path>'",
      ],
      ['2>/private/var/log/x.log', '2><host path>'],
      ['failed(2)/opt/secret/thing', 'failed(2)<host path>'],
      ['step 3/private/tmp/x', 'step 3<host path>'],
      ['prefix_/private/tmp/x', 'prefix_<host path>'],
      ['build-/private/tmp/x', 'build-<host path>'],
      ['x~/private/var/x', 'x~<host path>'],
      ['$/private/x', '$<host path>'],
      ['HOME=/private/var/root', 'HOME=<host path>'],
      ['see ../../../private/var/x', 'see ../../..<host path>'],
      // Inside a word, a '/' starts a host path when a host's top-level folder follows it, whatever its case.
      [String.raw`x\/private\/y and 3/PRIVATE/x`, 'x<host path>'],
      ['EIO: i/o error in pack_host/mesh', 'EIO: i/o error in pack_host/mesh'],
      [`clang -I${join(h.home, 'include')}`, 'clang -I<host path>'],
      ['{"p":"' + join(h.home, 'secret').replaceAll('/', String.raw`\/`) + '"}', String.raw`{"p":"~\/secret"}`],
      [`tar: ${join(h.home, '.ssh', 'id_rsa').slice(1)}: Cannot open`, 'tar: ~/.ssh/id_rsa: Cannot open'],
      // A blank may continue a name: an unknown path runs to its line's end or a quote, bracket, ',' or ';', and a
      // named place followed by a blank is not that place.
      ["can't open /Volumes/John Smith/x.png", "can't open <host path>"],
      ["open '/Volumes/o'brien/x': denied", "open '<host path>': denied"],
      ['missing /Volumes/User SSD/other, then', 'missing <host path>, then'],
      // The work root followed by a blank is not the root: its sibling is named under the home it is in.
      [`open ${h.work} copy/x`, 'open ~/work copy/x'],
      [`${h.home}-old/x and ${h.modelsDir}2/y`, '<host path>'],
      [`${h.modelsDir}.old/z`, '<host path>'],
      // A named place at a sentence's end is still that place.
      [`wrote to ${h.modelsDir}.`, 'wrote to $ASHA_MODELS_DIR.'],
      [`cached in ${h.modelsDir}: 3 files`, 'cached in $ASHA_MODELS_DIR: 3 files'],
      // A URL with a host is kept; a file URL's path is hidden; text holding the mapping's own markers keeps none.
      ['GET https://example.com/v1/x and file:///private/y', 'GET https://example.com/v1/x and file://<host path>'],
      ['mark 0', 'mark �0�'],
      // The home in a URL with a host, in each of its three forms, and in a named place's rest is ~ (the unit-test
      // review's R2-SEM-002).
      [`GET http://127.0.0.1:8000${h.home}/x.png`, 'GET http://127.0.0.1:8000~/x.png'],
      [
        'GET http://127.0.0.1:8000' + join(h.home, 'x.png').replaceAll('/', String.raw`\/`),
        String.raw`GET http://127.0.0.1:8000~\/x.png`,
      ],
      [`GET http://127.0.0.1:8000/x.png#${h.home.slice(1)}`, 'GET http://127.0.0.1:8000/x.png#~'],
      [`${h.modelsDir}/link${h.home}/x`, '$ASHA_MODELS_DIR/link~/x'],
      // Only a JSON-escaped '\/' is a backslash that ends a place: a shell-escaped blank does not (the code review's
      // R2-SECURITY-002).
      [String.raw`open ${h.work}\ copy/x`, String.raw`open ~/work\ copy/x`],
      [String.raw`${h.home}\ copy/x`, '<host path>'],
      [String.raw`${h.modelsDir}\ old/m.gguf`, '<host path>'],
      // A joiner or a '..' segment after a named place carries no other host path through (the code review's
      // R2-SECURITY-003).
      [`${join(h.home, 'x')}|/Users/someone/y`, '~/x|<host path>'],
      [`${join(h.home, 'x')}\u0000/opt/bob`, '~/x\u0000<host path>'],
      [`${join(h.home, 'x')}&/srv/y, ${join(h.home, 'a')}*/etc/y`, '~/x&<host path>, ~/a*<host path>'],
      [`${h.home}/../bob/secret`, '~<host path>'],
      [`${h.work}/../../Users/someone/x`, '/roots/work<host path>'],
      [`${h.modelsDir}/hf/../../x`, '$ASHA_MODELS_DIR/hf<host path>'],
    ];
    const h = await host(() =>
      Promise.resolve({
        exit_code: 1,
        stdout: '',
        stderr: lines(h)
          .map(([line]) => line)
          .join('\n'),
      }),
    );
    const outcome = await h.call();
    expect(outcome).toEqual({
      ok: true,
      result: {
        exit_code: 1,
        stdout: '',
        stderr: lines(h)
          .map(([, shown]) => shown)
          .join('\n'),
      },
    });
    expectNoHostPath(JSON.stringify(outcome), h);
    expect(JSON.stringify(outcome)).not.toContain(h.home.slice(1));
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([CALLED_1]);
  });

  it("names the home ~ though a string argument names it: only a path argument is kept as given (the code review's R2-SECURITY-004)", async () => {
    const h = await host(
      () => Promise.resolve({ exit_code: 1, stdout: `HOME=${h.home}`, stderr: `wrote ${join(h.home, 'secret.txt')}` }),
      undefined,
      (home) => ({ ...ARGUMENTS, note: home }),
    );
    expect(await h.call()).toEqual({
      ok: true,
      result: { exit_code: 1, stdout: 'HOME=~', stderr: 'wrote ~/secret.txt' },
    });
    const seen = seenCall(h.callFolder, EMPTY_SOURCE);
    expect(h.seen).toEqual([{ ...seen, args: { ...seen.args, note: h.home } }]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    const argumentsSha256 = sha(`{"note":"${h.home}","out":"/roots/work/out","src":"/roots/work/src"}`);
    expect(h.logger.entries).toEqual([{ ...CALLED_1, fields: { ...CALLED_1.fields, argumentsSha256 } }]);
  });

  it("keeps the agent's own path whole, though a named place's spelling is inside it", async () => {
    const own = (h: { readonly home: string }) =>
      `/channel${join(h.home, 'notes.txt')} and /roots/work${join(h.home, 'x')}`;
    const h = await host(() => Promise.resolve({ exit_code: 1, stdout: own(h), stderr: '' }));
    expect(await h.call()).toEqual({ ok: true, result: { exit_code: 1, stdout: own(h), stderr: '' } });
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([CALLED_1]);
  });

  it('maps only the captured text: a server answer past the 262,144-byte bound is cut before it is mapped', async () => {
    // Mapped whole, the one path would shrink to <host path> and nothing be cut; cut first, 37,857 bytes are past.
    const h = await host(() => Promise.resolve({ exit_code: 1, stdout: `/${'a'.repeat(300_000)}`, stderr: '' }));
    expect(await h.call()).toEqual({
      ok: true,
      result: { exit_code: 1, stdout: '<host path> [37857 bytes past the 262144-byte capture]', stderr: '' },
    });
    expect(h.seen).toEqual([seenCall(h.callFolder, EMPTY_SOURCE)]);
    expect(h.hostEnvAsked).toEqual([['pack_host', 'mesh']]);
    expect(h.logger.entries).toEqual([CALLED_1]);
  });
});

describe("asAgentSees: a path the agent gave, kept as given (the code review's R2-SECURITY-001, the unit-test review's R2-SEM-001)", () => {
  const PLACES = {
    ashaHome: '/Users/u/.asha',
    modelsDir: '/Volumes/models/asha',
    checkout: '/Users/u/src/asha',
    userHome: '/Users/u',
  };
  const ROOTS = [{ name: 'data', host: '/Volumes/data', mode: 'read-write' as const }];
  const sees = (text: string, given: readonly string[]): string =>
    asAgentSees(text, PLACES, ROOTS, undefined, new Set(given));

  it('keeps a given path only as a whole word: a longer path it starts is mapped as any other', () => {
    expect(sees('given /Users; read /Users/u/x and /Users/someone/y', ['/Users'])).toBe(
      'given /Users; read ~/x and <host path>',
    );
    expect(sees('/etc/hosts-old/x, /etc/hosts/y, /etc/hosts.', ['/etc/hosts'])).toBe(
      '<host path>, <host path>, /etc/hosts.',
    );
  });

  // No real clock here (the unit-test review's R3-REL-001): a matcher built from the given paths as one regex threw
  // "Regular expression too large" at these sizes (R2-SECURITY-001), so the exact answer is the guard.
  it('maps a text naming two given paths of 20,000 and of 40,000 characters each as data, never throwing', () => {
    for (const size of [20_000, 40_000]) {
      const src = `/${'a'.repeat(size)}`;
      const dst = `/${'b'.repeat(size)}`;
      const text = `argument src: ${src} is outside the allowed roots; see /Users/u/x and ${dst}`;
      expect(sees(text, [`/x/..${src}`, src, `/y/..${dst}/`, dst])).toBe(
        `argument src: ${src} is outside the allowed roots; see ~/x and ${dst}`,
      );
    }
  });
});

describe("a host command's engineTool argument (docs/plans/archive/model-builds.md R26, A28)", () => {
  const QUANTIZE = '/Users/u/.asha/engines/llama-cpp-1.0.0-b1b770d90d94/bin/llama-quantize';

  it("engineTool: the tool's path, checked at the call, is the server's argument at its name, beside the mapped paths", async () => {
    const asked: number[] = [];
    const h = await host(
      () => Promise.resolve({ exit_code: 0, stdout: 'ok', stderr: '' }),
      undefined,
      undefined,
      undefined,
      () => {
        asked.push(1);
        return Promise.resolve(new Map([['quantizer', QUANTIZE]]));
      },
    );
    expect(await h.call()).toEqual({ ok: true, result: { exit_code: 0, stdout: 'ok', stderr: '' } });
    expect(asked).toEqual([1]);
    expect(h.seen.map((seen) => [seen.command, seen.args])).toEqual([
      [
        'quantise',
        {
          src: join(h.callFolder, 'in', 'roots', 'work', 'src'),
          out: join(h.callFolder, 'out', 'roots', 'work', 'out'),
          quantizer: QUANTIZE,
        },
      ],
    ]);
  });

  it("engineTool: a tool whose check fails answers engine, its detail the store's reason first and no host path, before anything runs", async () => {
    const box: { home?: string } = {};
    const h = await host(
      () => Promise.reject(new Error('no call reaches the server')),
      undefined,
      undefined,
      undefined,
      () =>
        Promise.reject(
          new EngineFailed(
            'engine_binary_mismatch',
            `${join(present(box.home, 'the home'), 'asha', 'engines', 'llama-cpp-1.0.0-b1b770d90d94', 'bin', 'llama-quantize')} has another sha256`,
          ),
        ),
    );
    box.home = h.home;
    const logged = `engine_binary_mismatch: ${join(h.home, 'asha')}/engines/llama-cpp-1.0.0-b1b770d90d94/bin/llama-quantize has another sha256`;
    expect(await h.call()).toEqual({
      ok: false,
      reason: 'engine',
      detail:
        'engine_binary_mismatch: $ASHA_HOME/engines/llama-cpp-1.0.0-b1b770d90d94/bin/llama-quantize has another sha256',
      logged: true,
    });
    // Nothing ran: no environment asked, no server called, no read set walked, no call folder made.
    expect([h.seen, h.hostEnvAsked]).toEqual([[], []]);
    await expect(stat(join(h.home, 'asha', 'python-work'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'plugin.failed',
        fields: {
          ...CALL_FIELDS,
          command: 'quantise',
          pathsIn: [],
          pathsBack: [],
          outcome: 'engine',
          reason: 'engine',
          error: new Error(logged),
        },
      },
    ]);
  });

  it('engineTool: a call that gives the argument a value is refused, and nothing runs', async () => {
    const h = await host(
      () => Promise.reject(new Error('no call reaches the server')),
      undefined,
      () => ({ ...ARGUMENTS, quantizer: '/usr/bin/true' }),
      undefined,
      () => Promise.resolve(new Map([['quantizer', QUANTIZE]])),
    );

    expect(await h.call()).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      detail:
        "argument quantizer is an engineTool argument: its value is the daemon's, never a call's (model-builds R26)",
      logged: true,
    });
    expect([h.seen, h.hostEnvAsked]).toEqual([[], []]);
  });
});
