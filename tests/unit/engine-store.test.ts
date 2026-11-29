// The engine store (docs/plans/archive/model-builds.md R7–R10, R13's store half, R22, R23, R26, R27; A8–A11, A24,
// A25, A28's and A29's store halves): LocalEngineStore over a scripted runner that answers each build command as git, cmake,
// otool and the built binary would, writing the files they would write, in a temporary home. No network, no compiler.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Engine } from '../../src/daemon/definitions/index.js';
import {
  BUILD_BOUNDS_MS,
  EngineFailed,
  FIXED_FLAGS,
  FLAGS_VERSION,
  LocalEngineStore,
  hostToolPaths,
} from '../../src/daemon/engine-store/index.js';
import {
  CommandNotFound,
  CommandTimedOut,
  LockHeld,
  type CommandResult,
  type CommandRunner,
  type RunOptions,
  type StreamResult,
} from '../../src/daemon/process/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';

const COMMIT = 'b1b770d90d94cad9e9ea5b993bdbc383a522fb28';
const TAG_OBJECT = 'a6d1a74dbebce3a16f4f2ceddbf38c21a08d8674';
const OTHER = '0123456789abcdef0123456789abcdef01234567';
const LICENSE = 'MIT License\n\nThe fixture licence of tests/unit/engine-store.test.ts.\n';
const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');
const PID = 4242;
const UID = process.getuid?.() ?? 0;
const SERVER_BYTES = 'the llama-server a build wrote';
const QUANTIZE_BYTES = 'the llama-quantize a build wrote';
const FOLDER_NAME = `llama-cpp-1.0.0-${COMMIT.slice(0, 12)}`;

const ENGINE: Engine = {
  id: 'llama-cpp-1.0.0',
  repo: 'ggml-org/llama.cpp',
  ref: 'refs/tags/v1.0.0',
  commit: COMMIT,
  cmake: ['-DGGML_METAL=ON', '-DGGML_NATIVE=ON'],
  license: {
    id: 'MIT',
    source: `https://github.com/ggml-org/llama.cpp/blob/${COMMIT}/LICENSE`,
    sha256: sha256(LICENSE),
    verified: '2026-11-26',
  },
  analysis: {
    basis: 'upstream-release',
    tag: 'v1.0.0',
    tagObject: TAG_OBJECT,
    verified: '2026-11-26',
    record: 'engines/analyses/llama-cpp-1.0.0.md',
  },
};
const WITH_QUANTIZE: Engine = { ...ENGINE, tools: ['quantize'] };
const WITH_CONVERT: Engine = { ...ENGINE, tools: ['quantize', 'convert'] };
/** A pack's own engine, for tools (R27): an upstream release listing the quantiser, of the pack `trainer`. */
const PACK = 'trainer';
const PACK_ENGINE: Engine = {
  ...ENGINE,
  id: 'tools-1.0.0',
  analysis: { ...ENGINE.analysis, record: 'engines/analyses/tools-1.0.0.md' },
  tools: ['quantize'],
};
const PACK_FOLDER_NAME = `trainer.tools-1.0.0-${COMMIT.slice(0, 12)}`;

const REQUIREMENTS = 'requirements/requirements-convert_hf_to_gguf.txt';
const LEGACY = 'requirements/requirements-convert_legacy_llama.txt';
/** The checkout's files the converter keeps (R26), and its requirements file and the one it includes. */
const TREE: Readonly<Record<string, string>> = {
  'convert_hf_to_gguf.py': '#!/usr/bin/env python3\nprint("convert")\n',
  'gguf-py/gguf/__init__.py': 'from .constants import *\n',
  'gguf-py/gguf/constants.py': 'GGUF_MAGIC = 0x46554747\n',
  'conversion/__init__.py': '',
  'conversion/llama.py': 'class Llama: pass\n',
  [REQUIREMENTS]: '-r ./requirements-convert_legacy_llama.txt\n\ntorch~=2.11.0\n',
  [LEGACY]: 'numpy~=1.26.4\nsentencepiece~=0.2.0\n',
  'src/llama.cpp': '// not kept\n',
};

/** Writes `tree`'s files under `root`, as a checkout would. */
async function plantTree(root: string, tree: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, text] of Object.entries(tree)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
}

/** The seventeen fixed flags R23 reads back, as cmake writes each in its cache. */
const CACHE_LINES = FIXED_FLAGS.map((flag) => flag.slice(2).split('='))
  .filter(([name]) => !(name ?? '').startsWith('CMAKE_') && !(name ?? '').startsWith('FETCHCONTENT_'))
  .map(([name, value]) => `${name ?? ''}:BOOL=${value ?? ''}`);

const OTOOL_SYSTEM = (path: string): string =>
  `${path}:\n\t/usr/lib/libc++.1.dylib (compatibility version 1.0.0, current version 1900.180.0)\n\t/System/Library/Frameworks/Metal.framework/Versions/A/Metal (compatibility version 1.0.0, current version 368.12.0)\n`;

/**
 * What `llama-server --version` writes to standard error, as llama.cpp prints it (`common/build-info.cpp.in`:33 at
 * b1b770d9: `version: %s (build %d, commit %s)`, then `built with %s for %s`), after its first log line.
 */
const versionSaid = (line: string): string =>
  `0.00.000.074 I srv  llama_server: initializing ...\n${line}\nbuilt with AppleClang 21.0.0.21000334 for Darwin arm64\n`;

type Answer = (args: readonly string[]) => CommandResult | Error | Promise<CommandResult | Error>;
const ok = (stdout = '', stderr = ''): CommandResult => ({ code: 0, stdout, stderr });

/** One command as the runner saw it. */
interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

/**
 * A runner that answers every command of a build as the real tools would, writing what they write: `git init` the
 * source folder, the configure its cache, the build its binaries. Each answer can be replaced by its key.
 */
class BuildRunner implements CommandRunner {
  readonly calls: Call[] = [];
  /** Milliseconds the fake clock moves at each step, by key. */
  readonly advance: Record<string, number> = {};
  readonly answers: Record<string, Answer>;

  constructor(
    private readonly clock: { t: number },
    private readonly engine: Engine,
  ) {
    this.answers = {
      'git --version': () => ok('git version 2.50.1 (Apple Git-155)\n'),
      '/opt/homebrew/bin/cmake --version': () => ok('cmake version 4.4.0\n\nCMake suite maintained by Kitware\n'),
      '/usr/local/bin/cmake --version': () => new CommandNotFound('/usr/local/bin/cmake'),
      'c++ --version': () => ok('Apple clang version 21.0.0 (clang-2100.4.1.1)\nTarget: arm64-apple-darwin25.0.0\n'),
      'ls-remote': () => ok(`${TAG_OBJECT}\trefs/tags/v1.0.0\n${this.engine.commit}\trefs/tags/v1.0.0^{}\n`),
      init: async (args) => {
        await mkdir(present(args[2]), { recursive: true });
        return ok();
      },
      fetch: () => ok(),
      'rev-parse': () => ok(`${this.engine.commit}\n`),
      'ls-tree': () =>
        ok(
          `100644 blob 1111111111111111111111111111111111111111\tLICENSE\n040000 tree 2222222222222222222222222222222222222222\tsrc\n`,
        ),
      show: () => ok(LICENSE),
      checkout: async (args) => {
        await plantTree(present(args[1]), TREE);
        return ok();
      },
      configure: async (args) => {
        const build = present(args[3]);
        await mkdir(build, { recursive: true });
        await writeFile(join(build, 'CMakeCache.txt'), `# cmake cache\n${CACHE_LINES.join('\n')}\n`);
        return ok('-- Configuring done\n-- Generating done\n');
      },
      build: async (args) => {
        const bin = join(present(args[1]), 'bin');
        await mkdir(bin, { recursive: true });
        if (args.includes('llama-server')) await writeFile(join(bin, 'llama-server'), SERVER_BYTES);
        if (args.includes('llama-quantize')) await writeFile(join(bin, 'llama-quantize'), QUANTIZE_BYTES);
        return ok('[100%] Built target llama-server\n');
      },
      otool: (args) => ok(OTOOL_SYSTEM(present(args[1]))),
      'server --version': () =>
        ok('', versionSaid(`version: 1.0.0 (build 7123, commit ${this.engine.commit.slice(0, 9)})`)),
      // llama-quantize on an input that does not exist (R27): its version line, then the failed open, exit 1.
      // As Homebrew's llama-quantize 0.5.0 did on 2026-11-26 (the decision model-builds-pack-engine-checks): its
      // version line before it opens the input, then exit 1.
      'quantize version': () => ({
        code: 1,
        stdout: '',
        stderr: `version: 1.0.0 (build 7123, commit ${this.engine.commit.slice(0, 9)})\nbuilt with AppleClang 21.0.0.21000334 for Darwin arm64\n`,
      }),
    };
  }

  /** The key a command is answered by. */
  static keyOf(command: string, args: readonly string[]): string {
    if (command === '/usr/bin/git' && args[0] === '--version') return 'git --version';
    if (command.endsWith('/cmake') && args[0] === '--version') return `${command} --version`;
    if (command === '/usr/bin/c++') return 'c++ --version';
    if (command === '/usr/bin/git')
      return args[0] === '-C'
        ? (args.find((arg) => ['fetch', 'rev-parse', 'ls-tree', 'show', 'checkout'].includes(arg)) ?? '?')
        : (args[0] ?? '?');
    if (command.endsWith('/cmake')) return args[0] === '--build' ? 'build' : 'configure';
    if (command === '/usr/bin/otool') return 'otool';
    if (command.endsWith('/llama-server')) return 'server --version';
    if (command.endsWith('/llama-quantize')) return 'quantize version';
    return `? ${command}`;
  }

  async run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
    this.calls.push({ command, args, options });
    const key = BuildRunner.keyOf(command, args);
    const answer = this.answers[key];
    if (answer === undefined) throw new Error(`BuildRunner: unscripted ${command} ${args.join(' ')}`);
    this.clock.t += this.advance[key] ?? 0;
    const result = await answer(args);
    if (result instanceof Error) throw result;
    return result;
  }

  stream(): Promise<StreamResult> {
    return Promise.reject(new Error(`BuildRunner: a build streams nothing (${this.engine.id})`));
  }

  /** Each command as one line. */
  lines(): string[] {
    return this.calls.map(({ command, args }) => [command, ...args].join(' '));
  }
}

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('BuildRunner: an argument it reads is missing');
  return value;
}

let home: string;
let enginesDir: string;
let logger: RecordingLogger;
let clock: { t: number };

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'asha-engine-store-'));
  enginesDir = join(home, 'engines');
  logger = new RecordingLogger();
  clock = { t: Date.parse('2026-11-26T12:00:00Z') };
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function store(
  runner: BuildRunner,
  over: Partial<{ platform: string; arch: string; isAlive: (pid: number) => boolean }> = {},
): LocalEngineStore {
  return new LocalEngineStore({
    enginesDir,
    logsDir: join(home, 'logs'),
    runner,
    logger,
    pid: PID,
    isAlive: over.isAlive ?? ((pid) => pid === PID),
    uid: UID,
    platform: over.platform ?? 'darwin',
    arch: over.arch ?? 'arm64',
    parallelism: 8,
    now: () => clock.t,
  });
}

/** What ensure threw. */
async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return new Error('it did not fail');
}

/** The names in the engines folder, sorted. */
async function enginesListing(): Promise<string[]> {
  return (await readdir(enginesDir)).sort(byCodeUnit);
}

/** The build notes' commands for ENGINE in order, the staging folder shown as S. */
function expectedLines(staging: string, targets = ['llama-server']): string[] {
  const src = `${staging}/src`;
  const build = `${staging}/build`;
  return [
    '/usr/bin/git --version',
    '/opt/homebrew/bin/cmake --version',
    '/usr/bin/c++ --version',
    '/usr/bin/git ls-remote https://github.com/ggml-org/llama.cpp.git refs/tags/v1.0.0 refs/tags/v1.0.0^{}',
    `/usr/bin/git init -q ${src}`,
    `/usr/bin/git -C ${src} -c protocol.file.allow=never -c core.hooksPath=/dev/null -c fetch.fsckObjects=true -c fetch.recurseSubmodules=false fetch -q --depth 1 --no-tags https://github.com/ggml-org/llama.cpp.git ${COMMIT}`,
    `/usr/bin/git -C ${src} rev-parse FETCH_HEAD^{commit}`,
    `/usr/bin/git -C ${src} ls-tree -r FETCH_HEAD`,
    `/usr/bin/git -C ${src} show FETCH_HEAD:LICENSE`,
    `/usr/bin/git -C ${src} -c core.hooksPath=/dev/null -c core.symlinks=false checkout -q --detach FETCH_HEAD`,
    `/opt/homebrew/bin/cmake -S ${src} -B ${build} ${FIXED_FLAGS.join(' ')} -DGGML_METAL=ON -DGGML_NATIVE=ON`,
    `/opt/homebrew/bin/cmake --build ${build} --config Release ${targets.flatMap((t) => ['--target', t]).join(' ')} -j 8`,
    ...targets.map((t) => `/usr/bin/otool -L ${build}/bin/${t}`),
    `${build}/bin/llama-server --version`,
  ];
}

/** The staging folder the first command that names one ran in. */
function stagingOf(runner: BuildRunner): string {
  const home = present(runner.calls[0]).options.env?.['HOME'];
  return present(home).replace(/\/home$/, '');
}

describe('LocalEngineStore.ensure (R7, A8)', () => {
  it("ensure: runs the build notes' commands in order, and promotes the folder by one rename, 0700, the binary 0500", async () => {
    const runner = new BuildRunner(clock, ENGINE);
    const built = await store(runner).ensure(ENGINE);
    const folder = join(enginesDir, FOLDER_NAME);
    expect(built).toEqual({ path: join(folder, 'bin', 'llama-server'), status: 'built', seconds: 0 });
    const staging = stagingOf(runner);
    expect(staging).toMatch(new RegExp(`^${enginesDir}/\\.staging-4242-llama-cpp-1\\.0\\.0-[0-9a-f]{12}$`));
    expect(runner.lines()).toEqual(expectedLines(staging));
    expect(await enginesListing()).toEqual(['build-times.json', FOLDER_NAME]);
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
    expect((await stat(join(folder, 'bin', 'llama-server'))).mode & 0o777).toBe(0o500);
    expect((await stat(join(folder, 'engine.json'))).mode & 0o777).toBe(0o400);
    expect((await readdir(folder)).sort(byCodeUnit)).toEqual(['bin', 'engine.json']);
    expect(JSON.parse(await readFile(join(folder, 'engine.json'), 'utf8'))).toEqual({
      id: 'llama-cpp-1.0.0',
      repo: 'ggml-org/llama.cpp',
      commit: COMMIT,
      cmake: ['-DGGML_METAL=ON', '-DGGML_NATIVE=ON'],
      flagsVersion: FLAGS_VERSION,
      compiler: 'Apple clang version 21.0.0 (clang-2100.4.1.1)',
      cmakeVersion: '4.4.0',
      reportedVersion: 'version: 1.0.0 (build 7123, commit b1b770d90)',
      binarySha256: sha256(SERVER_BYTES),
      tools: {},
      builtAt: '2026-11-26T12:00:00.000Z',
      seconds: { fetch: 0, configure: 0, build: 0 },
    });
    expect(logger.entries.filter((e) => e.level === 'info' && e.event === 'engine.built')).toEqual([
      { level: 'info', event: 'engine.built', fields: { engine: 'llama-cpp-1.0.0', commit: COMMIT, seconds: 0 } },
    ]);
  });

  it('ensure: an upstream release whose tag peels to another commit is engine_commit_mismatch, and nothing is fetched', async () => {
    const runner = new BuildRunner(clock, ENGINE);
    runner.answers['ls-remote'] = () => ok(`${TAG_OBJECT}\trefs/tags/v1.0.0\n${OTHER}\trefs/tags/v1.0.0^{}\n`);
    expect(await failure(store(runner).ensure(ENGINE))).toEqual(
      new EngineFailed(
        'engine_commit_mismatch',
        `upstream's tag v1.0.0 peels to ${OTHER}, and llama-cpp-1.0.0 names ${COMMIT}`,
      ),
    );
    expect(runner.calls.map((c) => BuildRunner.keyOf(c.command, c.args))).not.toContain('fetch');
    expect(runner.calls.map((c) => BuildRunner.keyOf(c.command, c.args))).not.toContain('init');
  });

  it('ensure: another commit fetched, a gitlink, or a LICENSE of another sha256 runs no checkout, configure or build', async () => {
    const cases: [string, Answer, EngineFailed][] = [
      [
        'rev-parse',
        () => ok(`${OTHER}\n`),
        new EngineFailed('engine_commit_mismatch', `the fetch of ${COMMIT} gave the commit ${OTHER}`),
      ],
      [
        'ls-tree',
        () => ok(`100644 blob 1111111111111111111111111111111111111111\tLICENSE\n160000 commit ${OTHER}\tvendor/x\n`),
        new EngineFailed('engine_source_refused', `the tree holds a gitlink: 160000 commit ${OTHER}\tvendor/x`),
      ],
      [
        'show',
        () => ok('Another licence\n'),
        new EngineFailed(
          'engine_source_refused',
          `LICENSE has sha256 ${sha256('Another licence\n')}, and llama-cpp-1.0.0 names ${sha256(LICENSE)}`,
        ),
      ],
    ];
    for (const [key, answer, expected] of cases) {
      const runner = new BuildRunner(clock, ENGINE);
      runner.answers[key] = answer;
      expect(await failure(store(runner).ensure(ENGINE))).toEqual(expected);
      const keys = runner.calls.map((c) => BuildRunner.keyOf(c.command, c.args));
      expect(keys.filter((k) => ['checkout', 'configure', 'build'].includes(k))).toEqual([]);
      expect(await enginesListing()).toEqual([]);
    }
  });

  it('ensure: a second ensure runs no command and finds the folder; two at once run one build', async () => {
    const runner = new BuildRunner(clock, ENGINE);
    const engines = store(runner);
    const [first, second] = await Promise.all([engines.ensure(ENGINE), engines.ensure(ENGINE)]);
    expect(second).toBe(first);
    const commands = runner.calls.length;
    expect(runner.calls.filter((c) => BuildRunner.keyOf(c.command, c.args) === 'build')).toHaveLength(1);
    const again = await engines.ensure(ENGINE);
    expect(again).toEqual({ path: join(enginesDir, FOLDER_NAME, 'bin', 'llama-server'), status: 'found', seconds: 0 });
    expect(runner.calls).toHaveLength(commands);
  });

  it("ensure: a dead pid's staging folder is removed and logged, a live one's is kept", async () => {
    await mkdir(join(enginesDir, '.staging-77-llama-cpp-1.0.0-0123456789ab'), { recursive: true });
    await mkdir(join(enginesDir, '.staging-88-llama-cpp-1.0.0-0123456789ab'), { recursive: true });
    const runner = new BuildRunner(clock, ENGINE);
    await store(runner, { isAlive: (pid) => pid === PID || pid === 88 }).ensure(ENGINE);
    expect(await enginesListing()).toEqual([
      '.staging-88-llama-cpp-1.0.0-0123456789ab',
      'build-times.json',
      FOLDER_NAME,
    ]);
    expect(logger.entries.filter((e) => e.event === 'engine.staging_removed')).toEqual([
      {
        level: 'warn',
        event: 'engine.staging_removed',
        fields: { path: join(enginesDir, '.staging-77-llama-cpp-1.0.0-0123456789ab') },
      },
    ]);
  });

  it("ensure: a build by another live process fails at once naming the lock's holder, running nothing", async () => {
    await mkdir(enginesDir, { recursive: true });
    await writeFile(join(enginesDir, '.lock-llama-cpp-1.0.0'), '99');
    const runner = new BuildRunner(clock, ENGINE);
    expect(await failure(store(runner, { isAlive: () => true }).ensure(ENGINE))).toEqual(
      new LockHeld(join(enginesDir, '.lock-llama-cpp-1.0.0'), 99),
    );
    expect(runner.calls).toEqual([]);
  });

  it("ensure: onBuilding is called once before the first command, with the last build's seconds; build-times.json written", async () => {
    const runner = new BuildRunner(clock, ENGINE);
    runner.advance['build'] = 325_000;
    const said: (number | undefined)[] = [];
    const commandsWhenSaid: number[] = [];
    const engines = store(runner);
    const built = await engines.ensure(ENGINE, (last) => {
      said.push(last);
      commandsWhenSaid.push(runner.calls.length);
    });
    expect(built.seconds).toBe(325);
    expect(said).toEqual([undefined]);
    expect(commandsWhenSaid).toEqual([0]);
    expect(JSON.parse(await readFile(join(enginesDir, 'build-times.json'), 'utf8'))).toEqual({
      'llama-cpp-1.0.0': 325,
    });
    await rm(join(enginesDir, FOLDER_NAME), { recursive: true, force: true });
    await engines.ensure(ENGINE, (last) => said.push(last));
    expect(said).toEqual([undefined, 325]);
  });

  it('ensure: a build-times.json that does not parse is read as no build yet, logged once at error', async () => {
    await mkdir(enginesDir, { recursive: true });
    await writeFile(join(enginesDir, 'build-times.json'), '{"llama-cpp-1.0.0": "soon"}');
    const said: (number | undefined)[] = [];
    await store(new BuildRunner(clock, ENGINE)).ensure(ENGINE, (last) => said.push(last));
    expect(said).toEqual([undefined]);
    expect(logger.events('error')).toEqual(['engine.build_times_unreadable', 'engine.build_times_unreadable']);
  });
});

describe('LocalEngineStore, an engine built at its first need alone (R21, A23)', () => {
  /** A second engine in the same engines/ that no launch here needs: another release, another commit. */
  const SECOND: Engine = {
    ...ENGINE,
    id: 'llama-cpp-9.9.9',
    ref: 'refs/tags/v9.9.9',
    commit: OTHER,
    analysis: {
      basis: 'upstream-release',
      tag: 'v9.9.9',
      tagObject: TAG_OBJECT,
      verified: '2026-11-26',
      record: 'engines/analyses/llama-cpp-9.9.9.md',
    },
  };

  it("first need: with two engines, a store made runs nothing; the launch's ensure of one runs that one's build alone, and no command names the other", async () => {
    const runner = new BuildRunner(clock, ENGINE);
    const engines = store(runner);
    expect([runner.calls, existsSync(enginesDir)]).toEqual([[], false]);
    // What the launch asks for its chat model's engine (agents.test.ts -t "first need": the launch asks this one alone).
    expect(await engines.ensure(ENGINE)).toEqual({
      path: join(enginesDir, FOLDER_NAME, 'bin', 'llama-server'),
      status: 'built',
      seconds: 0,
    });
    expect(runner.lines()).toEqual(expectedLines(stagingOf(runner)));
    expect(runner.lines().filter((line) => line.includes(OTHER) || line.includes(SECOND.id))).toEqual([]);
    expect(await enginesListing()).toEqual(['build-times.json', FOLDER_NAME]);
    expect(JSON.parse(await readFile(join(enginesDir, 'build-times.json'), 'utf8'))).toEqual({ 'llama-cpp-1.0.0': 0 });
    // A second launch of the same model builds nothing more, and the other engine is still never built.
    const before = runner.calls.length;
    expect((await engines.ensure(ENGINE)).status).toBe('found');
    expect([runner.calls.length - before, await enginesListing()]).toEqual([0, ['build-times.json', FOLDER_NAME]]);
  });
});

describe('LocalEngineStore, its environment and toolchain (R8, A9)', () => {
  it('environment: each command names an absolute path, run exact and group-killed; seven variables to the fetch, then the proxies', async () => {
    const runner = new BuildRunner(clock, ENGINE);
    await store(runner).ensure(ENGINE);
    const staging = stagingOf(runner);
    const seven = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: `${staging}/home`,
      TMPDIR: `${staging}/tmp`,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    };
    const proxy = 'http://127.0.0.1:9';
    const twelve = {
      ...seven,
      http_proxy: proxy,
      https_proxy: proxy,
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      ALL_PROXY: proxy,
    };
    const fetchAt = runner.calls.findIndex((c) => BuildRunner.keyOf(c.command, c.args) === 'fetch');
    runner.calls.forEach((call, index) => {
      expect(call.command.startsWith('/')).toBe(true);
      expect(call.options.exactEnv).toBe(true);
      expect(call.options.killGroup).toBe(true);
      expect(call.options.env).toEqual(index <= fetchAt ? seven : twelve);
    });
    const configure = present(runner.calls.find((c) => BuildRunner.keyOf(c.command, c.args) === 'configure'));
    expect(configure.args.slice(4)).toEqual([...FIXED_FLAGS, '-DGGML_METAL=ON', '-DGGML_NATIVE=ON']);
    expect(FIXED_FLAGS).toHaveLength(22);
  });

  it('environment: cmake absent from both folders, or 3.22, is engine_toolchain_missing naming cmake and brew install cmake', async () => {
    const expected = new EngineFailed(
      'engine_toolchain_missing',
      'cmake 3.23 or later (/opt/homebrew/bin/cmake, /usr/local/bin/cmake) does not run; install it with brew install cmake',
    );
    const absent = new BuildRunner(clock, ENGINE);
    absent.answers['/opt/homebrew/bin/cmake --version'] = () => new CommandNotFound('/opt/homebrew/bin/cmake');
    expect(await failure(store(absent).ensure(ENGINE))).toEqual(expected);
    const old = new BuildRunner(clock, ENGINE);
    old.answers['/opt/homebrew/bin/cmake --version'] = () => ok('cmake version 3.22.1\n');
    expect(await failure(store(old).ensure(ENGINE))).toEqual(expected);
    // The second folder is tried when the first has none.
    const second = new BuildRunner(clock, ENGINE);
    second.answers['/opt/homebrew/bin/cmake --version'] = () => new CommandNotFound('/opt/homebrew/bin/cmake');
    second.answers['/usr/local/bin/cmake --version'] = () => ok('cmake version 3.31.0\n');
    await store(second).ensure(ENGINE);
    expect(second.calls.find((c) => BuildRunner.keyOf(c.command, c.args) === 'configure')?.command).toBe(
      '/usr/local/bin/cmake',
    );
  });

  it('environment: git or the compiler that does not run names xcode-select --install', async () => {
    const runner = new BuildRunner(clock, ENGINE);
    runner.answers['c++ --version'] = () => new CommandNotFound('/usr/bin/c++');
    expect(await failure(store(runner).ensure(ENGINE))).toEqual(
      new EngineFailed('engine_toolchain_missing', '/usr/bin/c++ does not run; install it with xcode-select --install'),
    );
  });

  it('environment: on linux, or on x64, it is engine_platform_unsupported and runs nothing', async () => {
    for (const [platform, arch] of [
      ['linux', 'arm64'],
      ['darwin', 'x64'],
    ] as const) {
      const runner = new BuildRunner(clock, ENGINE);
      expect(await failure(store(runner, { platform, arch }).ensure(ENGINE))).toEqual(
        new EngineFailed(
          'engine_platform_unsupported',
          `llama-cpp-1.0.0 builds on macOS on Apple Silicon, not ${platform} ${arch}`,
        ),
      );
      expect(runner.calls).toEqual([]);
    }
  });
});

describe('LocalEngineStore, its failures (R9, A10)', () => {
  it("failures: a configure that exits non-zero is engine_build_failed with the log's last 40 lines; nothing promoted, one record at error", async () => {
    const runner = new BuildRunner(clock, ENGINE);
    const noise = Array.from({ length: 50 }, (_, i) => `line ${String(i)}`).join('\n');
    runner.answers['configure'] = () => ({ code: 1, stdout: `${noise}\n`, stderr: 'CMake Error: no Metal\n' });
    const error = await failure(store(runner).ensure(ENGINE));
    const staging = stagingOf(runner);
    const tail = [...Array.from({ length: 39 }, (_, i) => `line ${String(i + 11)}`), 'CMake Error: no Metal'].join(
      '\n',
    );
    expect(error).toEqual(
      new EngineFailed(
        'engine_build_failed',
        `the configure (/opt/homebrew/bin/cmake -S ${staging}/src -B ${staging}/build ${[...FIXED_FLAGS, ...ENGINE.cmake].join(' ')}) exited 1; the last lines of its log:\n${tail}`,
      ),
    );
    expect(await enginesListing()).toEqual([]);
    expect(logger.entries.filter((e) => e.level === 'error')).toEqual([
      {
        level: 'error',
        event: 'engine.build_failed',
        fields: { engine: 'llama-cpp-1.0.0', reason: 'engine_build_failed', error },
      },
    ]);
    expect(await readFile(join(home, 'logs', 'engine-llama-cpp-1.0.0.log'), 'utf8')).toContain(
      '== configure ==\nline 0\n',
    );
  });

  it('failures: a build past its bound is engine_build_timeout naming the step and its bound, the runner asked for a group kill', async () => {
    const runner = new BuildRunner(clock, ENGINE);
    runner.answers['build'] = (args) => new CommandTimedOut('/opt/homebrew/bin/cmake', args, BUILD_BOUNDS_MS.build);
    const error = await failure(store(runner).ensure(ENGINE));
    expect(error).toEqual(
      new EngineFailed(
        'engine_build_timeout',
        'the build did not finish within 3600000 ms; its process group was killed',
      ),
    );
    const build = present(runner.calls.find((c) => BuildRunner.keyOf(c.command, c.args) === 'build'));
    expect(build.options).toMatchObject({ timeoutMs: 3_600_000, killGroup: true, exactEnv: true });
    expect(await enginesListing()).toEqual([]);
    expect(logger.events('error')).toEqual(['engine.build_failed']);
  });

  it("failures: the caller's stop signal reaches every command, and its abort ends the build with the stop's reason (R24)", async () => {
    const runner = new BuildRunner(clock, ENGINE);
    const stop = new AbortController();
    const reason = new Error('the daemon is stopping');
    // As the real runner: an abort while the group runs kills it and rejects with the signal's reason.
    runner.answers['build'] = () => {
      stop.abort(reason);
      return reason;
    };
    const error = await failure(store(runner).ensure(ENGINE, undefined, stop.signal));
    expect(error).toBe(reason);
    const keys = runner.calls.map((c) => BuildRunner.keyOf(c.command, c.args));
    expect(keys.at(-1)).toBe('build');
    // Identity: every command was handed this very signal, not merely an AbortSignal.
    expect(runner.calls.filter((c) => c.options.signal !== stop.signal)).toEqual([]);
    expect(await enginesListing()).toEqual([]);
    expect(logger.events('error')).toEqual(['engine.build_failed']);
  });

  it('failures: the commit mismatch is logged engine.refused, with its reason', async () => {
    const runner = new BuildRunner(clock, ENGINE);
    runner.answers['rev-parse'] = () => ok(`${OTHER}\n`);
    await failure(store(runner).ensure(ENGINE));
    expect(logger.entries.filter((e) => e.level === 'error').map((e) => [e.event, e.fields['reason']])).toEqual([
      ['engine.refused', 'engine_commit_mismatch'],
    ]);
  });
});

describe('LocalEngineStore, the links (R10, A11)', () => {
  it('links: a library outside /usr/lib/ and /System/Library/, or under @rpath, fails naming it; nothing promoted', async () => {
    for (const library of ['/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib', '@rpath/libggml.dylib']) {
      const runner = new BuildRunner(clock, ENGINE);
      runner.answers['otool'] = (args) =>
        ok(
          `${present(args[1])}:\n\t/usr/lib/libc++.1.dylib (compatibility version 1.0.0, current version 1.0.0)\n\t${library} (compatibility version 3.0.0, current version 3.0.0)\n`,
        );
      const error = await failure(store(runner).ensure(ENGINE));
      expect(error).toEqual(
        new EngineFailed('engine_links_outside_system', `${stagingOf(runner)}/build/bin/llama-server links ${library}`),
      );
      expect(await enginesListing()).toEqual([]);
    }
  });

  it("links: Homebrew's llama-server's own --version, as it printed it, names its commit by prefix", async () => {
    // .qa/sdlc/model-builds-steps4-5-2026-11-26/evidence/version-line.txt: /opt/homebrew/bin/llama-server --version.
    const said = [
      '0.00.000.074 I srv  llama_server: initializing ...',
      'version: 0.5.0 (build 11146, commit 7fe450e19)',
      'built with AppleClang 21.0.0.21000334 for Darwin arm64',
      '',
    ].join('\n');
    const engine: Engine = { ...ENGINE, commit: `7fe450e19${'a'.repeat(31)}` };
    const runner = new BuildRunner(clock, engine);
    runner.answers['server --version'] = () => ok('', said);
    await store(runner).ensure(engine);
    const record = JSON.parse(
      await readFile(join(enginesDir, `llama-cpp-1.0.0-${engine.commit.slice(0, 12)}`, 'engine.json'), 'utf8'),
    ) as { reportedVersion: string };
    expect(record.reportedVersion).toBe('version: 0.5.0 (build 11146, commit 7fe450e19)');
  });

  it('links: a --version naming another commit is engine_binary_mismatch', async () => {
    const runner = new BuildRunner(clock, ENGINE);
    runner.answers['server --version'] = () => ok('', versionSaid('version: 1.0.0 (build 7123, commit 0123456)'));
    expect(await failure(store(runner).ensure(ENGINE))).toEqual(
      new EngineFailed(
        'engine_binary_mismatch',
        `${stagingOf(runner)}/build/bin/llama-server --version reports "version: 1.0.0 (build 7123, commit 0123456)", not a prefix of ${COMMIT}`,
      ),
    );
  });
});

describe('LocalEngineStore, a fetch in the build (R23, A25)', () => {
  it('networked: a cache holding LLAMA_USE_PREBUILT_UI:BOOL=ON fails naming it; nothing promoted', async () => {
    const runner = new BuildRunner(clock, ENGINE);
    const configure = present(runner.answers['configure']);
    runner.answers['configure'] = async (args) => {
      const result = await configure(args);
      const cache = join(present(args[3]), 'CMakeCache.txt');
      await writeFile(
        cache,
        (await readFile(cache, 'utf8')).replace('LLAMA_USE_PREBUILT_UI:BOOL=OFF', 'LLAMA_USE_PREBUILT_UI:BOOL=ON'),
      );
      return result;
    };
    expect(await failure(store(runner).ensure(ENGINE))).toEqual(
      new EngineFailed(
        'engine_build_networked',
        'CMakeCache.txt does not hold LLAMA_USE_PREBUILT_UI=OFF, as it was passed',
      ),
    );
    expect(await enginesListing()).toEqual([]);
  });

  it('networked: LLAMA_CONNECT:UNINITIALIZED=OFF, an option the tree does not declare, passes with one engine.option_unused', async () => {
    const runner = new BuildRunner(clock, ENGINE);
    const configure = present(runner.answers['configure']);
    runner.answers['configure'] = async (args) => {
      const result = await configure(args);
      const cache = join(present(args[3]), 'CMakeCache.txt');
      await writeFile(
        cache,
        (await readFile(cache, 'utf8')).replace('LLAMA_CONNECT:BOOL=OFF', 'LLAMA_CONNECT:UNINITIALIZED=OFF'),
      );
      return result;
    };
    await store(runner).ensure(ENGINE);
    expect(logger.entries.filter((e) => e.event === 'engine.option_unused')).toEqual([
      { level: 'info', event: 'engine.option_unused', fields: { engine: 'llama-cpp-1.0.0', option: 'LLAMA_CONNECT' } },
    ]);
  });

  it('networked: a build tree holding _deps/ or tools/ui/dist.tar.gz, or a log line "UI: downloading", fails naming it', async () => {
    const cases: [(build: string) => Promise<string>, string][] = [
      [
        async (build) => {
          await mkdir(join(build, '_deps'));
          return '';
        },
        'the build tree holds _deps',
      ],
      [
        async (build) => {
          await mkdir(join(build, 'tools', 'ui'), { recursive: true });
          await writeFile(join(build, 'tools', 'ui', 'dist.tar.gz'), '');
          return '';
        },
        'the build tree holds tools/ui/dist.tar.gz',
      ],
      [() => Promise.resolve('UI: downloading from latest\n'), 'the log holds the line "UI: downloading from latest"'],
    ];
    for (const [plant, expected] of cases) {
      const runner = new BuildRunner(clock, ENGINE);
      const build = present(runner.answers['build']);
      runner.answers['build'] = async (args) => {
        const result = await build(args);
        if (result instanceof Error) return result;
        return { ...result, stdout: `${result.stdout}${await plant(present(args[1]))}` };
      };
      expect(await failure(store(runner).ensure(ENGINE))).toEqual(new EngineFailed('engine_build_networked', expected));
      expect(await enginesListing()).toEqual([]);
    }
  });
});

describe('LocalEngineStore.locate (R22, A24)', () => {
  /** A built folder, then `spoil` applied to it; what the next locate threw, and the next ensure's status. */
  async function refusedAfter(
    spoil: (folder: string) => Promise<void>,
  ): Promise<{ error: unknown; listing: string[]; next: string; built: number }> {
    const runner = new BuildRunner(clock, ENGINE);
    const engines = store(runner);
    await engines.ensure(ENGINE);
    const folder = join(enginesDir, FOLDER_NAME);
    await spoil(folder);
    const commands = runner.calls.length;
    clock.t += 1;
    const error = await failure(engines.locate(ENGINE));
    expect(runner.calls).toHaveLength(commands);
    const listing = await enginesListing();
    const next = (await engines.ensure(ENGINE)).status;
    return {
      error,
      listing,
      next,
      built: runner.calls.filter((c) => BuildRunner.keyOf(c.command, c.args) === 'build').length,
    };
  }
  const aside = `.refused-${FOLDER_NAME}-${String(Date.parse('2026-11-26T12:00:00Z') + 1)}`;

  it('locate: a binary altered by one byte is engine_binary_mismatch; the folder moved aside, logged, and the next ensure builds', async () => {
    const spoiled = 'the llama-server a build wrotE';
    const result = await refusedAfter(async (folder) => {
      const binary = join(folder, 'bin', 'llama-server');
      await chmod(binary, 0o700);
      await writeFile(binary, spoiled);
      await chmod(binary, 0o500);
    });
    expect(result.error).toEqual(
      new EngineFailed(
        'engine_binary_mismatch',
        `${join(enginesDir, FOLDER_NAME, 'bin', 'llama-server')} has sha256 ${sha256(spoiled)}, and engine.json records ${sha256(SERVER_BYTES)}`,
      ),
    );
    expect(result.listing).toEqual([aside, 'build-times.json']);
    expect(result).toMatchObject({ next: 'built', built: 2 });
    expect(
      logger.entries.filter((e) => e.level === 'error').map((e) => [e.event, e.fields['reason'], e.fields['folder']]),
    ).toEqual([['engine.refused', 'engine_binary_mismatch', join(enginesDir, aside)]]);
  });

  it('locate: an engine.json naming another commit, or another FLAGS_VERSION, is engine_binary_mismatch', async () => {
    for (const change of [{ commit: OTHER }, { flagsVersion: FLAGS_VERSION + 1 }]) {
      await rm(enginesDir, { recursive: true, force: true });
      const result = await refusedAfter(async (folder) => {
        const path = join(folder, 'engine.json');
        const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
        await chmod(path, 0o600);
        await writeFile(path, JSON.stringify({ ...record, ...change }));
        await chmod(path, 0o400);
      });
      expect(result.error).toBeInstanceOf(EngineFailed);
      expect((result.error as EngineFailed).reason).toBe('engine_binary_mismatch');
      expect((result.error as EngineFailed).detail).toContain(JSON.stringify(Object.values(change)[0]));
      expect(result).toMatchObject({ next: 'built', built: 2 });
    }
  });

  it('locate: an engine.json that parses but records no tools is engine_binary_mismatch', async () => {
    const result = await refusedAfter(async (folder) => {
      const path = join(folder, 'engine.json');
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      Reflect.deleteProperty(record, 'tools');
      await chmod(path, 0o600);
      await writeFile(path, JSON.stringify(record));
      await chmod(path, 0o400);
    });
    expect(result.error).toEqual(
      new EngineFailed(
        'engine_binary_mismatch',
        `${join(enginesDir, FOLDER_NAME, 'engine.json')} of llama-cpp-1.0.0 records no tools`,
      ),
    );
    expect(result).toMatchObject({ next: 'built', built: 2 });
  });

  it('locate: a folder of mode 0755 is engine_folder_unsafe', async () => {
    const result = await refusedAfter((folder) => chmod(folder, 0o755));
    expect(result.error).toEqual(
      new EngineFailed(
        'engine_folder_unsafe',
        `${join(enginesDir, FOLDER_NAME)} is owned by uid ${String(UID)} with mode 755; it must be the daemon's (uid ${String(UID)}) with no group or other permission`,
      ),
    );
    expect(result).toMatchObject({ listing: [aside, 'build-times.json'], next: 'built', built: 2 });
  });

  it("locate: a folder built before the file listed quantize fails R22's comparison of the list, and is built again", async () => {
    const runner = new BuildRunner(clock, ENGINE);
    const engines = store(runner);
    await engines.ensure(ENGINE);
    expect(((await failure(engines.locate(WITH_QUANTIZE))) as EngineFailed).reason).toBe('engine_binary_mismatch');
  });
});

describe('LocalEngineStore, the quantiser (R26, A28)', () => {
  // The owner's answer (d) to `model-builds-engine-sandbox-path`: the paths a host environment's sandbox is given, from
  // the engine files alone and before any engine is built — the very folders `ensure` and `ensurePack` fill.
  it("tools: a host environment's read-only paths are exactly <folder>/bin/llama-quantize and <folder>/convert/ of its own commands' engineTool arguments, before any build", async () => {
    const commands = [
      { name: 'quantise', env: 'h' },
      { name: 'convert', env: 'h' },
      { name: 'other', env: 'g' },
      { name: 'plain', env: 'h' },
    ];
    const tools = new Map([
      [
        'quantise',
        new Map([
          ['quantizer', { engine: WITH_CONVERT, tool: 'quantize' as const }],
          ['own', { engine: PACK_ENGINE, pack: PACK, tool: 'quantize' as const }],
        ]),
      ],
      [
        'convert',
        new Map([
          ['converter', { engine: WITH_CONVERT, tool: 'convert' as const }],
          ['again', { engine: WITH_CONVERT, tool: 'quantize' as const }],
        ]),
      ],
      ['other', new Map([['quantizer', { engine: { ...WITH_QUANTIZE, id: 'g-1.0.0' }, tool: 'quantize' as const }]])],
      ['plain', new Map()],
    ]);
    const paths = hostToolPaths(enginesDir, { commands }, 'h', tools);
    expect(paths).toEqual([
      join(enginesDir, FOLDER_NAME, 'bin', 'llama-quantize'),
      `${join(enginesDir, FOLDER_NAME, 'convert')}/`,
      join(enginesDir, PACK_FOLDER_NAME, 'bin', 'llama-quantize'),
    ]);
    // The folders the store builds into, and nothing built: the paths are computed, never looked up.
    const engines = store(new BuildRunner(clock, WITH_CONVERT));
    expect(paths[0]).toBe(join(engines.folderOf(WITH_CONVERT), 'bin', 'llama-quantize'));
    expect(await readdir(enginesDir).catch((e: unknown) => (e as NodeJS.ErrnoException).code)).toBe('ENOENT');
    expect(hostToolPaths(enginesDir, { commands }, 'none', tools)).toEqual([]);
  });

  it('tools: an engine listing quantize builds both targets, reads both links, keeps bin/llama-quantize and records its sha256', async () => {
    const runner = new BuildRunner(clock, WITH_QUANTIZE);
    const engines = store(runner);
    await engines.ensure(WITH_QUANTIZE);
    expect(runner.lines()).toEqual(expectedLines(stagingOf(runner), ['llama-server', 'llama-quantize']));
    const folder = join(enginesDir, FOLDER_NAME);
    expect((await readdir(join(folder, 'bin'))).sort(byCodeUnit)).toEqual(['llama-quantize', 'llama-server']);
    expect((await stat(join(folder, 'bin', 'llama-quantize'))).mode & 0o777).toBe(0o500);
    const record = JSON.parse(await readFile(join(folder, 'engine.json'), 'utf8')) as { tools: unknown };
    expect(record.tools).toEqual({ quantize: { path: 'bin/llama-quantize', sha256: sha256(QUANTIZE_BYTES) } });
    expect(await engines.tool(WITH_QUANTIZE, 'quantize')).toBe(join(folder, 'bin', 'llama-quantize'));
  });

  it('tools: a quantiser altered by one byte is engine_binary_mismatch; a tool the engine does not list, server included, engine_tool_absent', async () => {
    const engines = store(new BuildRunner(clock, WITH_QUANTIZE));
    await engines.ensure(WITH_QUANTIZE);
    const path = join(enginesDir, FOLDER_NAME, 'bin', 'llama-quantize');
    await chmod(path, 0o700);
    await writeFile(path, 'the llama-quantize a build wrotE');
    await chmod(path, 0o500);
    expect(await failure(engines.tool(WITH_QUANTIZE, 'quantize'))).toEqual(
      new EngineFailed(
        'engine_binary_mismatch',
        `${path} has sha256 ${sha256('the llama-quantize a build wrotE')}, and engine.json records ${sha256(QUANTIZE_BYTES)}`,
      ),
    );
    expect(await failure(engines.tool(ENGINE, 'quantize'))).toEqual(
      new EngineFailed('engine_tool_absent', 'llama-cpp-1.0.0 lists no tool quantize'),
    );
    expect(await failure(engines.tool(WITH_QUANTIZE, 'server' as 'quantize'))).toEqual(
      new EngineFailed('engine_tool_absent', 'llama-cpp-1.0.0 lists no tool server'),
    );
  });

  it("tools: the converter's files copied unchanged to convert/, 0400, each hashed in engine.json, its requirements one traceable file", async () => {
    const runner = new BuildRunner(clock, WITH_CONVERT);
    const engines = store(runner);
    await engines.ensure(WITH_CONVERT);
    const convert = join(enginesDir, FOLDER_NAME, 'convert');
    const requirements = [
      `# ${REQUIREMENTS} at ${COMMIT}, sha256 ${sha256(TREE[REQUIREMENTS] ?? '')}`,
      `# ${LEGACY} at ${COMMIT}, sha256 ${sha256(TREE[LEGACY] ?? '')}`,
      'numpy~=1.26.4',
      'sentencepiece~=0.2.0',
      '',
      'torch~=2.11.0',
      '',
    ].join('\n');
    const kept: Record<string, string> = {
      'conversion/__init__.py': '',
      'conversion/llama.py': 'class Llama: pass\n',
      'convert_hf_to_gguf.py': TREE['convert_hf_to_gguf.py'] ?? '',
      'gguf-py/gguf/__init__.py': TREE['gguf-py/gguf/__init__.py'] ?? '',
      'gguf-py/gguf/constants.py': TREE['gguf-py/gguf/constants.py'] ?? '',
      'requirements-upstream.txt': requirements,
    };
    for (const [path, text] of Object.entries(kept)) {
      expect(await readFile(join(convert, path), 'utf8')).toBe(text);
      expect((await stat(join(convert, path))).mode & 0o777).toBe(0o400);
    }
    const record = JSON.parse(await readFile(join(enginesDir, FOLDER_NAME, 'engine.json'), 'utf8')) as {
      tools: { convert: unknown };
    };
    expect(record.tools.convert).toEqual({
      files: Object.entries(kept).map(([path, text]) => ({ path: `convert/${path}`, sha256: sha256(text) })),
    });
    expect(await engines.tool(WITH_CONVERT, 'convert')).toBe(join(convert, 'convert_hf_to_gguf.py'));
  });

  it('tools: a file added under convert/, one changed by a byte, or one removed is engine_binary_mismatch', async () => {
    const engines = store(new BuildRunner(clock, WITH_CONVERT));
    await engines.ensure(WITH_CONVERT);
    const convert = join(enginesDir, FOLDER_NAME, 'convert');
    const dir = join(convert, 'gguf-py', 'gguf');
    await chmod(dir, 0o700);
    await writeFile(join(dir, 'extra.py'), 'x = 1\n');
    expect(await failure(engines.tool(WITH_CONVERT, 'convert'))).toEqual(
      new EngineFailed(
        'engine_binary_mismatch',
        `${convert} holds convert/gguf-py/gguf/extra.py, which engine.json does not record`,
      ),
    );
    await rm(join(dir, 'extra.py'));
    const constants = join(dir, 'constants.py');
    await chmod(constants, 0o600);
    await writeFile(constants, 'GGUF_MAGIC = 0x46554748\n');
    expect(((await failure(engines.tool(WITH_CONVERT, 'convert'))) as EngineFailed).detail).toBe(
      `${constants} has sha256 ${sha256('GGUF_MAGIC = 0x46554748\n')}, and engine.json records ${sha256(TREE['gguf-py/gguf/constants.py'] ?? '')}`,
    );
    await rm(constants);
    expect(await failure(engines.tool(WITH_CONVERT, 'convert'))).toEqual(
      new EngineFailed(
        'engine_binary_mismatch',
        `${convert} lacks convert/gguf-py/gguf/constants.py, which engine.json records`,
      ),
    );
  });

  it('tools: an included requirements file that includes another, two includes, or a kept file missing from the tree is refused; nothing promoted', async () => {
    const cases: [Record<string, string>, string][] = [
      [
        { [LEGACY]: '-r ./requirements-base.txt\nnumpy\n' },
        `${LEGACY} includes another file (-r ./requirements-base.txt); R26 keeps one included file`,
      ],
      [{ [REQUIREMENTS]: '-r ./a.txt\n-r ./b.txt\n' }, `${REQUIREMENTS} includes 2 files; R26 keeps one included file`],
    ];
    for (const [over, detail] of cases) {
      const runner = new BuildRunner(clock, WITH_CONVERT);
      runner.answers['checkout'] = async (args) => {
        await plantTree(present(args[1]), { ...TREE, ...over });
        return ok();
      };
      expect(await failure(store(runner).ensure(WITH_CONVERT))).toEqual(
        new EngineFailed('engine_source_refused', detail),
      );
      expect(await enginesListing()).toEqual([]);
    }
    const runner = new BuildRunner(clock, WITH_CONVERT);
    runner.answers['checkout'] = async (args) => {
      const rest = Object.fromEntries(Object.entries(TREE).filter(([path]) => !path.startsWith('conversion/')));
      await plantTree(present(args[1]), rest);
      return ok();
    };
    expect(await failure(store(runner).ensure(WITH_CONVERT))).toEqual(
      new EngineFailed('engine_source_refused', `the tree at ${COMMIT} has no conversion, which the converter keeps`),
    );
    expect(await enginesListing()).toEqual([]);
  });
});

describe('LocalEngineStore, a pack engine (R27, A29)', () => {
  /** The build notes' commands for a pack's engine: its tools' targets alone, and the quantiser's version line. */
  function packLines(staging: string): string[] {
    const build = `${staging}/build`;
    const lines = expectedLines(staging, ['llama-quantize']);
    return [
      ...lines.slice(0, -1),
      `${build}/bin/llama-quantize ${staging}/tmp/absent.gguf ${staging}/tmp/absent-out.gguf Q4_K_M`,
    ];
  }

  it('pack engine: builds into <pack id>.<id>-<commit12>/ the one target llama-quantize, its version read on a file that does not exist; no llama-server; a second ensure builds nothing', async () => {
    const runner = new BuildRunner(clock, PACK_ENGINE);
    const engines = store(runner);
    const folder = join(enginesDir, PACK_FOLDER_NAME);
    expect(await engines.ensurePack(PACK, PACK_ENGINE)).toEqual({ path: folder, status: 'built', seconds: 0 });
    const staging = stagingOf(runner);
    expect(staging).toMatch(new RegExp(`^${enginesDir}/\\.staging-4242-trainer\\.tools-1\\.0\\.0-[0-9a-f]{12}$`));
    expect(runner.lines()).toEqual(packLines(staging));
    expect(await enginesListing()).toEqual(['build-times.json', PACK_FOLDER_NAME]);
    expect(JSON.parse(await readFile(join(enginesDir, 'build-times.json'), 'utf8'))).toEqual({
      'trainer.tools-1.0.0': 0,
    });
    expect((await readdir(join(folder, 'bin'))).sort(byCodeUnit)).toEqual(['llama-quantize']);
    expect((await stat(join(folder, 'bin', 'llama-quantize'))).mode & 0o777).toBe(0o500);
    expect(JSON.parse(await readFile(join(folder, 'engine.json'), 'utf8'))).toEqual({
      id: 'tools-1.0.0',
      pack: 'trainer',
      repo: 'ggml-org/llama.cpp',
      commit: COMMIT,
      cmake: ['-DGGML_METAL=ON', '-DGGML_NATIVE=ON'],
      flagsVersion: FLAGS_VERSION,
      compiler: 'Apple clang version 21.0.0 (clang-2100.4.1.1)',
      cmakeVersion: '4.4.0',
      reportedVersion: 'version: 1.0.0 (build 7123, commit b1b770d90)',
      tools: { quantize: { path: 'bin/llama-quantize', sha256: sha256(QUANTIZE_BYTES) } },
      builtAt: '2026-11-26T12:00:00.000Z',
      seconds: { fetch: 0, configure: 0, build: 0 },
    });
    expect(await readFile(join(home, 'logs', 'engine-trainer.tools-1.0.0.log'), 'utf8')).toContain('== version ==');
    expect(logger.entries.filter((e) => e.event === 'engine.built')).toEqual([
      {
        level: 'info',
        event: 'engine.built',
        fields: { engine: 'trainer.tools-1.0.0', commit: COMMIT, seconds: 0 },
      },
    ]);
    const commands = runner.calls.length;
    expect(await engines.ensurePack(PACK, PACK_ENGINE)).toEqual({ path: folder, status: 'found', seconds: 0 });
    expect(await engines.packTool(PACK, PACK_ENGINE, 'quantize')).toBe(join(folder, 'bin', 'llama-quantize'));
    expect(runner.calls).toHaveLength(commands);
    // The harness's engine of the same id and commit is another folder, untouched by the pack's.
    expect(await failure(engines.locate(PACK_ENGINE))).toEqual(
      new EngineFailed(
        'engine_binary_mismatch',
        `${join(enginesDir, 'tools-1.0.0-' + COMMIT.slice(0, 12))} is missing`,
      ),
    );
  });

  it("pack engine: the caller's stop signal reaches every command of a pack engine's build, and its abort ends it with the stop's reason (R24; the second short review's R1-MOCK-001)", async () => {
    const runner = new BuildRunner(clock, PACK_ENGINE);
    const stop = new AbortController();
    const reason = new Error('the daemon is stopping');
    runner.answers['build'] = () => {
      stop.abort(reason);
      return reason;
    };
    const error = await failure(store(runner).ensurePack(PACK, PACK_ENGINE, undefined, stop.signal));
    expect(error).toBe(reason);
    expect(runner.calls.map((c) => BuildRunner.keyOf(c.command, c.args)).at(-1)).toBe('build');
    expect(runner.calls.filter((c) => c.options.signal !== stop.signal)).toEqual([]);
    expect(await enginesListing()).toEqual([]);
  });

  it('pack engine: a quantiser version line naming another commit, an exit other than 1, or an output it wrote is engine_binary_mismatch; nothing promoted', async () => {
    const quantize = `.staging-4242-trainer.tools-1.0.0-`;
    const cases: { answer: Answer; detail: (binary: string, staging: string) => string }[] = [
      {
        answer: () => ({ code: 1, stdout: '', stderr: 'version: 1.0.0 (build 7123, commit 0123456)\n' }),
        detail: (binary) =>
          `${binary} reports "version: 1.0.0 (build 7123, commit 0123456)", not a prefix of ${COMMIT}`,
      },
      {
        answer: () => ({ code: 0, stdout: '', stderr: 'version: 1.0.0 (build 7123, commit b1b770d90)\n' }),
        detail: (binary) => `${binary} on a file that does not exist exited 0, not 1`,
      },
      {
        // A crash: 128 + SIGABRT.
        answer: () => ({ code: 134, stdout: '', stderr: 'version: 1.0.0 (build 7123, commit b1b770d90)\n' }),
        detail: (binary) => `${binary} on a file that does not exist exited 134, not 1`,
      },
      {
        answer: async (args) => {
          await writeFile(present(args[1]), 'a GGUF it should not have written');
          return { code: 1, stdout: '', stderr: 'version: 1.0.0 (build 7123, commit b1b770d90)\n' };
        },
        detail: (binary, staging) => `${binary} wrote ${staging}/tmp/absent-out.gguf from a file that does not exist`,
      },
    ];
    for (const { answer, detail } of cases) {
      const runner = new BuildRunner(clock, PACK_ENGINE);
      runner.answers['quantize version'] = answer;
      const error = await failure(store(runner).ensurePack(PACK, PACK_ENGINE));
      const staging = stagingOf(runner);
      expect(staging).toContain(quantize);
      expect(error).toEqual(
        new EngineFailed('engine_binary_mismatch', detail(`${staging}/build/bin/llama-quantize`, staging)),
      );
      expect(await enginesListing()).toEqual([]);
    }
  });

  it('pack engine: one that lists no quantize is engine_tool_absent, and a pack id outside the module id pattern is refused; neither runs a command', async () => {
    const runner = new BuildRunner(clock, PACK_ENGINE);
    const engines = store(runner);
    const convertOnly: Engine = { ...PACK_ENGINE, tools: ['convert'] };
    expect(await failure(engines.ensurePack(PACK, convertOnly))).toEqual(
      new EngineFailed(
        'engine_tool_absent',
        'trainer.tools-1.0.0 is a pack engine and lists no quantize, whose version line checks its build (R27)',
      ),
    );
    expect(await failure(engines.ensurePack('../x', PACK_ENGINE))).toEqual(
      new Error(`the pack id "../x" does not match ${String(/^[a-z][a-z0-9_]{0,31}$/)}`),
    );
    expect(runner.calls).toEqual([]);
  });

  it('pack engine: at each use of a tool, a quantiser or converter file changed by a byte, or a bin/llama-server put beside them, is engine_binary_mismatch and the folder moved aside', async () => {
    const both: Engine = { ...PACK_ENGINE, tools: ['quantize', 'convert'] };
    const folder = join(enginesDir, PACK_FOLDER_NAME);
    const spoilers: { spoil: () => Promise<void>; detail: string }[] = [
      {
        spoil: async () => {
          const path = join(folder, 'bin', 'llama-quantize');
          await chmod(path, 0o700);
          await writeFile(path, 'the llama-quantize a build wrotE');
          await chmod(path, 0o500);
        },
        detail: `${join(folder, 'bin', 'llama-quantize')} has sha256 ${sha256('the llama-quantize a build wrotE')}, and engine.json records ${sha256(QUANTIZE_BYTES)}`,
      },
      {
        spoil: async () => {
          const path = join(folder, 'convert', 'conversion', 'llama.py');
          await chmod(join(folder, 'convert', 'conversion'), 0o700);
          await chmod(path, 0o600);
          await writeFile(path, 'class Llama: pasS\n');
          await chmod(path, 0o400);
        },
        detail: `${join(folder, 'convert', 'conversion', 'llama.py')} has sha256 ${sha256('class Llama: pasS\n')}, and engine.json records ${sha256('class Llama: pass\n')}`,
      },
      {
        spoil: async () => {
          await chmod(join(folder, 'bin'), 0o700);
          await writeFile(join(folder, 'bin', 'llama-server'), SERVER_BYTES);
          await chmod(join(folder, 'bin', 'llama-server'), 0o500);
        },
        detail: `${join(folder, 'bin', 'llama-server')} is present, and a pack's engine keeps no server (R27)`,
      },
    ];
    for (const [index, { spoil, detail }] of spoilers.entries()) {
      const runner = new BuildRunner(clock, both);
      const engines = store(runner);
      await engines.ensurePack(PACK, both);
      await spoil();
      clock.t += 1;
      // Either tool's use checks every tool's sha256.
      const name = index % 2 === 0 ? 'convert' : 'quantize';
      expect(await failure(engines.packTool(PACK, both, name))).toEqual(
        new EngineFailed('engine_binary_mismatch', detail),
      );
      expect(await enginesListing()).toEqual([`.refused-${PACK_FOLDER_NAME}-${String(clock.t)}`, 'build-times.json']);
      await rm(enginesDir, { recursive: true, force: true });
    }
  });

  it("pack engine: a tool the pack's engine does not list is engine_tool_absent; packTool on a harness engine's record is engine_binary_mismatch", async () => {
    const runner = new BuildRunner(clock, PACK_ENGINE);
    const engines = store(runner);
    await engines.ensurePack(PACK, PACK_ENGINE);
    expect(await failure(engines.packTool(PACK, PACK_ENGINE, 'convert'))).toEqual(
      new EngineFailed('engine_tool_absent', 'trainer.tools-1.0.0 lists no tool convert'),
    );
    // A record without `pack`, as the harness writes, in the pack's folder: R22's comparison refuses it.
    const path = join(enginesDir, PACK_FOLDER_NAME, 'engine.json');
    const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    Reflect.deleteProperty(record, 'pack');
    await chmod(path, 0o600);
    await writeFile(path, JSON.stringify(record));
    await chmod(path, 0o400);
    const error = await failure(engines.packTool(PACK, PACK_ENGINE, 'quantize'));
    expect(error).toBeInstanceOf(EngineFailed);
    expect((error as EngineFailed).reason).toBe('engine_binary_mismatch');
    // The whole detail: the record without `pack` and the engine with it, the half R22 compares, side by side.
    const compared = { commit: COMMIT, cmake: PACK_ENGINE.cmake, flagsVersion: 1, tools: ['quantize'] };
    expect((error as EngineFailed).detail).toBe(
      `${path} records ${JSON.stringify({ id: 'tools-1.0.0', ...compared })}, and the engine is ${JSON.stringify({ id: 'tools-1.0.0', pack: PACK, ...compared })}`,
    );
  });
});
