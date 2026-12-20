// The module commands (docs/plans/archive/extension-modules.md R4, R7, R24, R36; A4, A31, A36): install and uninstall only
// while no daemon of the home answers, holding daemon.lock, with the summary and the confirmation; the image built
// at install; `--set-secret` from standard input alone, into a 0600 file in a 0700 directory, never over HTTP, under
// secrets.lock.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXIT, runCli, type CliContext } from '../../src/cli/commands.js';
import { acquirePidLock, LockHeld } from '../../src/daemon/process/pid-lock.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { ManifestInvalid } from '../../src/shared/modules.js';
import { ContainerRuntimeError, type VmAllocations } from '../../src/daemon/container-runtime/index.js';
import { installedEnvDigest } from '../../src/daemon/python/env-image.js';
import { FakeRuntime, fakeVmAllocations, fixtureRoot as daemonFixtureRoot } from '../helpers/daemon-fakes.js';
import { FakeFetch, NOT_INTERACTIVE, NO_PORTAL, RecordingLogger, hangUntilAborted, json } from '../helpers/fakes.js';
import { STDIN_RELEASED, terminalStdin } from '../helpers/terminal-stdin.js';
import {
  LADDERED_HOST_PACK,
  PLUGIN_DOCKERFILE,
  cloudToolManifest,
  fixtureSecret,
  pluginManifest,
  sha256,
  storeSecrets,
  toolModuleManifest,
  writeLadderedHostPack,
  writeModuleDir,
} from '../helpers/modules.js';

/** The install command the loader names for a module the tree ships (host-pack-auto-install R5). */
const TREE_COMMAND = (id: string): string => `asha --install-module path=modules/${id} --yes`;
/** No module ships in the tree: every installed manifest that fails, fails the start. */
const NO_TREE: ReadonlySet<string> = new Set();
const CREDENTIAL = 'c'.repeat(64);
const health = {
  ok: true,
  pid: 222,
  version: '9.9.9',
  build: 'cli-build-01',
  startedAt: '2026-10-01T00:00:00.000Z',
  agents: [],
};
const LOCK = '{"lockfileVersion":3,"packages":{"":{}}}\n';
const ENTRY = 'export async function call() { return { ok: true, result: 1 }; }\n';

/** R4's line for a command refused beside a running daemon, as the plan gives it. */
const STOP_FIRST = '✗ a daemon is running for this home; stop it first: asha --stop\n';
/** The authorization every request to the fixture daemon carries: daemon.json's credential. */
const BEARER = { authorization: `Bearer ${CREDENTIAL}` };
/** The health check each command makes of the fixture daemon, with daemon.json's credential. */
const HEALTH = { method: 'GET', url: 'http://127.0.0.1:5555/v1/health', headers: BEARER, body: undefined };

/** The summary --install-module and --uninstall-module print of toolModuleManifest(). */
const TOOL_SUMMARY =
  'module fixture_tool 1.0.0 (ToolModule)\n  hosts:   none (it reaches no network)\n  secrets: none\n  cost:    free\n  tool fixture_tool/lookup [no class], at most 5000 ms:\n    Look a word up.\n    - word: The word\n';
/** The summary they print of cloudToolManifest(). */
const SEARCH_SUMMARY =
  'module fixture_search 1.0.0 (ToolModule)\n  hosts:   api.search.example\n  secrets: SEARCH_KEY\n  cost:    free\n  tool fixture_search/search [untrusted-input, egress], at most 5000 ms:\n    Look a word up.\n    - word: The word\n';
/** The log line an install of toolModuleManifest() writes. */
const TOOL_INSTALLED = {
  level: 'info',
  event: 'module.installed',
  fields: { module: 'fixture_tool', version: '1.0.0', kind: 'ToolModule' },
};

/** A repo root with what a module image is staged from: the module base's Dockerfile and the compiled runtime. */
async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'asha-root-'));
  await mkdir(join(root, 'harness-images', 'module-base'), { recursive: true });
  await writeFile(join(root, 'harness-images', 'module-base', 'Dockerfile'), 'FROM scratch\n');
  await mkdir(join(root, 'dist', 'src', 'module-runtime'), { recursive: true });
  await writeFile(join(root, 'dist', 'src', 'module-runtime', 'main.js'), '// runtime\n');
  return root;
}

/**
 * A context's test-only fields: standard input's lines and whether it is a terminal; whether a fake daemon answers; and
 * whether the command may ask for the container runtime — an install alone builds an image, so only a context made
 * with `installs` gives the FakeRuntime, and any other context's `dependencies` throws: every other command is seen to
 * ask for no container runtime at all, which a check of the runtime's calls after it could only show for the calls the
 * fake records.
 */
type ContextOverride = Partial<CliContext> & {
  lines?: string[];
  inputTerminal?: boolean;
  daemonAnswers?: boolean;
  installs?: boolean;
};

/** `over` minus its four test-only fields, for the final `...rest` spread onto `ctx`. */
function withoutTestFields(over: ContextOverride): Partial<CliContext> {
  const rest: ContextOverride = { ...over };
  delete rest.lines;
  delete rest.inputTerminal;
  delete rest.daemonAnswers;
  delete rest.installs;
  return rest;
}

/** When the test home was marked new (asha-vm R11): its vm-moved.json, as every command's ensureHome left it. */
const MARKED_AT = new Date('2026-11-26T18:00:00.000Z');
/** The marker's entry in {@link tree}: a home any asha command has made or first written holds it. */
const MARKER = { 'vm-moved.json': sha256(`${JSON.stringify({ profile: null, at: MARKED_AT.toISOString() })}\n`) };

async function context(over: ContextOverride = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-m-'));
  // Marked new, as the first asha command in it marks a home (asha-vm R11), on a fixed clock: trees compare exactly.
  await ensureHome(harnessPaths({ ASHA_HOME: home }), () => MARKED_AT);
  const out: string[] = [];
  const err: string[] = [];
  const logger = new RecordingLogger();
  const runtime = new FakeRuntime();
  const fetches = new FakeFetch((url) => {
    if (over.daemonAnswers === true && url.endsWith('/v1/health')) return json(200, health);
    throw new TypeError('connect ECONNREFUSED');
  });
  const lines = over.lines ?? [];
  const rest = withoutTestFields(over);
  const ctx: CliContext = {
    env: { ASHA_HOME: home },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: fetches.fetch,
    root: await fixtureRoot(),
    version: '9.9.9',
    build: 'cli-build-01',
    pid: 111,
    startDaemon: () => Promise.reject(new Error('startDaemon not expected')),
    createLogger: () => logger,
    dependencies: () => {
      if (over.installs !== true) throw new Error('the container runtime asked for by a command that installs nothing');
      // A model download is no install's of these fixtures: the fetch a pack's models would be downloaded with refuses.
      return {
        runtime,
        fetch: () => Promise.reject(new Error('a model downloaded by an install that names none')),
      } as unknown as ReturnType<CliContext['dependencies']>;
    },
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => {
      throw new Error('exitWhenHeld not expected');
    },
    spawnServer: () => Promise.reject(new Error('spawnServer not expected')),
    kill: () => undefined,
    isAlive: (pid) => pid === 4242,
    // Nothing here sets ASHA_EXIT_WITH_PID, the one thing this answers (--server's, idle-shutdown R6).
    processRunning: () => {
      throw new Error('processRunning not expected');
    },
    // The real clock, which these bounds have always read.
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    // No process holds any pid a test names: a stopping lookup finds no asha daemon (debt-paydown R15).
    processCommand: () => Promise.resolve(null),
    timing: {
      serverStartMs: 200,
      serverStopMs: 200,
      streamIdleMs: 200,
      pollMs: 1,
      uploadAnswerMs: 260_000,
      downloadIdleMs: 30_000,
    },
    ...NOT_INTERACTIVE,
    ...NO_PORTAL,
    input: {
      lines: { [Symbol.asyncIterator]: () => lines[Symbol.iterator]() as unknown as AsyncIterator<string> },
      isTerminal: over.inputTerminal === true,
    },
    loginName: () => 'olga',
    cwd: () => home,
    homeDir: () => home,
    ...rest,
  };
  if (over.daemonAnswers === true) {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'daemon.json'), JSON.stringify({ pid: 222, port: 5555, credential: CREDENTIAL }));
  }
  return { ctx, home, out, err, logger, runtime, fetches };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every entry under `dir`, by its path relative to it: a folder as `<dir>`, a file as the sha256 of its bytes. Equal
 * before and after a command, the command wrote, changed and removed nothing there (A36's fs recorder).
 */
async function tree(dir: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    found[relative(dir, path)] = entry.isDirectory() ? '<dir>' : sha256(await readFile(path));
  }
  return found;
}

/**
 * The home's entries once `source` is installed as module `id` and nothing else is there: modules/, its folder, and
 * every file and folder of the source at its own path under it, each byte for byte (R4: the module's files, copied).
 */
async function installedHome(source: string, id: string): Promise<Record<string, string>> {
  const files = Object.entries(await tree(source)).map(([path, hash]): [string, string] => [
    join('modules', id, path),
    hash,
  ]);
  return { ...MARKER, modules: '<dir>', [join('modules', id)]: '<dir>', ...Object.fromEntries(files) };
}

/** Each request a fake daemon was sent: its method, URL, headers and JSON body. */
function sent(fetches: FakeFetch): unknown[] {
  const bodies = fetches.bodies();
  return fetches.requests.map((r, i) => ({
    method: r.init?.method ?? 'GET',
    url: r.url,
    headers: r.init?.headers,
    body: bodies[i],
  }));
}

/**
 * Standard input at a terminal whose one line is `answer`. Each time the command reads it, `probe` runs first and what
 * it saw is kept in `seen`: the home as it is while the command waits for its confirmation.
 */
function probingTerminal(
  answer: string,
  probe: () => Promise<unknown>,
): { readonly input: CliContext['input']; readonly seen: unknown[] } {
  const seen: unknown[] = [];
  let given = false;
  const next = async (): Promise<IteratorResult<string>> => {
    seen.push(await probe());
    if (given) return { done: true, value: undefined };
    given = true;
    return { done: false, value: answer };
  };
  return { seen, input: { isTerminal: true, lines: { [Symbol.asyncIterator]: () => ({ next }) } } };
}

/** What a daemon starting now meets at `home`'s daemon.lock: LockHeld naming its holder, or the lock (released again). */
async function daemonStartMeets(home: string): Promise<string> {
  try {
    const release = await acquirePidLock({
      file: join(home, 'daemon.lock'),
      pid: 999,
      isAlive: (p) => p === 111,
      logger: new RecordingLogger(),
    });
    await release();
    return 'taken';
  } catch (error) {
    if (error instanceof LockHeld) return `LockHeld ${String(error.holderPid)}`;
    throw error;
  }
}

/** The images an install built, by what names them: the repository, its labels and its build arguments. */
const builtImages = (runtime: FakeRuntime) =>
  runtime.images.map(({ repository, labels, buildArgs }) => ({ repository, labels, buildArgs }));

describe('--install-module (R4, R36; A4, A36)', () => {
  it('with a daemon answering, exits 1 with the "stop it first" line and writes nothing', async () => {
    const { ctx, home, out, err, logger, runtime, fetches } = await context({ daemonAnswers: true });
    const source = await writeModuleDir(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    const before = await tree(home);
    expect(await runCli(['--install-module', `path=${source}`, '--yes'], ctx)).toBe(EXIT.failed);
    expect({
      out,
      err,
      logged: logger.entries,
      calls: runtime.calls,
      images: runtime.images,
      requests: sent(fetches),
      home: await tree(home),
    }).toEqual({ out: [], err: [STOP_FIRST], logged: [], calls: [], images: [], requests: [HEALTH], home: before });
  });

  it('with none answering, holds daemon.lock, prints the summary, asks on a terminal, writing nothing before "yes", then installs and builds its image', async () => {
    const { ctx, home, out, err, logger, runtime, fetches } = await context({ installs: true });
    const source = await writeModuleDir(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    // At the confirmation: a daemon starting now fails LockHeld, and the home holds the lock alone.
    const terminal = probingTerminal('yes', async () => ({
      start: await daemonStartMeets(home),
      home: await tree(home),
    }));
    expect(await runCli(['--install-module', `path=${source}`], { ...ctx, input: terminal.input })).toBe(EXIT.ok);
    expect({
      seen: terminal.seen,
      out,
      err,
      logged: logger.entries,
      calls: runtime.calls,
      images: builtImages(runtime),
      requests: sent(fetches),
    }).toEqual({
      seen: [{ start: 'LockHeld 111', home: { ...MARKER, 'daemon.lock': sha256('111') } }],
      out: [TOOL_SUMMARY, 'installed fixture_tool 1.0.0\n'],
      err: ['Install this module? Type yes to install: '],
      logged: [TOOL_INSTALLED],
      calls: ['ensureRunning'],
      images: [
        { repository: 'asha-harness-module-base', labels: {}, buildArgs: undefined },
        { repository: 'asha-module-fixture_tool', labels: {}, buildArgs: undefined },
      ],
      requests: [],
    });
    // The module's every file, byte for byte, and nothing else: daemon.lock released and gone, and the images' staging
    // folder left empty (each image's staged context removed).
    expect(await tree(home)).toEqual({ ...(await installedHome(source, 'fixture_tool')), staging: '<dir>' });
  });

  it('a team pack whose environment image colima holds installs with no module image, no download and no build (3d-modeler R2 (c), R4)', async () => {
    const { ctx, home, out, err, logger, runtime, fetches } = await context({ installs: true });
    const lock = `manifold3d==3.5.4 \\\n  --hash=sha256:${'a'.repeat(64)}\n`;
    const licences = [
      {
        distribution: 'manifold3d',
        version: '3.5.4',
        licence: 'Apache-2.0',
        url: 'https://example.com/m',
        read: '2026-10-26',
      },
    ];
    const designer = {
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
    };
    const source = await writeModuleDir(
      {
        id: 'pack_test',
        kind: 'TeamPack',
        version: '0.1.0',
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-26' },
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
            description: 'Writes the spec.',
            classes: [],
            timeoutMs: 60_000,
            env: 'csg',
            prefix: ['python', '-I', '-B', '/opt/asha/checks/spec.py'],
            arguments: { build: { type: 'path', mode: 'write', description: 'The build folder.' } },
          },
        ],
      },
      {
        'team.json': JSON.stringify({
          id: 'pack_test',
          description: 'A test pack.',
          entry: 'designer',
          members: [{ name: 'designer', recipe: 'designer.json' }],
        }),
        'designer.json': JSON.stringify(designer),
        'python/csg/requirements.lock': lock,
        'python/csg/licences.json': JSON.stringify(licences),
        'checks/spec.py': 'x',
      },
    );
    // colima holds the environment's image already, so its download and build are skipped (R2 (c)).
    const asked: [string, string][] = [];
    runtime.imagePresent = (repository, digest) => {
      asked.push([repository, digest]);
      return Promise.resolve(true);
    };
    expect(await runCli(['--install-module', `path=${source}`, '--yes', '--verbose'], ctx)).toBe(EXIT.ok);
    const installed = join(home, 'modules', 'pack_test');
    // The environment's tag is its repository — which names its pack: another pack's `csg` is another repository —
    // and the digest of the installed environment: its lock, its wheels' hashes and checks/ (R5).
    const digest = await installedEnvDigest(installed, 'python/csg/requirements.lock');
    expect({
      asked,
      out,
      err,
      logged: logger.entries,
      // colima running, with the docker socket known, before the probe (cc0c1441: the first pack-env probe found the
      // CLI's path skipping it, and every pack install failed "the docker socket is unknown").
      calls: runtime.calls,
      // No asha-module-pack_test, and no module base under it: nothing would run them — a pack's launch acquires no
      // module container.
      images: builtImages(runtime),
      requests: sent(fetches),
    }).toEqual({
      asked: [['asha-env-pack_test-csg', digest]],
      out: [
        [
          'module pack_test 0.1.0 (TeamPack)',
          '  hosts:   none (it reaches no network)',
          '  secrets: none',
          '  cost:    local',
          '  team:    designer (qwen3-8b-q4_k_m)',
          '  python csg: container, python 3.14, python/csg/requirements.lock (no catalogue entry)',
          '  command pack_test/spec_write [no class] in csg, at most 60000 ms:',
          '    Writes the spec.',
          '  tool pack_test/spec_write [no class], at most 60000 ms:',
          '    Writes the spec.',
          '    - build: The build folder.',
          '',
        ].join('\n'),
        'installed pack_test 0.1.0\n',
      ],
      // --verbose's progress: the image found, so nothing downloaded or built (R2 (c)).
      err: ['› python csg: image found, nothing downloaded or built\n'],
      logged: [
        {
          level: 'info',
          event: 'module.image_found',
          fields: { module: 'pack_test', env: 'csg', tag: `asha-env-pack_test-csg:${digest.slice('sha256:'.length)}` },
        },
        {
          level: 'info',
          event: 'module.installed',
          fields: { module: 'pack_test', version: '0.1.0', kind: 'TeamPack' },
        },
      ],
      calls: ['ensureRunning'],
      images: [],
      requests: [],
    });
    // The pack's every file — team.json, its recipes, python/ and checks/ among them — byte for byte, and nothing else.
    expect(await tree(home)).toEqual(await installedHome(source, 'pack_test'));
    // The same files again are installed again, never "already installed": a pack's environment images are built only
    // here, so the command a launch names for a missing one must still build it (the short code review of 2026-12-01,
    // R1-DESIGN-001).
    out.length = 0;
    asked.length = 0;
    expect(await runCli(['--install-module', `path=${source}`, '--yes'], ctx)).toBe(EXIT.ok);
    expect({ last: out.at(-1), asked }).toEqual({
      last: 'upgraded pack_test 0.1.0\n',
      asked: [['asha-env-pack_test-csg', digest]],
    });
  });

  it('a typed answer other than "yes" installs nothing', async () => {
    for (const answer of ['y', 'YES', '']) {
      const stdin = recordingInput([answer, 'a line never read'], true);
      const { ctx, home, out, err, logger, runtime, fetches } = await context({ installs: true, input: stdin.input });
      const source = await writeModuleDir(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
      expect(await runCli(['--install-module', `path=${source}`], ctx)).toBe(EXIT.failed);
      expect({
        reads: stdin.calls,
        out,
        err,
        logged: logger.entries,
        calls: runtime.calls,
        images: runtime.images,
        requests: sent(fetches),
        home: await tree(home),
      }).toEqual({
        // The one line of the answer read, and no other; then the input closed, or its read would hold the process
        // open until the end of input (licence-agreement R6, 2026-11-04).
        reads: ['next', 'return'],
        out: [TOOL_SUMMARY],
        err: ['Install this module? Type yes to install: ', '✗ module fixture_tool was not installed: not confirmed\n'],
        logged: [],
        calls: [],
        images: [],
        requests: [],
        home: { ...MARKER },
      });
    }
  });

  it('with no terminal and no --yes, refuses and writes nothing', async () => {
    const { ctx, home, out, err, logger, runtime, fetches } = await context({ installs: true });
    const source = await writeModuleDir(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    expect(await runCli(['--install-module', `path=${source}`], ctx)).toBe(EXIT.failed);
    expect({
      out,
      err,
      logged: logger.entries,
      calls: runtime.calls,
      images: runtime.images,
      requests: sent(fetches),
      home: await tree(home),
    }).toEqual({
      out: [TOOL_SUMMARY],
      err: ['✗ not at a terminal: add --yes to confirm\n', '✗ module fixture_tool was not installed: not confirmed\n'],
      logged: [],
      calls: [],
      images: [],
      requests: [],
      home: { ...MARKER },
    });
  });

  it('with daemon.lock held by a live process, exits 1 naming its pid and writes nothing', async () => {
    const { ctx, home, out, err, logger, runtime, fetches } = await context();
    await writeFile(join(home, 'daemon.lock'), '4242');
    const source = await writeModuleDir(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    const before = await tree(home);
    expect(await runCli(['--install-module', `path=${source}`, '--yes'], ctx)).toBe(EXIT.failed);
    expect({
      out,
      err,
      logged: logger.entries,
      calls: runtime.calls,
      images: runtime.images,
      requests: sent(fetches),
      home: await tree(home),
    }).toEqual({
      out: [],
      err: [
        `✗ ${join(home, 'daemon.lock')} is held by live process 4242: a daemon is starting or another asha command holds this home; try again once it is done\n`,
      ],
      logged: [],
      calls: [],
      images: [],
      requests: [],
      home: before,
    });
  });
});

describe('--uninstall-module (R4, R36; A4, A36)', () => {
  /** A home holding fixture_search, installed, and its secret stored. */
  async function installedSearch(home: string): Promise<void> {
    await writeModuleDir(cloudToolManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK }, join(home, 'modules'));
    await storeSecrets(home, 'fixture_search', ['SEARCH_KEY']);
  }

  it('with a daemon answering, exits 1 with the "stop it first" line and removes nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context({ daemonAnswers: true });
    await installedSearch(home);
    const before = await tree(home);
    expect(await runCli(['--uninstall-module', 'id=fixture_search', '--yes'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      out: [],
      err: [STOP_FIRST],
      logged: [],
      requests: [HEALTH],
      home: before,
    });
  });

  it('with none answering, holds daemon.lock, prints the summary, asks on a terminal, removing nothing before "yes", then removes the module directory and its secrets', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    // Installed into this home, and a secret set, by the commands themselves.
    const install = await context({ installs: true });
    const source = await writeModuleDir(cloudToolManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    expect(
      await runCli(['--install-module', `path=${source}`, '--yes'], { ...install.ctx, env: { ASHA_HOME: home } }),
    ).toBe(EXIT.ok);
    const secret = await context({ lines: [fixtureSecret('SEARCH_KEY')] });
    expect(
      await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], {
        ...secret.ctx,
        env: { ASHA_HOME: home },
      }),
    ).toBe(EXIT.ok);
    expect(await exists(join(home, 'secrets', 'fixture_search.json'))).toBe(true);
    // Another module and its secret, which the uninstall must leave byte for byte.
    await writeModuleDir(
      cloudToolManifest({ id: 'fixture_other' }),
      { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
      join(home, 'modules'),
    );
    await storeSecrets(home, 'fixture_other', ['SEARCH_KEY']);
    const before = await tree(home);
    // At the confirmation: a daemon starting now fails LockHeld, and the home is as it was, the lock beside it.
    const terminal = probingTerminal('yes', async () => ({
      start: await daemonStartMeets(home),
      home: await tree(home),
    }));
    expect(await runCli(['--uninstall-module', 'id=fixture_search'], { ...ctx, input: terminal.input })).toBe(EXIT.ok);
    expect({ seen: terminal.seen, out, err, logged: logger.entries, requests: sent(fetches) }).toEqual({
      seen: [{ start: 'LockHeld 111', home: { ...before, 'daemon.lock': sha256('111') } }],
      out: [SEARCH_SUMMARY, '  its stored secrets, removed with it: SEARCH_KEY\n', 'uninstalled fixture_search\n'],
      err: ['Uninstall this module? Type yes to uninstall: '],
      logged: [{ level: 'info', event: 'module.uninstalled', fields: { module: 'fixture_search' } }],
      requests: [],
    });
    // The home as it was but for the module's folder and its secrets file, which went; daemon.lock released; the other
    // module and its secret untouched.
    const gone = (path: string) =>
      path === join('modules', 'fixture_search') ||
      path.startsWith(`${join('modules', 'fixture_search')}/`) ||
      path === join('secrets', 'fixture_search.json');
    const after = Object.fromEntries(Object.entries(before).filter(([path]) => !gone(path)));
    expect(Object.keys(before).filter(gone)).toHaveLength(5);
    expect(after).toMatchObject({
      [join('modules', 'fixture_other', 'module.json')]: expect.any(String) as string,
      [join('secrets', 'fixture_other.json')]: expect.any(String) as string,
    });
    expect(await tree(home)).toEqual(after);
  });

  it('on a terminal, a typed answer other than "yes" removes nothing', async () => {
    for (const answer of ['y', 'YES', '']) {
      const stdin = recordingInput([answer, 'a line never read'], true);
      const { ctx, home, out, err, logger, fetches } = await context({ input: stdin.input });
      await installedSearch(home);
      const before = await tree(home);
      expect(await runCli(['--uninstall-module', 'id=fixture_search'], ctx)).toBe(EXIT.failed);
      const seen = { out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) };
      expect({ reads: stdin.calls, ...seen }).toEqual({
        // The one line of the answer read, and no other; then the input closed, or its read would hold the process
        // open until the end of input (licence-agreement R6, 2026-11-04).
        reads: ['next', 'return'],
        out: [SEARCH_SUMMARY, '  its stored secrets, removed with it: SEARCH_KEY\n'],
        err: [
          'Uninstall this module? Type yes to uninstall: ',
          '✗ module fixture_search was not uninstalled: not confirmed\n',
        ],
        logged: [],
        requests: [],
        home: before,
      });
    }
  });

  // The class of the round-1 code review's R1-RELIABILITY-001 and -002 (2026-11-05): every question a command asks
  // releases its terminal's stdin, so asha exits after the answer. confirm asks the install's, the uninstall's and a
  // licence's question.
  it.each([
    ['yes', 'yes', EXIT.ok, 'uninstalled fixture_search\n', []],
    ['no', 'no', EXIT.failed, undefined, ['✗ module fixture_search was not uninstalled: not confirmed\n']],
    [
      'the end of input',
      undefined,
      EXIT.failed,
      undefined,
      ['✗ module fixture_search was not uninstalled: not confirmed\n'],
    ],
  ])('on a terminal, after %s, releases standard input, so asha can exit', async (_, typed, code, done, refused) => {
    const stdin = terminalStdin(typed);
    const { ctx, home, out, err } = await context({ input: stdin.input });
    await installedSearch(home);
    expect(await runCli(['--uninstall-module', 'id=fixture_search'], ctx)).toBe(code);
    expect({ out, err, stdin: stdin.left() }).toEqual({
      out: [
        SEARCH_SUMMARY,
        '  its stored secrets, removed with it: SEARCH_KEY\n',
        ...(done === undefined ? [] : [done]),
      ],
      err: ['Uninstall this module? Type yes to uninstall: ', ...refused],
      stdin: STDIN_RELEASED,
    });
  });

  it.each([
    [
      ['--uninstall-module', 'id=cloud', '--yes'],
      '✗ --uninstall-module id=cloud: "cloud" is reserved for the harness\'s own use (Cloud Connect\'s binding): no module may use it; asha --logout removes a binding\n',
    ],
    [
      ['--set-secret', 'module=cloud', 'name=HOST_TOKEN'],
      "✗ --set-secret module=cloud: \"cloud\" is reserved for the harness's own use (Cloud Connect's binding): no module may use it; asha --login stores a binding's key and token\n",
    ],
  ])('refuses %j: the id cloud is Cloud Connect’s, its secrets never overwritten or removed', async (argv, message) => {
    const { ctx, home, out, err, logger, fetches } = await context({ lines: ['host.token.forged.value'] });
    expect(await runCli(argv, ctx)).toBe(EXIT.usage);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      out: [],
      err: [message],
      logged: [],
      requests: [],
      home: { ...MARKER },
    });
  });

  it('refuses a module that is not installed, writing nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    expect(await runCli(['--uninstall-module', 'id=nothing_here', '--yes'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      out: [],
      err: ['✗ no module nothing_here is installed\n'],
      logged: [],
      requests: [],
      home: { ...MARKER },
    });
  });
});

// An installed module.json the CLI cannot read fails the command as ManifestInvalid, naming it with its escapes shown:
// JSON's excerpt of the file, and a manifest's key, were printed raw (the modules-install fix's leftovers: a security
// fix). Each expected message holds its escapes as text.
describe('an installed module.json the CLI cannot read, named with its escapes', () => {
  // Since the cleanup review's R2-DESIGN-025 such a module is removed (it failed ManifestInvalid, removing nothing).
  it("--uninstall-module shows JSON's excerpt of a module.json that does not parse, escaped, in place of its summary, and removes it", async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await mkdir(join(home, 'modules', 'fixture_tool'), { recursive: true });
    await writeFile(join(home, 'modules', 'fixture_tool', 'module.json'), '\u001b[2J');
    expect(await runCli(['--uninstall-module', 'id=fixture_tool', '--yes'], ctx)).toBe(EXIT.ok);
    // The module gone, and nothing left of it; the secrets directory the store's lock is taken in, empty.
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      requests: [],
      out: [
        'module fixture_tool (its module.json cannot be read, so only its id is shown)\n  why:     module fixture_tool: module.json: does not read as JSON (Unexpected token \'\\u001b\', "\\u001b[2J" is not valid JSON)\n',
        '  its stored secrets, removed with it: none\n',
        'uninstalled fixture_tool\n',
      ],
      err: [],
      logged: [{ level: 'info', event: 'module.uninstalled', fields: { module: 'fixture_tool' } }],
      home: { ...MARKER, modules: '<dir>', secrets: '<dir>' },
    });
  });

  it("--set-secret fails naming an installed manifest's key, escaped, and stores nothing", async () => {
    const { ctx, home, out, err, logger, fetches } = await context({ lines: [fixtureSecret('SEARCH_KEY')] });
    await writeModuleDir(
      cloudToolManifest({ 'x\u001b[2J': 1 }),
      { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
      join(home, 'modules'),
    );
    const before = await tree(home);
    const thrown = await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx).catch(
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(ManifestInvalid);
    expect((thrown as Error).message).toBe('module fixture_search: x\\u001b[2J: unknown field');
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      requests: [],
      out: [],
      err: [],
      logged: [],
      home: before,
    });
  });
});

describe('--set-secret (R7, R24, R36; A31, A36)', () => {
  async function installed(home: string): Promise<void> {
    const install = await context({ installs: true });
    const source = await writeModuleDir(cloudToolManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    expect(
      await runCli(['--install-module', `path=${source}`, '--yes'], { ...install.ctx, env: { ASHA_HOME: home } }),
    ).toBe(EXIT.ok);
  }

  it('refuses a value given as an argument, as a usage error, never printing it', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    expect(
      await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY', `value=${fixtureSecret('X')}`], ctx),
    ).toBe(EXIT.usage);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      out: [],
      err: [
        'a secret is never given as an argument, where a process listing or shell history would show it: pipe it on standard input\n',
      ],
      logged: [],
      requests: [],
      home: { ...MARKER },
    });
  });

  it('stores the value from standard input, printing only its name and length, logging nothing: the file 0600, its directory 0700, no HTTP request even with a daemon answering (R24, A31)', async () => {
    const value = fixtureSecret('SEARCH_KEY');
    // A daemon answers for this home, so a command that sent the value to it would find one to send to.
    const { ctx, home, out, err, logger, fetches } = await context({ lines: [value], daemonAnswers: true });
    await installed(home);
    expect(await readdir(home)).toContain('daemon.json');
    const before = await tree(home);
    expect(await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx)).toBe(EXIT.ok);
    expect({ out, err, logged: logger.entries, requests: sent(fetches) }).toEqual({
      out: [`stored fixture_search/SEARCH_KEY (${String(value.length)} characters)\n`],
      err: [],
      logged: [],
      requests: [],
    });
    // The home as it was, and the secrets folder holding the one file, byte for byte: no lock, no temp file left.
    expect(await tree(home)).toEqual({
      ...before,
      secrets: '<dir>',
      [join('secrets', 'fixture_search.json')]: sha256(`${JSON.stringify({ SEARCH_KEY: value })}\n`),
    });
    expect((await stat(join(home, 'secrets', 'fixture_search.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, 'secrets'))).mode & 0o777).toBe(0o700);
  });

  it('refuses at a terminal, where the value would be shown as typed, writing nothing', async () => {
    const stdin = recordingInput(['x'], true);
    const { ctx, home, out, err, logger, fetches } = await context({ input: stdin.input });
    await installed(home);
    const before = await tree(home);
    expect(await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx)).toBe(EXIT.failed);
    const seen = { out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) };
    expect({ reads: stdin.calls, ...seen }).toEqual({
      // Standard input never read: on a real terminal, a read would echo the value as it was typed.
      reads: [],
      out: [],
      err: [
        '✗ the value is read from standard input, and at a terminal it would be shown as typed: pipe it in, for example: pbpaste | asha --set-secret module=fixture_search name=SEARCH_KEY\n',
      ],
      logged: [],
      requests: [],
      home: before,
    });
  });

  for (const [name, plant] of [
    ['a .git directory above ASHA_HOME', (parent: string) => mkdir(join(parent, '.git'))],
    [
      'a .git file above ASHA_HOME (a worktree)',
      (parent: string) => writeFile(join(parent, '.git'), 'gitdir: /elsewhere\n'),
    ],
    [
      'ASHA_HOME itself holding .git',
      (_parent: string, home: string) => mkdir(join(home, '.git'), { recursive: true }),
    ],
  ] as const) {
    it(`refuses with ${name}, naming the rule, writing nothing`, async () => {
      const parent = await mkdtemp(join(tmpdir(), 'asha-git-'));
      const home = join(parent, 'home');
      await mkdir(home);
      const install = await context({ installs: true });
      const source = await writeModuleDir(cloudToolManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
      expect(
        await runCli(['--install-module', `path=${source}`, '--yes'], { ...install.ctx, env: { ASHA_HOME: home } }),
      ).toBe(EXIT.ok);
      await plant(parent, home);
      const { ctx, out, err, logger, fetches } = await context({ lines: [fixtureSecret('SEARCH_KEY')] });
      const before = await tree(parent);
      expect(
        await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], {
          ...ctx,
          env: { ASHA_HOME: home },
        }),
      ).toBe(EXIT.failed);
      expect({ out, err, logged: logger.entries, requests: sent(fetches), tree: await tree(parent) }).toEqual({
        out: [],
        err: [
          `✗ ASHA_HOME ${home} is inside a git working tree (it, or a directory above it, holds a .git entry): secrets are never written there, so they can never be committed; use an ASHA_HOME outside every git tree\n`,
        ],
        logged: [],
        requests: [],
        tree: before,
      });
    });
  }

  it('while another holds secrets.lock, exits 1 naming the holder and writes nothing; run again, it succeeds', async () => {
    const { ctx, home, out, err, logger, fetches } = await context({ lines: [fixtureSecret('SEARCH_KEY')] });
    await installed(home);
    await mkdir(join(home, 'secrets'), { recursive: true, mode: 0o700 });
    await writeFile(join(home, 'secrets', 'secrets.lock'), '4242');
    const before = await tree(home);
    expect(await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      out: [],
      err: [`✗ ${join(home, 'secrets', 'secrets.lock')} is held by live process 4242\n`],
      logged: [],
      requests: [],
      home: before,
    });
    await rm(join(home, 'secrets', 'secrets.lock'));
    const again = await context({ lines: [fixtureSecret('SEARCH_KEY')] });
    expect(
      await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], {
        ...again.ctx,
        env: { ASHA_HOME: home },
      }),
    ).toBe(EXIT.ok);
    expect({
      out: again.out,
      err: again.err,
      logged: again.logger.entries,
      requests: sent(again.fetches),
    }).toEqual({
      requests: [],
      out: [`stored fixture_search/SEARCH_KEY (${String(fixtureSecret('SEARCH_KEY').length)} characters)\n`],
      err: [],
      logged: [],
    });
    // The home as it was before the refusal, less the lock removed, and the one file, byte for byte: no lock left.
    const unlocked = Object.fromEntries(
      Object.entries(before).filter(([path]) => path !== join('secrets', 'secrets.lock')),
    );
    expect(await tree(home)).toEqual({
      ...unlocked,
      [join('secrets', 'fixture_search.json')]: sha256(
        `${JSON.stringify({ SEARCH_KEY: fixtureSecret('SEARCH_KEY') })}\n`,
      ),
    });
  });

  it('refuses a name the module does not declare, and a module not installed', async () => {
    const { ctx, home, out, err, logger, fetches } = await context({ lines: ['v'] });
    await installed(home);
    const before = await tree(home);
    expect(await runCli(['--set-secret', 'module=fixture_search', 'name=OTHER_KEY'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      out: [],
      err: ['✗ module fixture_search declares no secret OTHER_KEY; it declares SEARCH_KEY\n'],
      logged: [],
      requests: [],
      home: before,
    });
    const second = await context({ lines: ['v'] });
    expect(await runCli(['--set-secret', 'module=absent', 'name=X'], second.ctx)).toBe(EXIT.failed);
    expect({
      out: second.out,
      err: second.err,
      logged: second.logger.entries,
      requests: sent(second.fetches),
      home: await tree(second.home),
    }).toEqual({
      out: [],
      err: ['✗ no module absent is installed\n'],
      logged: [],
      requests: [],
      home: { ...MARKER },
    });
  });
});

// ---- --approve (R12 (b)–(e); A12) and --enable-module (R18b, R36; A36), against a fake daemon ----

import { requestSha256 } from '../../src/daemon/modules/approvals.js';
import { canonicalJson } from '../../src/shared/jcs.js';
import { sseEvent, SSE_HEARTBEAT } from '../../src/shared/sse.js';
import { vi } from 'vitest';

const APPROVAL_ID = '0123456789abcdef';
/** The arguments' RFC 8785 string, as the daemon holds it: JSON escapes the C0 controls; every other hidden character is raw. */
const HOSTILE = canonicalJson({ note: '\u001b[2J\u009b\u202e\u200b\u00ad\u2028\u{e0041}\ufe0f\u3164é' });
const pending = (over: Record<string, unknown> = {}) => {
  const base = {
    id: APPROVAL_ID,
    agent: 'payer-1',
    channel: 'main',
    user: 'olga',
    module: 'ledger',
    tool: 'transfer',
    arguments: HOSTILE,
    conversation: 'c'.repeat(32),
    at: '2026-10-01T12:00:00.000Z',
    expiresAt: '2026-10-01T12:10:00.000Z',
    timeoutMs: 30_000,
    ...over,
  };
  return { ...base, sha256: requestSha256(base) };
};
const approvedMessage = (outcome: unknown) => ({
  id: 'a1',
  channel: 'main',
  conversation: 'd'.repeat(32),
  user: 'olga',
  from: 'asha',
  to: 'payer-1',
  kind: 'internal',
  text: 'asha made the approved call ledger/transfer (approval 0123456789abcdef): ok',
  at: '2026-10-01T12:01:00.000Z',
  approved: { approval: APPROVAL_ID, module: 'ledger', tool: 'transfer', arguments: HOSTILE, outcome },
});

/** What --approve prints of a request before it checks it: every hidden character of the arguments escaped (A12 (c)). */
const shown = (args: string): string =>
  `approval ${APPROVAL_ID}\n  agent:        payer-1\n  channel:      main\n  conversation: ${'c'.repeat(32)}\n  call:         ledger/transfer\n  arguments:    ${args}\n`;
/** HOSTILE as --approve prints it: each hidden character as its escape. */
const HOSTILE_SHOWN = '{"note":"\\u001b[2J\\u009b\\u202e\\u200b\\u00ad\\u2028\\u{e0041}\\ufe0f\\u3164é"}';
/** What --approve prints of pending(over) before it asks: the request, and the sha256 it computed. */
const shownPending = (over: Record<string, unknown> = {}): string[] => [
  shown(HOSTILE_SHOWN),
  `  sha256:       ${pending(over).sha256}\n`,
];
const APPROVAL_URL = `http://127.0.0.1:5555/v1/approvals/${APPROVAL_ID}`;
/** The requests --approve sends to read an approval: the health check, then the approval's GET. */
const READ = [HEALTH, { method: 'GET', url: APPROVAL_URL, headers: BEARER, body: undefined }];
/** The requests of an approval read and then approved: the POST of the sha256 it computed, as JSON. */
const postedRequests = (sha256: string): unknown[] => [
  ...READ,
  { method: 'POST', url: APPROVAL_URL, headers: { ...BEARER, 'content-type': 'application/json' }, body: { sha256 } },
];
const POSTED = postedRequests(pending().sha256);

/** What a command's short request to the daemon is aborted with at its bound: AbortSignal.timeout's own error. */
const REQUEST_TIMED_OUT = {
  type: DOMException,
  name: 'TimeoutError',
  message: 'The operation was aborted due to timeout',
};

/**
 * Runs `command` on fake timers against a daemon whose `hung` request never answers, and reports how it ended: still
 * running at 9,999 ms after that request was sent, and at 10,000 ms rejected with — the bound of one short request.
 */
async function boundOfHungRequest(
  command: (fetch: typeof globalThis.fetch) => Promise<number>,
  hung: (url: string, init: RequestInit | undefined) => boolean,
): Promise<{ readonly at9999: string; readonly at10000: unknown; readonly fetches: FakeFetch }> {
  const { promise: sentHung, resolve: hungSent } = Promise.withResolvers<undefined>();
  const fetches = new FakeFetch((url, init) => {
    if (url.endsWith('/v1/health')) return json(200, health);
    if (!hung(url, init)) throw new TypeError(`unexpected ${url}`);
    hungSent(undefined);
    return hangUntilAborted(init);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let ended: unknown = 'running';
    const running = command(fetches.fetch).then(
      (code) => {
        ended = `exit ${String(code)}`;
      },
      (error: unknown) => {
        ended = { type: (error as object).constructor, name: (error as Error).name, message: (error as Error).message };
      },
    );
    await sentHung;
    await vi.advanceTimersByTimeAsync(9_999);
    const at9999 = ended as string;
    await vi.advanceTimersByTimeAsync(1);
    // Read at 10,000 ms itself, before anything else may pass: a bound on another clock would still be running here.
    const at10000 = ended;
    // Settled, it is awaited; a command still running here is bounded on another clock, and the comparison fails on
    // it at once rather than waiting that clock out.
    if (at10000 !== 'running') await running;
    return { at9999, at10000, fetches };
  } finally {
    vi.useRealTimers();
  }
}

/**
 * A fake daemon's approval routes: the GET's answer, and the POST's answer — a status, or an event stream the test
 * feeds. `posted` settles once the POST is made (its stream ready to feed), so a test waits on it, not on a clock.
 */
function approvalDaemon(get: () => Response, post: () => Response | 'stream') {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const posts: unknown[] = [];
  const { promise: posted, resolve: signalPosted } = Promise.withResolvers<undefined>();
  const fetches = new FakeFetch((url, init) => {
    if (url.endsWith('/v1/health')) return json(200, health);
    if (url.endsWith(`/v1/approvals/${APPROVAL_ID}`) && (init?.method ?? 'GET') === 'GET') return get();
    if (url.endsWith(`/v1/approvals/${APPROVAL_ID}`) && init?.method === 'POST') {
      posts.push(JSON.parse(init.body as string));
      const answer = post();
      if (answer !== 'stream') {
        signalPosted(undefined);
        return answer;
      }
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          init.signal?.addEventListener('abort', () => {
            c.error(present(init.signal, 'init.signal').reason);
          });
        },
      });
      signalPosted(undefined);
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    throw new TypeError(`unexpected ${url}`);
  });
  const send = (text: string) => {
    controller.enqueue(new TextEncoder().encode(text));
  };
  return {
    fetches,
    posts,
    posted,
    send,
    end: () => {
      controller.close();
    },
    /** The stream's read fails with `error`, as a cut connection's does. */
    fail: (error: Error) => {
      controller.error(error);
    },
  };
}

describe('--approve (R12 (b)–(e), A12)', () => {
  // The plain timers these commands arm — the stream's 200 ms idle, the 10 s of a request — run on a faked clock that
  // only a test advancing it moves, so a slow turn of a loaded machine can never fire one. The daemon probe's bound
  // (findDaemon in src/cli/commands.ts, by withTimeout in src/shared/abort.ts) is AbortSignal.timeout's, not a plain
  // timer, and stays real; the fakes answer the probe at once.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('prints the request with every hidden character escaped, its own sha256, posts that sha256, then the ✓ line and the reply', async () => {
    const d = approvalDaemon(
      () => json(200, pending()),
      () => 'stream',
    );
    const { ctx, err, out, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
    const running = runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx);
    await d.posted;
    d.send(
      sseEvent({
        type: 'posted',
        message: approvedMessage({ ok: true, result: { tx: 'tx-9', memo: '\u202e' } }),
        working: ['payer-1'],
      } as never),
    );
    d.send(
      sseEvent({
        type: 'message',
        message: {
          ...approvedMessage({ ok: true, result: {} }),
          id: 'r1',
          from: 'payer-1',
          to: 'olga',
          kind: 'output',
          text: 'Done: tx-9.',
          approved: undefined,
        },
        working: [],
      } as never),
    );
    expect(await running).toBe(EXIT.ok);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: ['Done: tx-9.\n'],
      err: [
        // The agent, the channel, the conversation, the call, the arguments and the sha256 (A12 (c)).
        'approval 0123456789abcdef\n  agent:        payer-1\n  channel:      main\n  conversation: cccccccccccccccccccccccccccccccc\n  call:         ledger/transfer\n  arguments:    {"note":"\\u001b[2J\\u009b\\u202e\\u200b\\u00ad\\u2028\\u{e0041}\\ufe0f\\u3164é"}\n',
        `  sha256:       ${pending().sha256}\n`,
        '✓ approval 0123456789abcdef: asha made the call ledger/transfer: ok\n{"tx":"tx-9","memo":"\\u202e"}\n',
      ],
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
    for (const raw of ['\u001b', '\u009b', '\u202e', '\u200b', '\u00ad', '\u2028', '\u{e0041}', '\ufe0f', '\u3164'])
      expect(err.join('').includes(raw)).toBe(false);
  });

  it('refuses unknown, expired and agent_gone ids, exit 1, posting nothing', async () => {
    for (const reason of ['unknown', 'expired', 'agent_gone']) {
      const d = approvalDaemon(
        () => json(404, { error: `approval ${APPROVAL_ID}: ${reason}`, reason }),
        () => json(500, {}),
      );
      const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
      expect(await runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx)).toBe(EXIT.failed);
      expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
        logged: [],
        out: [],
        err: [`✗ approval ${APPROVAL_ID}: ${reason}\n`],
        requests: READ,
        posts: [],
      });
    }
  });

  it("refuses when the daemon's sha256 differs from the one it computes from what it printed, sending no POST", async () => {
    const d = approvalDaemon(
      () => json(200, { ...pending(), sha256: 'f'.repeat(64) }),
      () => json(500, {}),
    );
    const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
    expect(await runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: [],
      err: [...shownPending(), `✗ approval ${APPROVAL_ID}: the request's sha256 does not match what was shown\n`],
      requests: READ,
      posts: [],
    });
  });

  it('refuses arguments that are not their own canonical string — a duplicate key, a space — whose sha256 the daemon could match, sending no POST (B-34)', async () => {
    for (const args of ['{"to":"olga","to":"mallory"}', '{"amount": 1}', '{"b":1,"a":2}']) {
      const request = { ...pending(), arguments: args };
      const d = approvalDaemon(
        () => json(200, { ...request, sha256: requestSha256(request) }),
        () => json(500, {}),
      );
      const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
      expect(await runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx)).toBe(EXIT.failed);
      expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
        logged: [],
        out: [],
        err: [shown(args), `✗ approval ${APPROVAL_ID}: the request's arguments are not RFC 8785 JSON\n`],
        requests: READ,
        posts: [],
      });
    }
  });

  it('on a terminal approves only on the exact answer yes', async () => {
    for (const typed of ['y', 'YES', '']) {
      const d = approvalDaemon(
        () => json(200, pending()),
        () => json(500, {}),
      );
      const { ctx, out, err, logger } = await context({
        daemonAnswers: true,
        fetch: d.fetches.fetch,
        inputTerminal: true,
        lines: [typed],
      });
      expect(await runCli(['--approve', `id=${APPROVAL_ID}`], ctx)).toBe(EXIT.failed);
      expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
        logged: [],
        out: [],
        err: [
          ...shownPending(),
          'Approve this call? Type yes to approve: ',
          `✗ approval ${APPROVAL_ID}: not approved\n`,
        ],
        requests: READ,
        posts: [],
      });
    }
    const d = approvalDaemon(
      () => json(200, pending()),
      () => json(409, { error: 'x', reason: 'mismatch' }),
    );
    const { ctx, out, err, logger } = await context({
      daemonAnswers: true,
      fetch: d.fetches.fetch,
      inputTerminal: true,
      lines: ['yes'],
    });
    expect(await runCli(['--approve', `id=${APPROVAL_ID}`], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: [],
      err: [...shownPending(), 'Approve this call? Type yes to approve: ', `✗ approval ${APPROVAL_ID}: mismatch\n`],
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
  });

  // R1-RELIABILITY-001 (the round-1 code review of 2026-11-05): the question's read was left open, and a terminal's
  // stdin, still listened to, kept asha from exiting after the approval's outcome.
  it.each([
    ['yes', 'yes', `✗ approval ${APPROVAL_ID}: mismatch\n`, POSTED],
    ['no', 'no', `✗ approval ${APPROVAL_ID}: not approved\n`, READ],
    ['the end of input', undefined, `✗ approval ${APPROVAL_ID}: not approved\n`, READ],
  ])('on a terminal, after %s, releases standard input, so asha can exit', async (_, typed, last, requests) => {
    const d = approvalDaemon(
      () => json(200, pending()),
      () => json(409, { error: 'x', reason: 'mismatch' }),
    );
    const stdin = terminalStdin(typed);
    const { ctx, out, err, logger } = await context({
      daemonAnswers: true,
      fetch: d.fetches.fetch,
      input: stdin.input,
    });
    expect(await runCli(['--approve', `id=${APPROVAL_ID}`], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), stdin: stdin.left() }).toEqual({
      logged: [],
      out: [],
      err: [...shownPending(), 'Approve this call? Type yes to approve: ', last],
      requests,
      stdin: STDIN_RELEASED,
    });
  });

  it('off a terminal without --yes, refuses; a stopping daemon is named', async () => {
    const declined = approvalDaemon(
      () => json(200, pending()),
      () => json(500, {}),
    );
    const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: declined.fetches.fetch });
    expect(await runCli(['--approve', `id=${APPROVAL_ID}`], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(declined.fetches), posts: declined.posts }).toEqual({
      logged: [],
      out: [],
      err: [...shownPending(), `✗ approval ${APPROVAL_ID}: not approved: not at a terminal, and --yes was not given\n`],
      requests: READ,
      posts: [],
    });
    const stopping = approvalDaemon(
      () => json(200, pending()),
      () => json(503, { error: 'stopping' }),
    );
    const again = await context({ daemonAnswers: true, fetch: stopping.fetches.fetch });
    expect(await runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], again.ctx)).toBe(EXIT.failed);
    expect({
      out: again.out,
      err: again.err,
      logged: again.logger.entries,
      requests: sent(stopping.fetches),
      posts: stopping.posts,
    }).toEqual({
      logged: [],
      out: [],
      err: [...shownPending(), `✗ approval ${APPROVAL_ID}: the daemon is stopping\n`],
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
  });

  it('exits 1 with the ✗ line for unknown_outcome, and the "ran and exited" line for a plugin\'s exit 255', async () => {
    for (const [outcome, line] of [
      [
        { ok: false, reason: 'unknown_outcome' },
        `✗ approval ${APPROVAL_ID}: asha's call ledger/transfer failed: unknown_outcome\n`,
      ],
      [
        { ok: true, result: { exit_code: 255, stdout: '', stderr: 'AccessDenied' } },
        `✗ approval ${APPROVAL_ID}: asha's call ledger/transfer ran and exited 255\n{"exit_code":255,"stdout":"","stderr":"AccessDenied"}\n`,
      ],
    ] as const) {
      const d = approvalDaemon(
        () => json(200, pending()),
        () => 'stream',
      );
      const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
      const running = runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx);
      await d.posted;
      d.send(sseEvent({ type: 'posted', message: approvedMessage(outcome), working: ['payer-1'] } as never));
      d.send(
        sseEvent({
          type: 'message',
          message: {
            ...approvedMessage(outcome),
            id: 'r1',
            from: 'payer-1',
            to: 'olga',
            kind: 'output',
            text: 'It may not have worked.',
            approved: undefined,
          },
          working: [],
        } as never),
      );
      expect(await running).toBe(EXIT.failed);
      expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
        logged: [],
        out: ['It may not have worked.\n'],
        err: [...shownPending(), line],
        requests: POSTED,
        posts: [{ sha256: pending().sha256 }],
      });
    }
  });

  it('names the stream error when the agent has gone (unknown_handle)', async () => {
    const d = approvalDaemon(
      () => json(200, pending()),
      () => 'stream',
    );
    const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
    const running = runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx);
    await d.posted;
    d.send(
      sseEvent({
        type: 'error',
        reason: 'unknown_handle',
        detail:
          "payer-1 could not be given the result of approval 0123456789abcdef (it has left); the call's outcome: ok",
      } as never),
    );
    expect(await running).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: [],
      err: [
        ...shownPending(),
        "✗ unknown_handle: payer-1 could not be given the result of approval 0123456789abcdef (it has left); the call's outcome: ok\n",
      ],
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
  });

  it("gives up at the request's timeoutMs + 10,000 ms when only heartbeats come (injected clock)", async () => {
    const d = approvalDaemon(
      () => json(200, pending({ timeoutMs: 1 })),
      () => 'stream',
    );
    const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const running = runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx);
      await d.posted;
      for (let i = 0; i < 10; i += 1) {
        d.send(SSE_HEARTBEAT);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      // At 10,000 ms, one short of the bound: nothing more is printed.
      expect(err).toEqual(shownPending({ timeoutMs: 1 }));
      await vi.advanceTimersByTimeAsync(1);
      expect(await running).toBe(EXIT.failed);
      expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
        logged: [],
        out: [],
        err: [
          ...shownPending({ timeoutMs: 1 }),
          `✗ approval ${APPROVAL_ID}: no outcome within 10001 ms; the call may still complete: see the audit\n`,
        ],
        requests: postedRequests(pending({ timeoutMs: 1 }).sha256),
        posts: [{ sha256: pending({ timeoutMs: 1 }).sha256 }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on an approval's read the daemon never answers at exactly 10,000 ms, posting nothing (injected clock)", async () => {
    const { ctx, out, err, logger } = await context({ daemonAnswers: true });
    const ended = await boundOfHungRequest(
      (fetch) => runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], { ...ctx, fetch }),
      (url, init) => url === APPROVAL_URL && (init?.method ?? 'GET') === 'GET',
    );
    expect({ ...ended, fetches: sent(ended.fetches), out, err, logged: logger.entries }).toEqual({
      at9999: 'running',
      at10000: REQUEST_TIMED_OUT,
      fetches: READ,
      out: [],
      err: [],
      logged: [],
    });
  });
});

/** A metered module's manifest, with an approved cap of 25 USD. */
const meteredManifest = () =>
  cloudToolManifest({
    id: 'fixture_search',
    cost: {
      model: 'metered',
      perCall: { unit: 'credit', units: 1, unitUsd: 0.008, url: 'https://x.example/p', read: '2026-09-27' },
      approved: { by: 'the owner', date: '2026-09-27', capUsd: 25 },
    },
  });
const ENABLE_URL = 'http://127.0.0.1:5555/v1/modules/enable';
/** The requests --enable-module sends a daemon: the health check, then the opt-in's POST of `body`, as JSON. */
const enableRequests = (body: unknown): unknown[] => [
  HEALTH,
  { method: 'POST', url: ENABLE_URL, headers: { ...BEARER, 'content-type': 'application/json' }, body },
];
const ENABLED_LINE = (id: string) => `enabled ${id}: at most 0.1 USD a conversation, 1 a day, 10 a month (UTC)\n`;
/** The CLI's clock in the offline enable tests: the last millisecond of a UTC day and month, so a local date shows. */
const LAST_MS_OF_OCTOBER = Date.parse('2026-10-31T23:59:59.999Z');
/**
 * metering.json as an offline enable of fixture_search at LAST_MS_OF_OCTOBER writes it (meter.ts: its exact fields):
 * the caps, and nothing spent this UTC day or month.
 */
const METERING_ENABLED =
  '{"modules":{"fixture_search":{"caps":{"conversation":0.1,"day":1,"month":10},"day":{"date":"2026-10-31","usd":0},"month":{"month":"2026-10","usd":0}}}}\n';

describe('--enable-module (R18b, R36; A36)', () => {
  // The plain timer this command arms — the 10 s of its request — runs on a faked clock that only a test advancing it
  // moves, so a slow turn of a loaded machine can never fire it. The daemon probe's bound (findDaemon in
  // src/cli/commands.ts, by withTimeout in src/shared/abort.ts) is AbortSignal.timeout's, not a plain timer, and stays
  // real; the fakes answer the probe at once.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  /** A fake daemon answering the opt-in with `answer`. */
  const enableDaemon = (answer: () => Response) =>
    new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      if (url.endsWith('/v1/modules/enable')) return answer();
      throw new TypeError(`unexpected ${url}`);
    });

  it('with a daemon answering, sends the caps to it and writes nothing itself; prints each 409 reason, exit 1', async () => {
    const fetches = enableDaemon(() => json(200, { ok: true }));
    const { ctx, home, out, err, logger } = await context({ daemonAnswers: true, fetch: fetches.fetch });
    const before = await tree(home);
    expect(await runCli(['--enable-module', 'id=tavily', 'conversation=0.1', 'day=1', 'month=10'], ctx)).toBe(EXIT.ok);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      out: [ENABLED_LINE('tavily')],
      err: [],
      logged: [],
      requests: enableRequests({ id: 'tavily', conversation: 0.1, day: 1, month: 10 }),
      home: before,
    });
    for (const reason of ['not_installed', 'not_metered', 'over_cap']) {
      const refusing = enableDaemon(() => json(409, { error: `refused: ${reason}`, reason }));
      const again = await context({ daemonAnswers: true, fetch: refusing.fetch });
      const was = await tree(again.home);
      expect(await runCli(['--enable-module', 'id=tavily', 'conversation=0.1', 'day=1', 'month=10'], again.ctx)).toBe(
        EXIT.failed,
      );
      expect({
        out: again.out,
        err: again.err,
        logged: again.logger.entries,
        requests: sent(refusing),
        home: await tree(again.home),
      }).toEqual({
        out: [],
        err: [`✗ ${reason}: refused: ${reason}\n`],
        logged: [],
        requests: enableRequests({ id: 'tavily', conversation: 0.1, day: 1, month: 10 }),
        home: was,
      });
    }
  });

  it('gives up on an opt-in the daemon never answers at exactly 10,000 ms, writing nothing (injected clock)', async () => {
    const { ctx, home, out, err, logger } = await context({ daemonAnswers: true });
    const before = await tree(home);
    const ended = await boundOfHungRequest(
      (fetch) => runCli(['--enable-module', 'id=tavily', 'conversation=0.1', 'day=1', 'month=10'], { ...ctx, fetch }),
      (url, init) => url === ENABLE_URL && init?.method === 'POST',
    );
    const seen = { out, err, logged: logger.entries, home: await tree(home) };
    expect({ ...ended, fetches: sent(ended.fetches), ...seen }).toEqual({
      at9999: 'running',
      at10000: REQUEST_TIMED_OUT,
      fetches: enableRequests({ id: 'tavily', conversation: 0.1, day: 1, month: 10 }),
      out: [],
      err: [],
      logged: [],
      home: before,
    });
  });

  it('with none answering, refuses a cap over the approved one, writing nothing; within it, writes metering.json, 0600', async () => {
    const { ctx, home, out, err, logger, fetches } = await context({ now: () => LAST_MS_OF_OCTOBER });
    const dir = await writeModuleDir(
      meteredManifest(),
      { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
      join(home, 'modules'),
    );
    expect(dir).toBe(join(home, 'modules', 'fixture_search'));
    const before = await tree(home);
    expect(await runCli(['--enable-module', 'id=fixture_search', 'conversation=26', 'day=1', 'month=10'], ctx)).toBe(
      EXIT.failed,
    );
    const overCap = "✗ over_cap: conversation=26 over module fixture_search's approved cap of 25 USD\n";
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      out: [],
      err: [overCap],
      logged: [],
      requests: [],
      home: before,
    });
    expect(await runCli(['--enable-module', 'id=fixture_search', 'conversation=0.1', 'day=1', 'month=10'], ctx)).toBe(
      EXIT.ok,
    );
    expect({ out, err, logged: logger.entries, requests: sent(fetches) }).toEqual({
      out: [ENABLED_LINE('fixture_search')],
      err: [overCap],
      logged: [],
      requests: [],
    });
    // The whole file: the caps, and the day and month by the CLI's own clock, nothing spent in either.
    expect(await readFile(join(home, 'metering.json'), 'utf8')).toBe(METERING_ENABLED);
    expect((await stat(join(home, 'metering.json'))).mode & 0o777).toBe(0o600);
  });

  it('with none answering, holds daemon.lock while it writes: a daemon start meanwhile fails LockHeld naming this command (A36)', async () => {
    const { ctx, home, out, err, logger, fetches } = await context({ now: () => LAST_MS_OF_OCTOBER });
    await writeModuleDir(meteredManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK }, join(home, 'modules'));
    const before = await tree(home);
    // The daemon's own start takes daemon.lock with acquirePidLock and the real isAlive (startDaemon in compose.ts).
    // It runs in a child process while this command is blocked inside its write (after metering.json, before the
    // release), so the lock's state it meets is exactly the one the command holds.
    const pidLock = join(import.meta.dirname, '../../src/daemon/process/pid-lock.ts');
    const daemonStart = `import { acquirePidLock, isAlive } from ${JSON.stringify(pathToFileURL(pidLock).href)};
try { await acquirePidLock({ file: ${JSON.stringify(join(home, 'daemon.lock'))}, pid: process.pid, isAlive, logger: { info() {}, warn() {}, error() {} } }); console.log('taken'); }
catch (error) { console.log(error.name + ' ' + error.holderPid); }`;
    let probe = '';
    let meteringAtProbe = false;
    const live: CliContext = {
      ...ctx,
      pid: process.pid,
      isAlive: (pid) => pid === process.pid,
      stdout: (text) => {
        meteringAtProbe = existsSync(join(home, 'metering.json'));
        const child = spawnSync(
          process.execPath,
          [
            '--experimental-transform-types',
            '--disable-warning=ExperimentalWarning',
            '--input-type=module',
            '-e',
            daemonStart,
          ],
          { encoding: 'utf8', timeout: 20_000 },
        );
        // A child that failed shows how, never an empty result.
        probe =
          child.status === 0 ? child.stdout.trim() : `exit ${String(child.status)}: ${child.stderr.slice(0, 500)}`;
        ctx.stdout(text);
      },
    };
    expect(await runCli(['--enable-module', 'id=fixture_search', 'conversation=0.1', 'day=1', 'month=10'], live)).toBe(
      EXIT.ok,
    );
    // Released after — the next start takes it — and metering.json the one file written, exactly as enabled.
    expect({
      probe,
      meteringAtProbe,
      out,
      err,
      logged: logger.entries,
      requests: sent(fetches),
      metering: await readFile(join(home, 'metering.json'), 'utf8'),
      home: await tree(home),
    }).toEqual({
      probe: `LockHeld ${String(process.pid)}`,
      meteringAtProbe: true,
      out: [ENABLED_LINE('fixture_search')],
      err: [],
      logged: [],
      requests: [],
      metering: METERING_ENABLED,
      home: { ...before, 'metering.json': sha256(METERING_ENABLED) },
    });
  });

  it('with daemon.lock held by a live process, exits 1 naming its pid and writes nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await writeFile(join(home, 'daemon.lock'), '4242\n');
    const before = await tree(home);
    expect(await runCli(['--enable-module', 'id=fixture_search', 'conversation=0.1', 'day=1', 'month=10'], ctx)).toBe(
      EXIT.failed,
    );
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      out: [],
      err: [
        `✗ ${join(home, 'daemon.lock')} is held by live process 4242: a daemon is starting or another asha command holds this home; try again once it is done\n`,
      ],
      logged: [],
      requests: [],
      home: before,
    });
  });
});

describe('--enable-module needs all three caps (R18b; A18)', () => {
  it('refuses an opt-in missing a cap, or one that is not a number of USD, as a usage error, writing nothing', async () => {
    for (const [argv, why] of [
      [
        ['--enable-module', 'id=fixture_search', 'conversation=0.1', 'day=1'],
        'missing month=: every cap is given, none defaulted',
      ],
      [
        ['--enable-module', 'id=fixture_search', 'day=1', 'month=10'],
        'missing conversation=: every cap is given, none defaulted',
      ],
      [
        ['--enable-module', 'id=fixture_search', 'conversation=lots', 'day=1', 'month=10'],
        'conversation=lots is not a number of USD',
      ],
    ] as const) {
      const { ctx, home, out, err, logger, fetches } = await context();
      expect(await runCli(argv, ctx)).toBe(EXIT.usage);
      expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
        out: [],
        err: [`${why}\n\n--enable-module takes id=<module> conversation=<usd> day=<usd> month=<usd>, all four\n`],
        logged: [],
        requests: [],
        home: { ...MARKER },
      });
    }
  });
});

// ---- The cleanup review's round 2 (R2-COVERAGE-002, R2-DESIGN-025, R2-DESIGN-026, R2-SECURITY-008) ----

import { Readable } from 'node:stream';

import { readLines } from '../../src/cli/interactive.js';
import { loadInstalledModules } from '../../src/daemon/modules/installed.js';

/** Installs `manifest` into `home` with the command itself, as a user would. */
async function installInto(home: string, manifest: Record<string, unknown>): Promise<void> {
  const install = await context({ installs: true });
  const source = await writeModuleDir(manifest, { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
  expect(
    await runCli(['--install-module', `path=${source}`, '--yes'], { ...install.ctx, env: { ASHA_HOME: home } }),
  ).toBe(EXIT.ok);
}

/** Standard input holding `lines`, piped unless `isTerminal`, recording each call made on its iterator. */
function recordingInput(
  lines: readonly string[],
  isTerminal = false,
): { readonly calls: string[]; readonly input: CliContext['input'] } {
  const calls: string[] = [];
  let at = 0;
  const iterator: AsyncIterator<string> = {
    next: () => {
      calls.push('next');
      const value = lines[at];
      at += 1;
      return Promise.resolve(value === undefined ? { done: true, value: undefined } : { done: false, value });
    },
    return: () => {
      calls.push('return');
      return Promise.resolve({ done: true, value: undefined });
    },
  };
  return { calls, input: { isTerminal, lines: { [Symbol.asyncIterator]: () => iterator } } };
}

/** The error a promise rejected with, as {name, code, message}; a fulfilment fails the test. */
async function rejection(running: Promise<unknown>): Promise<{ name: string; code: unknown; message: string }> {
  const thrown = await running.then(
    (value: unknown) => new Error(`resolved with ${String(value)}`),
    (error: unknown) => error as Error,
  );
  return { name: thrown.name, code: (thrown as NodeJS.ErrnoException).code, message: thrown.message };
}

describe('every module command refuses a malformed argument as a usage error, exit 2, before it looks for a daemon', () => {
  const INSTALL =
    '\n\n--install-module takes path=<module directory>, archive=<release archive> for a command plugin, and --yes\n';
  const UNINSTALL = '\n\n--uninstall-module takes id=<module> and --yes\n';
  const SET_SECRET = '\n\n--set-secret takes module=<module> name=<NAME>, and the value on standard input\n';
  const ENABLE = '\n\n--enable-module takes id=<module> conversation=<usd> day=<usd> month=<usd>, all four\n';
  const APPROVE = '\n\n--approve takes id=<approval>, and --yes off a terminal\n';
  for (const [argv, line] of [
    [['--install-module', '--yes'], `missing path=${INSTALL}`],
    [['--install-module', 'path=/a', 'path=/b'], `path= given twice${INSTALL}`],
    [['--install-module', 'path=/a', '--yes', '--yes'], `--yes given twice${INSTALL}`],
    [['--install-module', 'path='], `path= is empty${INSTALL}`],
    [['--install-module', 'path=/a', 'force=1'], `unrecognized argument: force=1${INSTALL}`],
    [['--install-module', 'path=/a', '--force'], `unrecognized argument: --force${INSTALL}`],
    [['--install-module', '=/a'], `unrecognized argument: =/a${INSTALL}`],
    [['--uninstall-module', '--yes'], `id= must name a module${UNINSTALL}`],
    [['--uninstall-module', 'id=Not-A-Module'], `id= must name a module${UNINSTALL}`],
    [['--uninstall-module', 'id=a', 'id=b'], `id= given twice${UNINSTALL}`],
    [['--set-secret', 'module=fixture_search'], `module= and name= are required${SET_SECRET}`],
    [['--set-secret', 'name=SEARCH_KEY'], `module= and name= are required${SET_SECRET}`],
    [['--set-secret', 'module=fixture_search', 'name=lower_case'], `module= and name= are required${SET_SECRET}`],
    [['--set-secret', 'module=Not-A-Module', 'name=SEARCH_KEY'], `module= and name= are required${SET_SECRET}`],
    [['--set-secret', 'module=a', 'module=b', 'name=X'], `module= given twice${SET_SECRET}`],
    [['--set-secret', 'module=a', 'name='], `name= is empty${SET_SECRET}`],
    [['--enable-module', 'id=a', 'id=b', 'conversation=1', 'day=1', 'month=1'], `id= given twice${ENABLE}`],
    [['--enable-module', 'conversation=1', 'day=1', 'month=1'], `id= must name a module${ENABLE}`],
    [['--enable-module', 'id=Not-A-Module', 'conversation=1', 'day=1', 'month=1'], `id= must name a module${ENABLE}`],
    [
      ['--enable-module', 'id=a', 'conversation=1', 'day=1'],
      `missing month=: every cap is given, none defaulted${ENABLE}`,
    ],
    [
      ['--enable-module', 'id=a', 'conversation=lots', 'day=1', 'month=1'],
      `conversation=lots is not a number of USD${ENABLE}`,
    ],
    [['--approve', '--yes'], `missing id=${APPROVE}`],
    [['--approve', 'id=a', 'id=b'], `id= given twice${APPROVE}`],
    [['--approve', 'id=a', 'now'], `unrecognized argument: now${APPROVE}`],
  ] as const) {
    it(`${argv.join(' ')}: ${line.split('\n')[0] ?? ''}`, async () => {
      const { ctx, home, out, err, logger, fetches } = await context({ daemonAnswers: true });
      expect(await runCli(argv, ctx)).toBe(EXIT.usage);
      expect({ out, err, logged: logger.entries, requests: fetches.requests }).toEqual({
        out: [],
        err: [line],
        logged: [],
        requests: [],
      });
      expect((await readdir(home)).sort(byCodeUnit)).toEqual(['daemon.json', 'vm-moved.json']);
    });
  }
});

// R2-SECURITY-008: an argument --set-secret does not recognize was printed back, and it may be the secret itself.
describe('--set-secret names an argument it does not recognize by its position alone, never its text', () => {
  const SECRET = fixtureSecret('PASTED');
  for (const [what, argv, position] of [
    ['the value alone, last', ['module=fixture_search', 'name=SEARCH_KEY', SECRET], 3],
    ['the value alone, first', [SECRET, 'module=fixture_search', 'name=SEARCH_KEY'], 1],
    ['NAME=<value>', ['module=fixture_search', `SEARCH_KEY=${SECRET}`, 'name=SEARCH_KEY'], 2],
    ['--value=<value>', ['module=fixture_search', 'name=SEARCH_KEY', `--value=${SECRET}`], 3],
  ] as const) {
    it(`refuses ${what}, argument ${String(position)}, as a usage error without its text`, async () => {
      const { ctx, home, out, err, logger, fetches } = await context();
      expect(await runCli(['--set-secret', ...argv], ctx)).toBe(EXIT.usage);
      expect({ out, err, logged: logger.entries, requests: fetches.requests }).toEqual({
        logged: [],
        out: [],
        err: [
          `argument ${String(position)} is not module= or name=; it is not shown, since it may be the secret\n\n--set-secret takes module=<module> name=<NAME>, and the value on standard input\n`,
        ],
        requests: [],
      });
      expect(await readdir(home)).toEqual(['vm-moved.json']);
    });
  }
});

// R2-DESIGN-026: only the first line was read, and the rest dropped unread, so a multi-line value was stored cut short.
describe('--set-secret stores the one line standard input holds, and refuses a second line with anything in it', () => {
  it('refuses a value of more than one line, storing nothing, and releases the input at its second line', async () => {
    const value = fixtureSecret('SEARCH_KEY');
    const stdin = recordingInput([value, 'its second line', 'its third line']);
    const { ctx, home, out, err, logger, fetches } = await context({ input: stdin.input });
    await installInto(home, cloudToolManifest());
    const before = await tree(home);
    expect(await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx)).toBe(EXIT.failed);
    expect({
      out,
      err,
      calls: stdin.calls,
      logged: logger.entries,
      requests: fetches.requests,
      home: await tree(home),
    }).toEqual({
      out: [],
      err: ['✗ standard input held more than one line, and a secret is one line: nothing was stored\n'],
      calls: ['next', 'next', 'return'],
      logged: [],
      requests: [],
      home: before,
    });
  });

  it('refuses a PEM-like value read through the real line reader, storing nothing', async () => {
    const piped = Readable.from([Buffer.from('-----BEGIN KEY-----\nMIIBfixture\n-----END KEY-----\n')]);
    const { ctx, home, out, err, logger, fetches } = await context({
      input: { isTerminal: false, lines: readLines(piped) },
    });
    await installInto(home, cloudToolManifest());
    const before = await tree(home);
    expect(await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx)).toBe(EXIT.failed);
    expect({
      out,
      err,
      destroyed: piped.destroyed,
      logged: logger.entries,
      requests: fetches.requests,
      home: await tree(home),
    }).toEqual({
      out: [],
      err: ['✗ standard input held more than one line, and a secret is one line: nothing was stored\n'],
      destroyed: true,
      logged: [],
      requests: [],
      home: before,
    });
  });

  it('refuses a first line that is empty with a value after it, as more than one line', async () => {
    const stdin = recordingInput(['', fixtureSecret('SEARCH_KEY')]);
    const { ctx, home, out, err, logger, fetches } = await context({ input: stdin.input });
    await installInto(home, cloudToolManifest());
    const before = await tree(home);
    expect(await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx)).toBe(EXIT.failed);
    expect({
      out,
      err,
      calls: stdin.calls,
      logged: logger.entries,
      requests: fetches.requests,
      home: await tree(home),
    }).toEqual({
      out: [],
      err: ['✗ standard input held more than one line, and a secret is one line: nothing was stored\n'],
      calls: ['next', 'next', 'return'],
      logged: [],
      requests: [],
      home: before,
    });
  });

  it('stores the one line, without its \\r, reading to the end past the blank lines after it', async () => {
    const value = fixtureSecret('SEARCH_KEY');
    const stdin = recordingInput([`${value}\r`, '', '\r']);
    const { ctx, home, out, err, logger, fetches } = await context({ input: stdin.input });
    await installInto(home, cloudToolManifest());
    const before = await tree(home);
    expect(await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx)).toBe(EXIT.ok);
    const stored = await readFile(join(home, 'secrets', 'fixture_search.json'), 'utf8');
    // The one file written, its lock released: the home is as it was, and the secrets directory holding it alone.
    expect({
      out,
      err,
      calls: stdin.calls,
      logged: logger.entries,
      requests: fetches.requests,
      stored: JSON.parse(stored) as unknown,
      home: await tree(home),
    }).toEqual({
      out: [`stored fixture_search/SEARCH_KEY (${String(value.length)} characters)\n`],
      err: [],
      calls: ['next', 'next', 'next', 'next', 'return'],
      logged: [],
      requests: [],
      stored: { SEARCH_KEY: value },
      home: { ...before, secrets: '<dir>', 'secrets/fixture_search.json': sha256(stored) },
    });
  });

  for (const [name, lines, calls] of [
    ['no line at all', [], ['next', 'return']],
    ['an empty line, and blank lines after it', ['', '', '\r'], ['next', 'next', 'next', 'next', 'return']],
  ] as const) {
    it(`refuses standard input holding ${name}, storing nothing`, async () => {
      const stdin = recordingInput(lines);
      const { ctx, home, out, err, logger, fetches } = await context({ input: stdin.input });
      await installInto(home, cloudToolManifest());
      const before = await tree(home);
      expect(await runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx)).toBe(EXIT.failed);
      expect({
        out,
        err,
        calls: stdin.calls,
        logged: logger.entries,
        requests: fetches.requests,
        home: await tree(home),
      }).toEqual({
        out: [],
        err: ['✗ standard input held no value\n'],
        calls,
        logged: [],
        requests: [],
        home: before,
      });
    });
  }
});

describe('--set-secret refusals and failures', () => {
  it('names "none" as what a module that declares no secret declares', async () => {
    const stdin = recordingInput(['v']);
    const { ctx, home, out, err, logger, fetches } = await context({ input: stdin.input });
    await installInto(home, toolModuleManifest());
    const before = await tree(home);
    expect(await runCli(['--set-secret', 'module=fixture_tool', 'name=SEARCH_KEY'], ctx)).toBe(EXIT.failed);
    expect({
      out,
      err,
      calls: stdin.calls,
      logged: logger.entries,
      requests: fetches.requests,
      home: await tree(home),
    }).toEqual({
      out: [],
      err: ['✗ module fixture_tool declares no secret SEARCH_KEY; it declares none\n'],
      calls: [],
      logged: [],
      requests: [],
      home: before,
    });
  });

  it('fails with the read error of an installed module.json that is not a file, storing nothing', async () => {
    const stdin = recordingInput(['v']);
    const { ctx, home, out, err, logger, fetches } = await context({ input: stdin.input });
    await mkdir(join(home, 'modules', 'fixture_search', 'module.json'), { recursive: true });
    const before = await tree(home);
    expect(await rejection(runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx))).toEqual({
      name: 'Error',
      code: 'EISDIR',
      message: 'EISDIR: illegal operation on a directory, read',
    });
    expect({
      out,
      err,
      calls: stdin.calls,
      logged: logger.entries,
      requests: fetches.requests,
      home: await tree(home),
    }).toEqual({
      out: [],
      err: [],
      calls: [],
      logged: [],
      requests: [],
      home: before,
    });
  });

  it("fails with the store's own error when secrets.lock cannot be read, storing nothing", async () => {
    const stdin = recordingInput([fixtureSecret('SEARCH_KEY')]);
    const { ctx, home, out, err, logger, fetches } = await context({ input: stdin.input });
    await installInto(home, cloudToolManifest());
    await mkdir(join(home, 'secrets', 'secrets.lock'), { recursive: true });
    const before = await tree(home);
    expect(await rejection(runCli(['--set-secret', 'module=fixture_search', 'name=SEARCH_KEY'], ctx))).toEqual({
      name: 'Error',
      code: 'EISDIR',
      message: 'EISDIR: illegal operation on a directory, read',
    });
    expect({
      out,
      err,
      calls: stdin.calls,
      logged: logger.entries,
      requests: fetches.requests,
      home: await tree(home),
    }).toEqual({
      out: [],
      err: [],
      calls: ['next', 'next', 'return'],
      logged: [],
      requests: [],
      home: before,
    });
  });
});

// R2-DESIGN-025: a module whose manifest no longer parses stopped the daemon's start, and --uninstall-module failed on
// the same manifest, removing nothing.
describe('--uninstall-module removes a module whose module.json cannot be read, which the daemon will not start with', () => {
  it('a manifest this asha refuses: its reason shown, escaped, in place of the summary; the module and its secrets removed', async () => {
    const cli = await context();
    const { ctx, home, out, err } = cli;
    const modulesDir = join(home, 'modules');
    await writeModuleDir(
      cloudToolManifest({ 'x\u001b[2J': 1 }),
      { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
      modulesDir,
    );
    await storeSecrets(home, 'fixture_search', ['SEARCH_KEY']);
    const logger = new RecordingLogger();
    expect(await rejection(loadInstalledModules(modulesDir, logger, TREE_COMMAND, NO_TREE))).toEqual({
      name: 'ManifestInvalid',
      code: undefined,
      message: 'module fixture_search: x\\u001b[2J: unknown field',
    });
    expect(await runCli(['--uninstall-module', 'id=fixture_search', '--yes'], ctx)).toBe(EXIT.ok);
    expect({ out, err, logged: cli.logger.entries, requests: sent(cli.fetches) }).toEqual({
      requests: [],
      out: [
        'module fixture_search (its module.json cannot be read, so only its id is shown)\n  why:     module fixture_search: x\\u001b[2J: unknown field\n',
        '  its stored secrets, removed with it: SEARCH_KEY\n',
        'uninstalled fixture_search\n',
      ],
      err: [],
      logged: [{ level: 'info', event: 'module.uninstalled', fields: { module: 'fixture_search' } }],
    });
    expect({ modules: await readdir(modulesDir), secrets: await readdir(join(home, 'secrets')) }).toEqual({
      modules: [],
      secrets: [],
    });
    // The daemon's start reads the modules directory again, and now starts.
    expect(await loadInstalledModules(modulesDir, logger, TREE_COMMAND, NO_TREE)).toEqual(new Map());
    expect(logger.entries).toEqual([]);
  });

  it('a module directory holding no module.json: named as such, and removed', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await mkdir(join(home, 'modules', 'fixture_tool'), { recursive: true });
    await writeFile(join(home, 'modules', 'fixture_tool', 'index.mjs'), ENTRY);
    expect(await runCli(['--uninstall-module', 'id=fixture_tool', '--yes'], ctx)).toBe(EXIT.ok);
    // The folder gone, and nothing else there but the empty secrets folder the store's removal made; daemon.lock
    // released.
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      requests: [],
      home: { ...MARKER, modules: '<dir>', secrets: '<dir>' },
      out: [
        'module fixture_tool (its module.json cannot be read, so only its id is shown)\n  why:     it holds no module.json\n',
        '  its stored secrets, removed with it: none\n',
        'uninstalled fixture_tool\n',
      ],
      err: [],
      logged: [{ level: 'info', event: 'module.uninstalled', fields: { module: 'fixture_tool' } }],
    });
  });

  it('still asks first: not confirmed, it removes nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await mkdir(join(home, 'modules', 'fixture_tool'), { recursive: true });
    await writeFile(join(home, 'modules', 'fixture_tool', 'module.json'), '{');
    const before = await tree(home);
    expect(await runCli(['--uninstall-module', 'id=fixture_tool'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      requests: [],
      out: [
        "module fixture_tool (its module.json cannot be read, so only its id is shown)\n  why:     module fixture_tool: module.json: does not read as JSON (Expected property name or '}' in JSON at position 1 (line 1 column 2))\n",
        '  its stored secrets, removed with it: none\n',
      ],
      err: [
        '✗ not at a terminal: add --yes to confirm\n',
        '✗ module fixture_tool was not uninstalled: not confirmed\n',
      ],
      logged: [],
      home: before,
    });
  });
});

describe('--uninstall-module refusals and failures', () => {
  it('off a terminal without --yes, prints the summary and removes nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await installInto(home, toolModuleManifest());
    const before = await tree(home);
    expect(await runCli(['--uninstall-module', 'id=fixture_tool'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      requests: [],
      out: [TOOL_SUMMARY, '  its stored secrets, removed with it: none\n'],
      err: [
        '✗ not at a terminal: add --yes to confirm\n',
        '✗ module fixture_tool was not uninstalled: not confirmed\n',
      ],
      logged: [],
      home: before,
    });
  });

  it('while another holds secrets.lock, exits 1 naming the holder and removes nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await installInto(home, toolModuleManifest());
    await mkdir(join(home, 'secrets'), { recursive: true, mode: 0o700 });
    await writeFile(join(home, 'secrets', 'secrets.lock'), '4242');
    const before = await tree(home);
    expect(await runCli(['--uninstall-module', 'id=fixture_tool', '--yes'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      requests: [],
      out: [TOOL_SUMMARY, '  its stored secrets, removed with it: none\n'],
      err: [`✗ ${join(home, 'secrets', 'secrets.lock')} is held by live process 4242\n`],
      logged: [],
      home: before,
    });
  });

  it('with ASHA_HOME inside a git working tree, exits 1 naming the rule and removes nothing', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'asha-git-'));
    const home = join(parent, 'home');
    await writeModuleDir(
      toolModuleManifest(),
      { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
      join(home, 'modules'),
    );
    await mkdir(join(parent, '.git'));
    // Marked new as asha's first command in it marks a home (asha-vm R11), on the fixed clock.
    await ensureHome(harnessPaths({ ASHA_HOME: home }), () => MARKED_AT);
    const { ctx, out, err, logger, fetches } = await context();
    const before = await tree(parent);
    expect(await runCli(['--uninstall-module', 'id=fixture_tool', '--yes'], { ...ctx, env: { ASHA_HOME: home } })).toBe(
      EXIT.failed,
    );
    expect({ out, err, logged: logger.entries, requests: sent(fetches), tree: await tree(parent) }).toEqual({
      requests: [],
      out: [TOOL_SUMMARY, '  its stored secrets, removed with it: none\n'],
      err: [
        `✗ ASHA_HOME ${home} is inside a git working tree (it, or a directory above it, holds a .git entry): secrets are never written there, so they can never be committed; use an ASHA_HOME outside every git tree\n`,
      ],
      logged: [],
      tree: before,
    });
  });

  it("fails with the store's own error when secrets.lock cannot be read, removing nothing and releasing daemon.lock", async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await installInto(home, toolModuleManifest());
    await mkdir(join(home, 'secrets', 'secrets.lock'), { recursive: true });
    const before = await tree(home);
    expect(await rejection(runCli(['--uninstall-module', 'id=fixture_tool', '--yes'], ctx))).toEqual({
      name: 'Error',
      code: 'EISDIR',
      message: 'EISDIR: illegal operation on a directory, read',
    });
    // The home as it was: the module and its lock folder kept, and daemon.lock released.
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      requests: [],
      out: [TOOL_SUMMARY, '  its stored secrets, removed with it: none\n'],
      err: [],
      logged: [],
      home: before,
    });
  });
  it('fails with the read error of a module entry that is not a directory, removing nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await mkdir(join(home, 'modules'), { recursive: true });
    await writeFile(join(home, 'modules', 'fixture_tool'), 'not a directory');
    const before = await tree(home);
    expect(await rejection(runCli(['--uninstall-module', 'id=fixture_tool', '--yes'], ctx))).toEqual({
      name: 'Error',
      code: 'ENOTDIR',
      message: `ENOTDIR: not a directory, open '${join(home, 'modules', 'fixture_tool', 'module.json')}'`,
    });
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      requests: [],
      out: [],
      err: [],
      logged: [],
      home: before,
    });
  });

  it('fails with the error of a modules directory that is not a directory, removing nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await writeFile(join(home, 'modules'), 'not a directory');
    const before = await tree(home);
    expect(await rejection(runCli(['--uninstall-module', 'id=fixture_tool', '--yes'], ctx))).toEqual({
      name: 'Error',
      code: 'ENOTDIR',
      message: `ENOTDIR: not a directory, lstat '${join(home, 'modules', 'fixture_tool')}'`,
    });
    expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
      requests: [],
      out: [],
      err: [],
      logged: [],
      home: before,
    });
  });
});

describe('--install-module outcomes beyond a first install', () => {
  // The owner, 2026-12-01: installing what is installed already is a plain success, nothing asked, copied or built.
  it('installing the same module again at a terminal says it is already installed, asking, copying and building nothing', async () => {
    const asked = { reads: 0 };
    const input = {
      isTerminal: true,
      lines: {
        [Symbol.asyncIterator]: (): AsyncIterator<string> => {
          asked.reads += 1;
          throw new Error('the install read its input');
        },
      },
    };
    const { ctx, home, out, err, logger, runtime, fetches } = await context({ installs: true, input });
    await installInto(home, toolModuleManifest());
    const before = await tree(home);
    const source = await writeModuleDir(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    expect(await runCli(['--install-module', `path=${source}`], ctx)).toBe(EXIT.ok);
    expect({
      out,
      err,
      reads: asked.reads,
      logged: logger.entries,
      requests: sent(fetches),
      calls: runtime.calls,
      images: builtImages(runtime),
      home: await tree(home),
    }).toEqual({
      requests: [],
      out: ['✓ module fixture_tool 1.0.0 is already installed\n'],
      err: [],
      reads: 0,
      logged: [],
      calls: [],
      images: [],
      home: before,
    });
  });

  it('installing the same version with a file changed asks at the terminal, then upgrades it and builds its image again', async () => {
    const stdin = terminalStdin('yes');
    const { ctx, home, out, err, logger, runtime, fetches } = await context({ installs: true, input: stdin.input });
    await installInto(home, toolModuleManifest());
    const source = await writeModuleDir(toolModuleManifest(), {
      'index.mjs': `${ENTRY}// changed\n`,
      'package-lock.json': LOCK,
    });
    expect(await runCli(['--install-module', `path=${source}`], ctx)).toBe(EXIT.ok);
    // The changed files in place of the old, and nothing of the old copy left; its image built again.
    expect({
      out,
      err,
      logged: logger.entries,
      requests: sent(fetches),
      calls: runtime.calls,
      images: builtImages(runtime),
      home: await tree(home),
      stdin: stdin.left(),
    }).toEqual({
      out: [TOOL_SUMMARY, 'upgraded fixture_tool 1.0.0\n'],
      err: ['Install this module? Type yes to install: '],
      logged: [{ ...TOOL_INSTALLED, fields: { ...TOOL_INSTALLED.fields, upgraded: true } }],
      requests: [],
      calls: ['ensureRunning'],
      images: [
        { repository: 'asha-harness-module-base', labels: {}, buildArgs: undefined },
        { repository: 'asha-module-fixture_tool', labels: {}, buildArgs: undefined },
      ],
      home: { ...(await installedHome(source, 'fixture_tool')), staging: '<dir>' },
      stdin: STDIN_RELEASED,
    });
  });

  it('installs a command plugin from its archive= and builds its image on the plugin base', async () => {
    const { ctx, home, out, err, logger, runtime, fetches } = await context({ installs: true });
    await mkdir(join(ctx.root, 'harness-images', 'plugin-base'), { recursive: true });
    await writeFile(join(ctx.root, 'harness-images', 'plugin-base', 'Dockerfile'), 'FROM scratch\n');
    const archive = Buffer.from('fixture release archive\n');
    const base = pluginManifest();
    const executable = base['executable'] as Record<string, unknown>;
    const archives = {
      aarch64: { url: 'https://example.test/cli-aarch64.tar', sha256: sha256(archive), file: 'cli-aarch64.tar' },
      x86_64: { url: 'https://example.test/cli-x86_64.tar', sha256: sha256(archive), file: 'cli-x86_64.tar' },
    };
    const source = await writeModuleDir(pluginManifest({ executable: { ...executable, archives } }), {
      Dockerfile: PLUGIN_DOCKERFILE,
    });
    const archivePath = join(await mkdtemp(join(tmpdir(), 'asha-archive-')), 'downloaded.tar');
    await writeFile(archivePath, archive);
    expect(await runCli(['--install-module', `path=${source}`, `archive=${archivePath}`, '--yes'], ctx)).toBe(EXIT.ok);
    // The plugin base's tag as its build made it: its repository and the hex of its source digest.
    const pluginBase = `asha-harness-plugin-base:${present(runtime.images[0], 'the plugin base build').sourceDigest.slice('sha256:'.length)}`;
    expect({
      out,
      err,
      logged: logger.entries,
      requests: sent(fetches),
      calls: runtime.calls,
      images: builtImages(runtime),
    }).toEqual({
      requests: [],
      out: [
        [
          'module fixture_cli 1.0.0 (CommandTool)',
          '  hosts:   api.pipeline.example',
          '  secrets: PIPELINE_KEY',
          '  cost:    external-unmetered, approved by the owner on 2026-10-01 up to $5 a month',
          '  runs:    fixture-cli 1.0.0 (Apache-2.0; its bundled components are not assessed)',
          '  tool fixture_cli/get_state [egress], at most 30000 ms:',
          "    Read a pipeline's state.",
          '    - name: The pipeline',
          '  tool fixture_cli/retry_stage [egress, consequential], at most 30000 ms:',
          '    Retry a pipeline stage.',
          '    - name: The pipeline',
          '    - stage: The stage; one of "build", "deploy"',
          '',
        ].join('\n'),
        'installed fixture_cli 1.0.0\n',
      ],
      err: [],
      // The install's check of the archive against the VM's architecture, then the image's build and its check.
      logged: [
        {
          level: 'info',
          event: 'module.installed',
          fields: { module: 'fixture_cli', version: '1.0.0', kind: 'CommandTool' },
        },
      ],
      calls: ['ensureRunning', 'vmArchitecture', 'ensureRunning', 'vmArchitecture'],
      // The plugin base, then the plugin's image on it, given the VM's archive by name (R28).
      images: [
        { repository: 'asha-harness-plugin-base', labels: {}, buildArgs: undefined },
        {
          repository: 'asha-plugin-fixture_cli',
          labels: {},
          buildArgs: { ASHA_ARCHIVE: 'cli-aarch64.tar', ASHA_PLUGIN_BASE: pluginBase },
        },
      ],
    });
    // The module's files, the archive and its install record (R28), byte for byte, and nothing else: daemon.lock
    // released, the images' staging folder left empty.
    const record = `{"architecture":"aarch64","archive":{"file":"cli-aarch64.tar","sha256":"${sha256(archive)}"}}\n`;
    expect(await tree(home)).toEqual({
      ...(await installedHome(source, 'fixture_cli')),
      [join('modules', 'fixture_cli', 'cli-aarch64.tar')]: sha256(archive),
      [join('modules', 'fixture_cli', '.asha-install.json')]: sha256(record),
      staging: '<dir>',
    });
  });

  it('refuses archive= for a module that is not a command plugin as a usage error, writing nothing', async () => {
    const { ctx, home, out, err, logger, runtime, fetches } = await context({ installs: true });
    const source = await writeModuleDir(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    expect(
      await runCli(['--install-module', `path=${source}`, `archive=${join(source, 'index.mjs')}`, '--yes'], ctx),
    ).toBe(EXIT.usage);
    expect({
      out,
      err,
      logged: logger.entries,
      requests: sent(fetches),
      calls: runtime.calls,
      images: runtime.images,
      home: await tree(home),
    }).toEqual({
      requests: [],
      out: [],
      err: ['archive= is for a command plugin; module fixture_tool is a ToolModule\n'],
      logged: [],
      calls: [],
      images: [],
      home: { ...MARKER },
    });
  });

  it("fails with the container runtime's own error when it cannot start, the module installed and no image built", async () => {
    const { ctx, home, out, err, logger, runtime, fetches } = await context({ installs: true });
    runtime.readyError = new Error('colima would not start');
    const source = await writeModuleDir(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    expect(await rejection(runCli(['--install-module', `path=${source}`, '--yes'], ctx))).toEqual({
      name: 'Error',
      code: undefined,
      message: 'colima would not start',
    });
    // Installed — the source's three files, byte for byte — and daemon.lock released; no image.
    const installedFiles = Object.fromEntries(
      Object.entries(await tree(source)).map(([path, hash]) => [join('modules', 'fixture_tool', path), hash]),
    );
    expect({
      out,
      err,
      logged: logger.entries,
      requests: sent(fetches),
      calls: runtime.calls,
      images: runtime.images,
      home: await tree(home),
    }).toEqual({
      requests: [],
      out: [TOOL_SUMMARY],
      err: [],
      logged: [TOOL_INSTALLED],
      calls: ['ensureRunning'],
      images: [],
      home: { ...MARKER, modules: '<dir>', [join('modules', 'fixture_tool')]: '<dir>', ...installedFiles },
    });
  });

  it('fails with the error of a daemon.lock it cannot read, writing nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await mkdir(join(home, 'daemon.lock'));
    const source = await writeModuleDir(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    expect(await rejection(runCli(['--install-module', `path=${source}`, '--yes'], ctx))).toEqual({
      name: 'Error',
      code: 'EISDIR',
      message: 'EISDIR: illegal operation on a directory, read',
    });
    expect({ out, err, logged: logger.entries, requests: sent(fetches) }).toEqual({
      out: [],
      err: [],
      logged: [],
      requests: [],
    });
    expect((await readdir(home)).sort(byCodeUnit)).toEqual(['daemon.lock', 'vm-moved.json']);
  });
});

describe('--install-module of a pack whose ladder reads the VM, on a colima that is not running (host-pack-auto-install R15)', () => {
  /**
   * The CLI's install of the laddered host pack over a root holding tiny-model, its venv already in the cache (so no
   * interpreter runs), its runtime recording each ensureRunning and each VM read in one list; the VM read fails as
   * docker's did on the studio unless colima was ensured running first. The model's fetch refuses: what is asked
   * comes before it.
   */
  async function ladderedInstall(startError?: Error) {
    let running = false;
    const runtime = new FakeRuntime();
    runtime.readyError = startError;
    const ensureRunning = runtime.ensureRunning.bind(runtime);
    runtime.ensureRunning = async () => {
      const outcome = await ensureRunning();
      running = true;
      return outcome;
    };
    const vmAllocations = (): Promise<VmAllocations> => {
      runtime.calls.push('vmAllocations');
      return running
        ? Promise.resolve(fakeVmAllocations(8, 4))
        : Promise.reject(new Error('colima list --json does not list the profile asha'));
    };
    const refused = new TypeError("the model fetch is not this test's");
    const fetches = new FakeFetch(() => Promise.reject(refused));
    const t = await context({
      installs: true,
      root: await daemonFixtureRoot(),
      dependencies: () =>
        ({
          runtime,
          fetch: fetches.fetch,
          vmAllocations,
          hwMemsizeBytes: () => 64 * 2 ** 30,
        }) as unknown as ReturnType<CliContext['dependencies']>,
    });
    const venv = join(
      harnessPaths({ ASHA_HOME: t.home }).modelsDir,
      `python-${sha256(LADDERED_HOST_PACK.lock).slice(0, 12)}`,
    );
    await mkdir(venv, { recursive: true });
    const source = await writeLadderedHostPack(await mkdtemp(join(tmpdir(), 'asha-src-')));
    const exit = await runCli(['--install-module', `path=${source}`, '--yes'], t.ctx).catch((e: unknown) => e);
    return { ...t, runtime, exit, fetches, refused };
  }

  it("ensures colima running before the ladder's budget reads the VM, then downloads the rung's model", async () => {
    const u = await ladderedInstall();
    // The budget fits the rung (64 GiB less the system's 4, colima's 8 and tiny-model's 1), so its model is fetched.
    const error = u.exit as Error;
    expect([error.message, error.cause, u.runtime.calls, u.fetches.requests.map((r) => r.url)]).toEqual([
      `downloading ${LADDERED_HOST_PACK.modelUrl} failed (network): the model fetch is not this test's`,
      u.refused,
      ['ensureRunning', 'vmAllocations'],
      [LADDERED_HOST_PACK.modelUrl],
    ]);
  });

  it("a start that fails is the install's failure, with the start's own error; the VM is never read", async () => {
    const failed = new ContainerRuntimeError(
      'colima start --profile default failed:\n\nFATA error starting vm: insufficient memory',
    );
    const u = await ladderedInstall(failed);
    expect([u.exit, u.runtime.calls, u.fetches.requests]).toEqual([failed, ['ensureRunning'], []]);
  });
});

describe('--enable-module: the daemon refusing for another reason, and a daemon.lock it cannot read', () => {
  // The plain timer this command arms — the 10 s of its request — runs on a faked clock that only a test advancing it
  // moves, so a slow turn of a loaded machine can never fire it. The daemon probe's bound (findDaemon in
  // src/cli/commands.ts, by withTimeout in src/shared/abort.ts) is AbortSignal.timeout's, not a plain timer, and stays
  // real; the fakes answer the probe at once.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const [answer, line] of [
    [
      () => new Response('<html>Bad Gateway</html>', { status: 502 }),
      '✗ the daemon refused the opt-in: HTTP 502: {"error":"<html>Bad Gateway</html>"}\n',
    ],
    [
      () => json(409, { error: 'refused', reason: 'not_listed' }),
      '✗ the daemon refused the opt-in: HTTP 409: {"error":"refused","reason":"not_listed"}\n',
    ],
  ] as const) {
    it(`names the answer: ${line.trim()}`, async () => {
      const fetches = new FakeFetch((url) => {
        if (url.endsWith('/v1/health')) return json(200, health);
        if (url.endsWith('/v1/modules/enable')) return answer();
        throw new TypeError(`unexpected ${url}`);
      });
      const { ctx, home, out, err, logger } = await context({ daemonAnswers: true, fetch: fetches.fetch });
      const before = await tree(home);
      expect(await runCli(['--enable-module', 'id=tavily', 'conversation=0.1', 'day=1', 'month=10'], ctx)).toBe(
        EXIT.failed,
      );
      expect({ out, err, logged: logger.entries, requests: sent(fetches), home: await tree(home) }).toEqual({
        out: [],
        err: [line],
        logged: [],
        requests: enableRequests({ id: 'tavily', conversation: 0.1, day: 1, month: 10 }),
        home: before,
      });
    });
  }

  it('with none answering, fails with the error of a daemon.lock it cannot read, writing nothing', async () => {
    const { ctx, home, out, err, logger, fetches } = await context();
    await mkdir(join(home, 'daemon.lock'));
    expect(
      await rejection(runCli(['--enable-module', 'id=fixture_search', 'conversation=0.1', 'day=1', 'month=10'], ctx)),
    ).toEqual({ name: 'Error', code: 'EISDIR', message: 'EISDIR: illegal operation on a directory, read' });
    expect({ out, err, logged: logger.entries, requests: sent(fetches) }).toEqual({
      out: [],
      err: [],
      logged: [],
      requests: [],
    });
    expect((await readdir(home)).sort(byCodeUnit)).toEqual(['daemon.lock', 'vm-moved.json']);
  });
});

describe('--approve: the refusals, outcomes and stream endings the cases above do not reach', () => {
  // The plain timers these commands arm — the stream's 200 ms idle, the 10 s of a request — run on a faked clock that
  // only a test advancing it moves, so a slow turn of a loaded machine can never fire one. The daemon probe's bound
  // (findDaemon in src/cli/commands.ts, by withTimeout in src/shared/abort.ts) is AbortSignal.timeout's, not a plain
  // timer, and stays real; the fakes answer the probe at once.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('with no daemon running, refuses as unknown, sending nothing', async () => {
    const { ctx, out, err, logger, fetches } = await context();
    expect(await runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: fetches.requests }).toEqual({
      logged: [],
      out: [],
      err: [`✗ approval ${APPROVAL_ID}: unknown (no daemon is running for this home)\n`],
      requests: [],
    });
  });

  for (const [answer, reason] of [
    [() => json(500, { error: 'internal' }), 'the daemon answered HTTP 500'],
    [() => json(409, { error: 'held by another' }), 'HTTP 409: held by another'],
    [() => new Response('Unauthorized', { status: 401 }), 'HTTP 401: Unauthorized'],
  ] as const) {
    it(`refuses a read answered "${reason}", posting nothing`, async () => {
      const d = approvalDaemon(answer, () => json(500, {}));
      const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
      expect(await runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx)).toBe(EXIT.failed);
      expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
        logged: [],
        out: [],
        err: [`✗ approval ${APPROVAL_ID}: ${reason}\n`],
        requests: READ,
        posts: [],
      });
    });
  }

  for (const args of ['not json', '{"n":1e400}']) {
    it(`refuses arguments ${args} as not RFC 8785 JSON, posting nothing`, async () => {
      // No sha256 can be computed from them: the daemon's is never compared.
      const d = approvalDaemon(
        () => json(200, { ...pending(), arguments: args, sha256: 'f'.repeat(64) }),
        () => json(500, {}),
      );
      const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
      expect(await runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx)).toBe(EXIT.failed);
      expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
        logged: [],
        out: [],
        err: [shown(args), `✗ approval ${APPROVAL_ID}: the request's arguments are not RFC 8785 JSON\n`],
        requests: READ,
        posts: [],
      });
    });
  }

  it('refuses a POST answered with something other than an event stream', async () => {
    const d = approvalDaemon(
      () => json(200, pending()),
      () => json(200, { ok: true }),
    );
    const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
    expect(await runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx)).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: [],
      err: [
        ...shownPending(),
        '✗ the daemon answered the approval with application/json, not text/event-stream: it runs a different build than this asha. Run asha --stop to use this build.\n',
      ],
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
  });

  /** Runs --approve against a daemon whose POST answers a stream, fed by `feed` once posted. */
  async function approveStreaming(feed: (d: ReturnType<typeof approvalDaemon>) => void) {
    const d = approvalDaemon(
      () => json(200, pending()),
      () => 'stream',
    );
    const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
    const running = runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx);
    await d.posted;
    feed(d);
    return { running, out, err, logger, d };
  }

  const reply = (outcome: unknown) =>
    sseEvent({
      type: 'message',
      message: {
        ...approvedMessage(outcome),
        id: 'r1',
        from: 'payer-1',
        to: 'olga',
        kind: 'output',
        text: 'Done.',
        approved: undefined,
      },
      working: [],
    } as never);

  it("exits 1 naming a result message that carries no outcome, and prints the agent's reply", async () => {
    const { running, out, err, logger, d } = await approveStreaming((daemon) => {
      daemon.send(
        sseEvent({
          type: 'posted',
          message: { ...approvedMessage({ ok: true, result: 1 }), approved: undefined },
          working: ['payer-1'],
        } as never),
      );
      daemon.send(reply({ ok: true, result: 1 }));
    });
    expect(await running).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: ['Done.\n'],
      err: [...shownPending(), `✗ approval ${APPROVAL_ID}: the daemon's result message carries no outcome\n`],
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
  });

  it('prints null as the result of an ok outcome that carries none', async () => {
    const { running, out, err, logger, d } = await approveStreaming((daemon) => {
      daemon.send(sseEvent({ type: 'posted', message: approvedMessage({ ok: true }), working: ['payer-1'] } as never));
      daemon.send(reply({ ok: true }));
    });
    expect(await running).toBe(EXIT.ok);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: ['Done.\n'],
      err: [...shownPending(), `✓ approval ${APPROVAL_ID}: asha made the call ledger/transfer: ok\nnull\n`],
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
  });

  it('refuses a stream the daemon ends before the conversation settles', async () => {
    const { running, out, err, logger, d } = await approveStreaming((daemon) => {
      daemon.end();
    });
    expect(await running).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: [],
      err: [
        ...shownPending(),
        `✗ approval ${APPROVAL_ID}: the daemon closed the stream before the conversation settled; see its log\n`,
      ],
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
  });

  it('names a stream the connection cut, with the socket error', async () => {
    const { running, out, err, logger, d } = await approveStreaming((daemon) => {
      daemon.fail(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' } }));
    });
    expect(await running).toBe(EXIT.failed);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: [],
      err: [...shownPending(), `✗ approval ${APPROVAL_ID}: the daemon closed the stream (other side closed)\n`],
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
  });

  it("fails with any other error of the stream's read itself", async () => {
    const broken = new RangeError('a decoder fault');
    const { running, out, err, logger, d } = await approveStreaming((daemon) => {
      daemon.fail(broken);
    });
    expect(await running.catch((e: unknown) => e)).toBe(broken);
    expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
      logged: [],
      out: [],
      err: shownPending(),
      requests: POSTED,
      posts: [{ sha256: pending().sha256 }],
    });
  });

  it("past the outcome, the request's own bound no longer ends the wait; the idle bound does (injected clock)", async () => {
    const d = approvalDaemon(
      () => json(200, pending({ timeoutMs: 1 })),
      () => 'stream',
    );
    const { ctx, out, err, logger } = await context({ daemonAnswers: true, fetch: d.fetches.fetch });
    try {
      const running = runCli(['--approve', `id=${APPROVAL_ID}`, '--yes'], ctx);
      // The fake daemon's own promise, not a count of event-loop turns: the CLI reads daemon.json from disk before it
      // posts, which on a loaded machine can take any number of turns.
      await d.posted;
      expect(d.posts).toHaveLength(1);
      d.send(
        sseEvent({ type: 'posted', message: approvedMessage({ ok: true, result: 1 }), working: ['payer-1'] } as never),
      );
      // Past timeoutMs + 10,000 ms (10,001 ms), a heartbeat every 100 ms, inside the 200 ms idle bound.
      for (let i = 0; i < 110; i += 1) {
        d.send(SSE_HEARTBEAT);
        await vi.advanceTimersByTimeAsync(100);
      }
      const outcome = `✓ approval ${APPROVAL_ID}: asha made the call ledger/transfer: ok\n1\n`;
      expect(err).toEqual([...shownPending({ timeoutMs: 1 }), outcome]);
      await vi.advanceTimersByTimeAsync(200);
      expect(await running).toBe(EXIT.failed);
      expect({ out, err, logged: logger.entries, requests: sent(d.fetches), posts: d.posts }).toEqual({
        logged: [],
        out: [],
        err: [
          ...shownPending({ timeoutMs: 1 }),
          outcome,
          `✗ approval ${APPROVAL_ID}: no word from the daemon for 200 ms; see its log\n`,
        ],
        requests: postedRequests(pending({ timeoutMs: 1 }).sha256),
        posts: [{ sha256: pending({ timeoutMs: 1 }).sha256 }],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---- The CLI's half of a pack install: the pack's runtime steps, given their adapters (docs/plans/archive/nonneural-3d-modeler.md
// R2 (c), R5, R7, B7). installModule's orchestration of them is tests/unit/team-pack.test.ts's, with a fake
// PackRuntime; these are the steps themselves, on a recording runner, a fake runtime and a fake model server. ----

import { realpath } from 'node:fs/promises';

import { packRuntime } from '../../src/daemon/modules/pack-runtime.js';
import { InstallRefused } from '../../src/daemon/modules/install.js';
import { PrerequisiteMissing } from '../../src/daemon/host-tools/index.js';
import { parseCatalogueEntry } from '../../src/daemon/definitions/index.js';
import { treeDigest } from '../../src/daemon/model-store/index.js';
import { renderInfoPlist } from '../../src/daemon/python/bundle.js';
import { LockHeld as PidLockHeld } from '../../src/daemon/process/index.js';
import { ensureHome, harnessPaths } from '../../src/shared/paths.js';
import { FakeRunner, fail, ok } from '../helpers/fakes.js';

describe("the pack's runtime steps, each through the adapters it is given (3d-modeler R2 (c), R5, R7, B7)", () => {
  /** The folders each test made, removed after it; a removal that fails fails the test. */
  const made: string[] = [];
  afterEach(async () => {
    for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  /** A pack's runtime on a fresh home, its runner, runtime, fetch, logger and progress all recording. */
  async function steps(
    runner = new FakeRunner(),
    fetches = new FakeFetch((url) => Promise.reject(new TypeError(`unexpected ${url}`))),
    signal?: AbortSignal,
    interpreters: readonly string[] = ['/opt/homebrew/bin/python3.13', '/opt/homebrew/bin/python3.14'],
  ) {
    const home = await mkdtemp(join(tmpdir(), 'asha-pack-rt-'));
    const interpretersAsked: string[] = [];
    const root = await fixtureRoot();
    made.push(home, root);
    const runtime = new FakeRuntime();
    const logger = new RecordingLogger();
    const progress: string[] = [];
    const paths = harnessPaths({ ASHA_HOME: home });
    const pack = packRuntime(
      {
        root,
        pid: 111,
        isAlive: (pid) => pid === 4242,
        progress: (t) => progress.push(t),
        ...(signal ? { signal } : {}),
      },
      {
        runtime,
        runner,
        fetch: fetches.fetch,
        // The machine's interpreters, as the test has them: none of the host's is looked at.
        interpreterPresent: (path) => {
          interpretersAsked.push(path);
          return Promise.resolve(interpreters.includes(path));
        },
        machine: () => Promise.reject(new Error('these steps install no ladder')),
      },
      paths,
      logger,
    );
    return { home, paths, runner, fetches, runtime, logger, progress, pack, interpretersAsked };
  }

  /**
   * Every double's record, whole: the runner's runs, the runtime's calls and the images it built, the URLs fetched,
   * the log, the progress lines and the interpreters asked after. A test compares all of it, so a step that asks or
   * says one thing more fails (R1-MCK-005).
   */
  function recorded(t: Awaited<ReturnType<typeof steps>>) {
    return {
      runner: t.runner.calls,
      calls: t.runtime.calls,
      images: t.runtime.images,
      requests: t.fetches.requests.map((r) => r.url),
      logged: t.logger.entries,
      progress: t.progress,
      asked: t.interpretersAsked,
    };
  }

  /** The record of steps that asked nothing of any double and said nothing. */
  const NOTHING = { runner: [], calls: [], images: [], requests: [], logged: [], progress: [], asked: [] };

  /** An error as these tests compare it: its class, its message, its cause and its own fields. */
  function whole(error: unknown): unknown {
    if (!(error instanceof Error)) return error;
    return {
      type: error.constructor,
      message: error.message,
      cause: error.cause,
      fields: Object.fromEntries(Object.entries(error)),
    };
  }

  /** What `attempt` rejects with, as whole() reads it; 'resolved' when it does not reject. */
  function failure(attempt: Promise<unknown>): Promise<unknown> {
    return attempt.then(
      () => 'resolved',
      (e: unknown) => whole(e),
    );
  }

  it("asks colima for an environment's image only once it runs, passing the repository and the digest through (cc0c1441)", async () => {
    const t = await steps();
    const digest = `sha256:${'d'.repeat(64)}`;
    t.runtime.imagePresent = (repository, asked) => {
      t.runtime.calls.push(`imagePresent ${repository} ${asked}`);
      return Promise.resolve(repository === 'asha-env-p-csg');
    };
    const answers = [
      await t.pack.imagePresent('asha-env-p-csg', digest),
      await t.pack.imagePresent('asha-env-p-x', digest),
    ];
    expect({ answers, ...recorded(t) }).toEqual({
      ...NOTHING,
      answers: [true, false],
      calls: [
        'ensureRunning',
        `imagePresent asha-env-p-csg ${digest}`,
        'ensureRunning',
        `imagePresent asha-env-p-x ${digest}`,
      ],
    });
  });

  it('asks nothing of a runtime that cannot start, failing with its error', async () => {
    const t = await steps();
    const unstarted = new Error('colima would not start');
    t.runtime.readyError = unstarted;
    const error = await t.pack.imagePresent('asha-env-p-csg', `sha256:${'d'.repeat(64)}`).catch((e: unknown) => e);
    expect({ same: error === unstarted, ...recorded(t) }).toEqual({ ...NOTHING, same: true, calls: ['ensureRunning'] });
  });

  it("builds an environment's image through the runtime, as it is asked", async () => {
    const t = await steps();
    const spec = {
      repository: 'asha-env-p-csg',
      contextDir: '/ctx',
      sourceDigest: `sha256:${'d'.repeat(64)}`,
      labels: {},
    };
    expect(await t.pack.ensureImage(spec)).toEqual({
      tag: `asha-env-p-csg:${'d'.repeat(64)}`,
      status: 'built',
      labels: { 'asha.source': `sha256:${'d'.repeat(64)}` },
    });
    expect(recorded(t)).toEqual({ ...NOTHING, images: [spec] });
  });

  it("downloads the wheels on the host with pip, by hash, for the VM's architecture and the environment's Python, bounded at 1,800,000 ms (R5)", async () => {
    const runner = new FakeRunner().on('/opt/homebrew/bin/python3.14 -m pip download', ok('Saved ./manifold3d.whl\n'));
    const t = await steps(runner);
    t.runtime.arch = 'x86_64';
    await t.pack.downloadWheels('/pack/python/csg/requirements.lock', '/ctx/wheels', '3.13');
    t.runtime.arch = 'aarch64';
    await t.pack.downloadWheels('/pack/python/csg/requirements.lock', '/ctx/wheels', '3.14');
    const pip = (arch: string, python: string, abi: string) => ({
      command: '/opt/homebrew/bin/python3.14',
      args: [
        ...['-m', 'pip', 'download', '--require-hashes', '--no-deps', '--only-binary=:all:'],
        ...[`--platform=manylinux_2_28_${arch}`, `--python-version=${python}`, '--implementation=cp', `--abi=${abi}`],
        ...['-r', '/pack/python/csg/requirements.lock', '-d', '/ctx/wheels'],
      ],
      options: { timeoutMs: 1_800_000 },
    });
    expect(recorded(t)).toEqual({
      ...NOTHING,
      runner: [pip('x86_64', '3.13', 'cp313'), pip('aarch64', '3.14', 'cp314')],
      calls: ['ensureRunning', 'vmArchitecture', 'ensureRunning', 'vmArchitecture'],
      progress: ['› container_runtime: ready\n', '› container_runtime: ready\n'],
    });
  });

  it("refuses the install when pip exits non-zero, naming the Python, the exit code and the output's tail", async () => {
    const runner = new FakeRunner().on('/opt/homebrew/bin/python3.14 -m pip download', {
      code: 1,
      stdout: 'Collecting manifold3d==3.5.4\n',
      stderr: 'ERROR: THESE PACKAGES DO NOT MATCH THE HASHES FROM THE REQUIREMENTS FILE.\n',
    });
    const t = await steps(runner);
    expect(await failure(t.pack.downloadWheels('/pack/requirements.lock', '/ctx/wheels', '3.14'))).toEqual({
      type: InstallRefused,
      message:
        // InstallRefused shows every control character as its escape, the line breaks among them: pip's output is
        // the module's, and could hold terminal escapes (its class's own rule).
        '✗ pip download for 3.14 exited 1:\\u000aCollecting manifold3d==3.5.4\\u000a\\u000aERROR: THESE PACKAGES DO NOT MATCH THE HASHES FROM THE REQUIREMENTS FILE.',
      cause: undefined,
      fields: { usage: false, name: 'InstallRefused' },
    });
    // The one download, told as it began, and nothing after it.
    expect(recorded(t)).toEqual({
      ...NOTHING,
      progress: ['› container_runtime: ready\n'],
      runner: [
        {
          command: '/opt/homebrew/bin/python3.14',
          args: [
            ...['-m', 'pip', 'download', '--require-hashes', '--no-deps', '--only-binary=:all:'],
            ...['--platform=manylinux_2_28_aarch64', '--python-version=3.14', '--implementation=cp', '--abi=cp314'],
            ...['-r', '/pack/requirements.lock', '-d', '/ctx/wheels'],
          ],
          options: { timeoutMs: 1_800_000 },
        },
      ],
      calls: ['ensureRunning', 'vmArchitecture'],
    });
  });

  describe("a host environment's venv (R7)", () => {
    const LOCK_TEXT = `manifold3d==3.5.4 \\\n  --hash=sha256:${'a'.repeat(64)}\n`;
    /** <models>/python-<12 hex of the lock's sha256>. */
    const venvOf = (modelsDir: string) => join(modelsDir, `python-${sha256(LOCK_TEXT).slice(0, 12)}`);
    /** The install's own staging folder: its pid (the steps' caller is 111) and 12 hex. */
    const STAGING = /^\.staging-python-111-[0-9a-f]{12}$/;

    /**
     * A runner that answers `python -m venv <dir>` by making <dir> as a venv (its pyvenv.cfg), first running `before`,
     * and pip's install from the lock with `pip`; what the staged lock held when pip read it is kept in `staged`.
     */
    function venvRunner(
      options: { pip?: Parameters<FakeRunner['on']>[1]; before?: () => Promise<void>; make?: boolean } = {},
    ) {
      const runner = new FakeRunner().on('/opt/homebrew/bin/python3.13 -m venv', ok('')).on('/', options.pip ?? ok(''));
      const staged: string[] = [];
      const run = runner.run.bind(runner);
      runner.run = async (command, args, runOptions) => {
        if (args[1] === 'venv') {
          await options.before?.();
          if (options.make !== false) {
            await mkdir(present(args[2], 'the venv folder'), { recursive: true });
            await writeFile(join(present(args[2], 'the venv folder'), 'pyvenv.cfg'), 'home = /opt/homebrew/bin\n');
          }
        }
        if (args[0] === 'install') staged.push(await readFile(present(args.at(-1), 'the lock'), 'utf8'));
        return run(command, args, runOptions);
      };
      return { runner, staged };
    }

    /** The staging folder the runner's first call named: `<models>/.staging-python-<pid>-<12 hex>/venv`'s parent. */
    function stagingOf(runner: FakeRunner): string {
      return join(present(runner.calls[0], 'the venv call').args[2] ?? '', '..');
    }

    /** The two commands a venv is made with, in `staging`: python's venv, then pip installing the staged lock by hash. */
    function venvCalls(staging: string): unknown[] {
      return [
        {
          command: '/opt/homebrew/bin/python3.13',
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
      ];
    }

    it('creates it in a staging folder, the lock installed by hash, and promotes it by one rename, a model cache not made yet having nothing to sweep; found when present', async () => {
      const { runner, staged } = venvRunner();
      // A fresh home: its model cache is not made yet, so the sweep of dead installs' staging has nothing to look in.
      const t = await steps(runner);
      const venv = venvOf(t.paths.modelsDir);
      expect(await t.pack.ensureHostVenv(LOCK_TEXT, '3.13', 'mesh')).toEqual({ venv, found: false });
      const staging = stagingOf(runner);
      const built = {
        ...NOTHING,
        runner: venvCalls(staging),
        // Told before pip's long install (host-pack-auto-install R3); the install's own `venv built` line follows it.
        progress: ['› python mesh: building its venv\n'],
        asked: ['/opt/homebrew/bin/python3.13'],
      };
      expect({
        staging: STAGING.test(relative(t.paths.modelsDir, staging)),
        staged,
        models: await tree(t.paths.modelsDir),
        ...recorded(t),
      }).toEqual({
        ...built,
        staging: true,
        staged: [LOCK_TEXT],
        // The venv alone: the staging folder removed, the cache's lock released.
        models: {
          [relative(t.paths.modelsDir, venv)]: '<dir>',
          [join(relative(t.paths.modelsDir, venv), 'pyvenv.cfg')]: sha256('home = /opt/homebrew/bin\n'),
        },
      });
      // Run again, the venv is found: nothing is run, asked, told or written.
      expect(await t.pack.ensureHostVenv(LOCK_TEXT, '3.13', 'mesh')).toEqual({ venv, found: true });
      expect({ ...recorded(t), models: Object.keys(await tree(t.paths.modelsDir)) }).toEqual({
        ...built,
        models: [relative(t.paths.modelsDir, venv), join(relative(t.paths.modelsDir, venv), 'pyvenv.cfg')],
      });
    });

    it('fails PrerequisiteMissing naming the brew command when the interpreter is absent, staging and running nothing (host-pack-auto-install R14; A12)', async () => {
      const { runner } = venvRunner();
      // No interpreter at all; the environment asks for Python 3.14, as image_generation's module.json does.
      const t = await steps(runner, undefined, undefined, []);
      const error = await t.pack.ensureHostVenv(LOCK_TEXT, '3.14', 'mesh').catch((e: unknown) => e);
      expect(whole(error)).toEqual({
        type: PrerequisiteMissing,
        message: 'Python 3.14 (/opt/homebrew/bin/python3.14) is required and not installed: brew install python@3.14',
        cause: undefined,
        fields: {
          prerequisite: 'Python 3.14 (/opt/homebrew/bin/python3.14)',
          remedy: 'brew install python@3.14',
          name: 'PrerequisiteMissing',
        },
      });
      expect(recorded(t)).toEqual({ ...NOTHING, asked: ['/opt/homebrew/bin/python3.14'] });
      // Nothing staged: not even the model cache's folder was made.
      await expect(readdir(t.paths.modelsDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    /** venvCalls(staging), each run given the daemon's stop `signal` beside its bound. */
    const venvCallsWith = (staging: string, signal: AbortSignal): unknown[] =>
      venvCalls(staging).map((call) => {
        const { options, ...rest } = call as { options: object };
        return { ...rest, options: { ...options, signal } };
      });

    it("hands the daemon's stop to python's venv and to pip, each beside its bound (host-pack-auto-install R8)", async () => {
      const { runner } = venvRunner();
      const stop = new AbortController();
      const t = await steps(runner, undefined, stop.signal);
      const venv = venvOf(t.paths.modelsDir);
      expect(await t.pack.ensureHostVenv(LOCK_TEXT, '3.13', 'mesh')).toEqual({ venv, found: false });
      // Each run whole: the command, its arguments, its bound and the stop's signal; and nothing else asked or said.
      expect(recorded(t)).toEqual({
        ...NOTHING,
        runner: venvCallsWith(stagingOf(runner), stop.signal),
        progress: ['› python mesh: building its venv\n'],
        asked: ['/opt/homebrew/bin/python3.13'],
      });
    });

    it("a stop while pip runs ends the venv step with the stop's reason, its staging removed and nothing promoted (host-pack-auto-install R8)", async () => {
      const { runner } = venvRunner();
      const stop = new AbortController();
      const reason = new Error('the daemon is stopping');
      // pip is killed by the stop, as the real runner kills an aborted command: rejecting with the signal's reason.
      const run = runner.run.bind(runner);
      runner.run = async (command, args, options) => {
        const result = await run(command, args, options);
        if (args[0] !== 'install') return result;
        stop.abort(reason);
        throw present(options.signal, "pip's signal").reason as Error;
      };
      const t = await steps(runner, undefined, stop.signal);
      const error = await t.pack.ensureHostVenv(LOCK_TEXT, '3.13', 'mesh').catch((e: unknown) => e);
      expect(error).toBe(reason);
      // Both runs made, given the stop; then nothing left in the model cache: no venv, no staging, no lock.
      expect({ ...recorded(t), models: await tree(t.paths.modelsDir) }).toEqual({
        ...NOTHING,
        runner: venvCallsWith(stagingOf(runner), stop.signal),
        progress: ['› python mesh: building its venv\n'],
        asked: ['/opt/homebrew/bin/python3.13'],
        models: {},
      });
    });

    it("removes the staging folders of installs whose creator is dead, keeping a live one's and the model store's (R5-DESIGN-007)", async () => {
      const { runner } = venvRunner();
      const t = await steps(runner);
      const models = t.paths.modelsDir;
      const hex = 'abcdef012345';
      const left = {
        dead: `.staging-python-999-${hex}`,
        pidless: `.staging-python-${hex}`,
        alive: `.staging-python-4242-${hex}`,
        own: `.staging-python-111-${hex}`,
        download: `.staging-${hex}`,
      };
      for (const name of Object.values(left)) await mkdir(join(models, name, 'venv'), { recursive: true });
      const venv = venvOf(models);
      await mkdir(venv, { recursive: true });
      // Found or built, the sweep runs first: here the venv is found, nothing run.
      expect(await t.pack.ensureHostVenv(LOCK_TEXT, '3.13', 'mesh')).toEqual({ venv, found: true });
      expect((await readdir(models)).sort(byCodeUnit)).toEqual(
        [left.download, left.alive, left.own, relative(models, venv)].sort(byCodeUnit),
      );
      expect(recorded(t)).toEqual({
        ...NOTHING,
        logged: [
          { level: 'warn', event: 'module.venv_staging_removed', fields: { path: join(models, left.dead) } },
          { level: 'warn', event: 'module.venv_staging_removed', fields: { path: join(models, left.pidless) } },
        ],
      });
    });

    it('keeps the venv another install promoted meanwhile, removing its own staging', async () => {
      let winner = '';
      const { runner, staged } = venvRunner({
        before: async () => {
          await mkdir(winner, { recursive: true });
          await writeFile(join(winner, 'pyvenv.cfg'), 'the winner\n');
        },
      });
      const t = await steps(runner);
      winner = venvOf(t.paths.modelsDir);
      expect(await t.pack.ensureHostVenv(LOCK_TEXT, '3.13', 'mesh')).toEqual({ venv: winner, found: false });
      // Its own venv made and installed from the staged lock all the same; the winner's kept, its own removed.
      expect({ ...recorded(t), staged, models: await tree(t.paths.modelsDir) }).toEqual({
        ...NOTHING,
        runner: venvCalls(stagingOf(runner)),
        progress: ['› python mesh: building its venv\n'],
        asked: ['/opt/homebrew/bin/python3.13'],
        staged: [LOCK_TEXT],
        models: {
          [relative(t.paths.modelsDir, winner)]: '<dir>',
          [join(relative(t.paths.modelsDir, winner), 'pyvenv.cfg')]: sha256('the winner\n'),
        },
      });
    });

    it("fails with the rename's own error when its venv is not there to promote, removing the staging and releasing the lock", async () => {
      const { runner, staged } = venvRunner({ make: false });
      const t = await steps(runner);
      const venv = venvOf(t.paths.modelsDir);
      const error = await failure(t.pack.ensureHostVenv(LOCK_TEXT, '3.13', 'mesh'));
      const from = join(stagingOf(runner), 'venv');
      expect({ error, ...recorded(t), staged, models: await tree(t.paths.modelsDir) }).toEqual({
        ...NOTHING,
        progress: ['› python mesh: building its venv\n'],
        asked: ['/opt/homebrew/bin/python3.13'],
        error: {
          type: Error,
          message: `ENOENT: no such file or directory, rename '${from}' -> '${venv}'`,
          cause: undefined,
          fields: { errno: -2, code: 'ENOENT', syscall: 'rename', path: from, dest: venv },
        },
        // pip ran, from the staged lock, before the rename failed.
        runner: venvCalls(stagingOf(runner)),
        staged: [LOCK_TEXT],
        models: {},
      });
    });

    it("fails naming venv's own failure, and the cache's lock held by another, each removing the staging", async () => {
      const { runner } = venvRunner({ pip: fail(1, 'ERROR: hash mismatch\n') });
      const t = await steps(runner);
      const error = await failure(t.pack.ensureHostVenv(LOCK_TEXT, '3.13', 'mesh'));
      const staging = stagingOf(runner);
      expect({ error, ...recorded(t), models: await tree(t.paths.modelsDir) }).toEqual({
        ...NOTHING,
        progress: ['› python mesh: building its venv\n'],
        asked: ['/opt/homebrew/bin/python3.13'],
        error: {
          type: Error,
          message: `${join(staging, 'venv', 'bin', 'pip')} install --isolated --disable-pip-version-check --require-hashes --no-deps -r ${join(staging, 'requirements.lock')} exited 1:\n\nERROR: hash mismatch`,
          cause: undefined,
          fields: {},
        },
        runner: venvCalls(staging),
        models: {},
      });
      const held = venvRunner();
      const h = await steps(held.runner);
      await mkdir(h.paths.modelsDir, { recursive: true });
      await writeFile(join(h.paths.modelsDir, '.lock'), '4242');
      const refused = await failure(h.pack.ensureHostVenv(LOCK_TEXT, '3.13', 'mesh'));
      const lockFile = join(h.paths.modelsDir, '.lock');
      expect({ refused, ...recorded(h), staged: held.staged, models: await tree(h.paths.modelsDir) }).toEqual({
        ...NOTHING,
        progress: ['› python mesh: building its venv\n'],
        asked: ['/opt/homebrew/bin/python3.13'],
        refused: {
          type: PidLockHeld,
          message: `${lockFile} is held by live process 4242`,
          cause: undefined,
          fields: { file: lockFile, holderPid: 4242, name: 'LockHeld' },
        },
        // The venv made and pip run before the cache's lock was asked for: it is taken around the rename alone.
        runner: venvCalls(stagingOf(held.runner)),
        staged: [LOCK_TEXT],
        models: { '.lock': sha256('4242') },
      });
    });
  });

  it("signs this home's bundle in the venv with the keg's framework Python, its identifier, the lock's version, and the entitlements given (B7, host-pack-auto-install R10)", async () => {
    const runner = new FakeRunner().on('/usr/bin/codesign -s', ok(''));
    const t = await steps(runner);
    const base = await realpath(await mkdtemp(join(tmpdir(), 'asha-keg-')));
    made.push(base);
    const keg = join(base, 'Cellar', 'python@3.14', '3.14.0');
    const framework = join(keg, 'Frameworks', 'Python.framework', 'Versions', '3.14', 'bin');
    await mkdir(framework, { recursive: true });
    await writeFile(join(framework, 'python3.14'), 'the framework python');
    const venv = join(base, 'venv');
    await mkdir(venv);
    await writeFile(join(venv, 'pyvenv.cfg'), `home = ${join(keg, 'bin')}\ninclude-system-site-packages = false\n`);
    const entitlements = '<plist>the rendered entitlements</plist>\n';
    const bundle = join(venv, 'Python-6f86e1882dc8.app');
    const bundleId = 'ai.simplyautonomous.asha.python.6f86e1882dc8';
    await t.pack.signHostBundle({ venv, bundle, bundleId, lockSha256: 'e'.repeat(64), python: '3.14', entitlements });
    expect({ ...recorded(t), bundle: await tree(venv) }).toEqual({
      ...NOTHING,
      runner: [
        {
          command: '/usr/bin/codesign',
          args: ['-s', '-', '-f', '--entitlements', `${bundle}.entitlements`, bundle],
          options: { timeoutMs: 30_000 },
        },
      ],
      bundle: {
        'pyvenv.cfg': sha256(`home = ${join(keg, 'bin')}\ninclude-system-site-packages = false\n`),
        'Python-6f86e1882dc8.app': '<dir>',
        'Python-6f86e1882dc8.app/Python': sha256('the framework python'),
        'Python-6f86e1882dc8.app/Info.plist': sha256(renderInfoPlist(bundleId, 'eeeeeeeeeeee')),
        'Python-6f86e1882dc8.app.entitlements': sha256(entitlements),
      },
    });
  });

  it("gives the daemon's stop to codesign (host-pack-auto-install R8)", async () => {
    const runner = new FakeRunner().on('/usr/bin/codesign -s', ok(''));
    const stop = new AbortController();
    const t = await steps(runner, undefined, stop.signal);
    const base = await realpath(await mkdtemp(join(tmpdir(), 'asha-keg-')));
    made.push(base);
    const keg = join(base, 'Cellar', 'python@3.14', '3.14.0');
    const framework = join(keg, 'Frameworks', 'Python.framework', 'Versions', '3.14', 'bin');
    await mkdir(framework, { recursive: true });
    await writeFile(join(framework, 'python3.14'), 'the framework python');
    const venv = join(base, 'venv');
    await mkdir(venv);
    await writeFile(join(venv, 'pyvenv.cfg'), `home = ${join(keg, 'bin')}\n`);
    const bundle = join(venv, 'Python-6f86e1882dc8.app');
    const bundleId = 'ai.simplyautonomous.asha.python.6f86e1882dc8';
    await t.pack.signHostBundle({
      venv,
      bundle,
      bundleId,
      lockSha256: 'e'.repeat(64),
      python: '3.14',
      entitlements: '<plist/>\n',
    });
    // The one codesign run whole, the stop beside its bound; and the bundle it signed, written whole.
    expect({ ...recorded(t), bundle: await tree(venv) }).toEqual({
      ...NOTHING,
      runner: [
        {
          command: '/usr/bin/codesign',
          args: ['-s', '-', '-f', '--entitlements', `${bundle}.entitlements`, bundle],
          options: { timeoutMs: 30_000, signal: stop.signal },
        },
      ],
      bundle: {
        'pyvenv.cfg': sha256(`home = ${join(keg, 'bin')}\n`),
        'Python-6f86e1882dc8.app': '<dir>',
        'Python-6f86e1882dc8.app/Python': sha256('the framework python'),
        'Python-6f86e1882dc8.app/Info.plist': sha256(renderInfoPlist(bundleId, 'eeeeeeeeeeee')),
        'Python-6f86e1882dc8.app.entitlements': sha256('<plist/>\n'),
      },
    });
  });

  it("two homes' signs at once write two bundles in the shared venv, each its own, neither touching the other's (R10, paying D121)", async () => {
    const runner = new FakeRunner().on('/usr/bin/codesign -s', ok(''), ok(''));
    const t = await steps(runner);
    const base = await realpath(await mkdtemp(join(tmpdir(), 'asha-keg-')));
    made.push(base);
    const keg = join(base, 'Cellar', 'python@3.14', '3.14.0');
    const framework = join(keg, 'Frameworks', 'Python.framework', 'Versions', '3.14', 'bin');
    await mkdir(framework, { recursive: true });
    await writeFile(join(framework, 'python3.14'), 'the framework python');
    const venv = join(base, 'venv');
    await mkdir(venv);
    await writeFile(join(venv, 'pyvenv.cfg'), `home = ${join(keg, 'bin')}\ninclude-system-site-packages = false\n`);
    const sign = (key: string, entitlements: string) =>
      t.pack.signHostBundle({
        venv,
        bundle: join(venv, `Python-${key}.app`),
        bundleId: `ai.simplyautonomous.asha.python.${key}`,
        lockSha256: 'e'.repeat(64),
        python: '3.14',
        entitlements,
      });
    await Promise.all([sign('6f86e1882dc8', 'home A'), sign('b519143fc50f', 'home B')]);
    /** The one codesign run that signs `key`'s bundle, with its own entitlements file. */
    const codesign = (key: string) => {
      const bundle = join(venv, `Python-${key}.app`);
      return {
        command: '/usr/bin/codesign',
        args: ['-s', '-', '-f', '--entitlements', `${bundle}.entitlements`, bundle],
        options: { timeoutMs: 30_000 },
      };
    };
    // Each home's bundle signed once, by its own run (the two run at once, so in either order); the venv holds each
    // bundle whole, its own Python, Info.plist and entitlements, and no shared Python.app; the cache's lock released.
    expect({
      ...recorded(t),
      runner: [...runner.calls].sort((a, b) => byCodeUnit(a.args.at(-1) ?? '', b.args.at(-1) ?? '')),
      venv: await tree(venv),
      lock: await stat(join(t.paths.modelsDir, '.lock')).then(
        () => 'present',
        () => 'absent',
      ),
    }).toEqual({
      ...NOTHING,
      runner: [codesign('6f86e1882dc8'), codesign('b519143fc50f')],
      venv: {
        'pyvenv.cfg': sha256(`home = ${join(keg, 'bin')}\ninclude-system-site-packages = false\n`),
        'Python-6f86e1882dc8.app': '<dir>',
        'Python-6f86e1882dc8.app/Python': sha256('the framework python'),
        'Python-6f86e1882dc8.app/Info.plist': sha256(
          renderInfoPlist('ai.simplyautonomous.asha.python.6f86e1882dc8', 'eeeeeeeeeeee'),
        ),
        'Python-6f86e1882dc8.app.entitlements': sha256('home A'),
        'Python-b519143fc50f.app': '<dir>',
        'Python-b519143fc50f.app/Python': sha256('the framework python'),
        'Python-b519143fc50f.app/Info.plist': sha256(
          renderInfoPlist('ai.simplyautonomous.asha.python.b519143fc50f', 'eeeeeeeeeeee'),
        ),
        'Python-b519143fc50f.app.entitlements': sha256('home B'),
      },
      lock: 'absent',
    });
  });

  describe("an environment's models (R7, step 8)", () => {
    /** A mesh catalogue entry of one file holding `content`, served by the environment `env`. */
    const mesh = (id: string, env: string, content: string) => ({
      kind: 'hosted',
      id,
      repo: `fixture/${id}`,
      revision: 'f'.repeat(40),
      weights: 'model.safetensors',
      files: [{ path: 'model.safetensors', size: Buffer.byteLength(content), sha256: sha256(content) }],
      license: {
        id: 'mit',
        source: `https://huggingface.co/fixture/${id}/blob/${'f'.repeat(40)}/README.md`,
        verified: '2026-10-26',
      },
      serve: { env },
    });

    it('verifies into the cache only the mesh entries the environment serves, in code-unit order of their files, through the fetch it is given', async () => {
      const fetches = new FakeFetch((url) =>
        url === `https://huggingface.co/fixture/mesh-a/resolve/${'f'.repeat(40)}/model.safetensors`
          ? new Response('AAAA')
          : Promise.reject(new TypeError(`unexpected ${url}`)),
      );
      const t = await steps(new FakeRunner(), fetches);
      const catalogue = join(t.home, 'pack', 'catalogue');
      await mkdir(catalogue, { recursive: true });
      const a = mesh('mesh-a', 'mesh', 'AAAA');
      const b = mesh('mesh-b', 'mesh', 'BBBBBB');
      // Written out of order; a chat entry, another environment's entry and a file that is no entry are passed over.
      await writeFile(join(catalogue, 'b-mesh.json'), JSON.stringify(b));
      await writeFile(join(catalogue, 'a-mesh.json'), JSON.stringify(a));
      await writeFile(join(catalogue, 'c-other.json'), JSON.stringify(mesh('mesh-c', 'other', 'CC')));
      await writeFile(
        join(catalogue, 'chat.json'),
        await readFile(join(import.meta.dirname, '../../catalogue/pico-v2-q8_0.json')),
      );
      await writeFile(join(catalogue, 'notes.txt'), 'not an entry');
      // b is in the cache already; a is downloaded.
      const dirA = join(t.paths.modelsDir, `sha256-${treeDigest(a.files)}`);
      const dirB = join(t.paths.modelsDir, `sha256-${treeDigest(b.files)}`);
      await mkdir(dirB, { recursive: true });
      await writeFile(join(dirB, 'model.safetensors'), 'BBBBBB');
      expect(await t.pack.ensureHostModels(catalogue, 'mesh', () => true, [])).toEqual([
        { id: 'mesh-a', dir: dirA, status: 'downloaded' },
        { id: 'mesh-b', dir: dirB, status: 'cached' },
      ]);
      expect({ ...recorded(t), a: await readFile(join(dirA, 'model.safetensors'), 'utf8') }).toEqual({
        ...NOTHING,
        requests: [`https://huggingface.co/fixture/mesh-a/resolve/${'f'.repeat(40)}/model.safetensors`],
        // The download logged as the model cache logs one; the cached entry, its hit.
        logged: [
          {
            level: 'info',
            event: 'model.file_downloading',
            fields: { model: 'mesh-a', path: 'model.safetensors', size: 4 },
          },
          { level: 'info', event: 'model.downloaded', fields: { model: 'mesh-a', dir: dirA } },
          { level: 'info', event: 'model.cache_hit', fields: { model: 'mesh-b', dir: dirB } },
        ],
        a: 'AAAA',
        // The download's start, in whole GiB (host-pack-auto-install R3); the cached entry downloads nothing to tell.
        progress: ['› model mesh-a: model.safetensors 0 GiB of 0 GiB\n'],
      });
    });

    it('takes only the entries `wanted` answers true for, asking it of each entry the environment serves once, in order (docs/plans/archive/image-generation.md R6)', async () => {
      const t = await steps(
        new FakeRunner(),
        new FakeFetch((url) => Promise.reject(new TypeError(`unexpected ${url}`))),
      );
      const catalogue = join(t.home, 'pack', 'catalogue');
      await mkdir(catalogue, { recursive: true });
      const a = mesh('mesh-a', 'mesh', 'AAAA');
      const b = mesh('mesh-b', 'mesh', 'BBBBBB');
      await writeFile(join(catalogue, 'a-mesh.json'), JSON.stringify(a));
      await writeFile(join(catalogue, 'b-mesh.json'), JSON.stringify(b));
      await writeFile(join(catalogue, 'c-other.json'), JSON.stringify(mesh('mesh-c', 'other', 'CC')));
      const dirB = join(t.paths.modelsDir, `sha256-${treeDigest(b.files)}`);
      await mkdir(dirB, { recursive: true });
      await writeFile(join(dirB, 'model.safetensors'), 'BBBBBB');
      const asked: string[] = [];
      expect(
        await t.pack.ensureHostModels(
          catalogue,
          'mesh',
          (id) => {
            asked.push(id);
            return id === 'mesh-b';
          },
          [],
        ),
      ).toEqual([{ id: 'mesh-b', dir: dirB, status: 'cached' }]);
      // mesh-a never fetched: the fetch would have rejected.
      expect([asked, recorded(t)]).toEqual([
        ['mesh-a', 'mesh-b'],
        { ...NOTHING, logged: [{ level: 'info', event: 'model.cache_hit', fields: { model: 'mesh-b', dir: dirB } }] },
      ]);
    });

    it('verifies the declared models after its own entries, one among them once (model-training-team Answered 93)', async () => {
      const t = await steps(
        new FakeRunner(),
        new FakeFetch((url) => Promise.reject(new TypeError(`unexpected ${url}`))),
      );
      const catalogue = join(t.home, 'pack', 'catalogue');
      await mkdir(catalogue, { recursive: true });
      const b = mesh('mesh-b', 'mesh', 'BBBBBB');
      const d = mesh('mesh-d', 'other', 'DDD');
      await writeFile(join(catalogue, 'b-mesh.json'), JSON.stringify(b));
      const dirB = join(t.paths.modelsDir, `sha256-${treeDigest(b.files)}`);
      const dirD = join(t.paths.modelsDir, `sha256-${treeDigest(d.files)}`);
      await mkdir(dirB, { recursive: true });
      await writeFile(join(dirB, 'model.safetensors'), 'BBBBBB');
      await mkdir(dirD, { recursive: true });
      await writeFile(join(dirD, 'model.safetensors'), 'DDD');
      const declared = [parseCatalogueEntry(d, 'd.json'), parseCatalogueEntry(b, 'b.json')];
      expect(await t.pack.ensureHostModels(catalogue, 'mesh', () => true, declared)).toEqual([
        { id: 'mesh-b', dir: dirB, status: 'cached' },
        { id: 'mesh-d', dir: dirD, status: 'cached' },
      ]);
      expect(recorded(t)).toEqual({
        ...NOTHING,
        logged: [
          { level: 'info', event: 'model.cache_hit', fields: { model: 'mesh-b', dir: dirB } },
          { level: 'info', event: 'model.cache_hit', fields: { model: 'mesh-d', dir: dirD } },
        ],
      });
    });

    it("the daemon's stop reaches the download: aborted, it rejects with the stop's reason and fetches nothing (host-pack-auto-install R8)", async () => {
      const stop = new AbortController();
      const reason = new Error('the daemon is stopping');
      stop.abort(reason);
      const t = await steps(new FakeRunner(), undefined, stop.signal);
      const catalogue = join(t.home, 'pack', 'catalogue');
      await mkdir(catalogue, { recursive: true });
      await writeFile(join(catalogue, 'a-mesh.json'), JSON.stringify(mesh('mesh-a', 'mesh', 'AAAA')));
      expect(await t.pack.ensureHostModels(catalogue, 'mesh', () => true, []).catch((e: unknown) => e)).toBe(reason);
      expect(recorded(t)).toEqual(NOTHING);
    });

    it('finds none for a pack with no catalogue folder', async () => {
      const t = await steps();
      expect(await t.pack.ensureHostModels(join(t.home, 'pack', 'catalogue'), 'mesh', () => true, [])).toEqual([]);
      expect(recorded(t)).toEqual(NOTHING);
    });

    it("fails with the catalogue folder's own error when it cannot be read", async () => {
      const t = await steps();
      const notFolder = join(t.home, 'catalogue');
      await writeFile(notFolder, 'not a folder');
      expect(await failure(t.pack.ensureHostModels(notFolder, 'mesh', () => true, []))).toEqual({
        type: Error,
        message: `ENOTDIR: not a directory, scandir '${notFolder}'`,
        cause: undefined,
        fields: { errno: -20, code: 'ENOTDIR', syscall: 'scandir', path: notFolder },
      });
      expect(recorded(t)).toEqual(NOTHING);
    });
  });
});
