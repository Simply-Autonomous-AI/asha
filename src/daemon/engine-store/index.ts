// The engine store (docs/plans/archive/model-builds.md R7–R10, R22, R23, R26, R27): builds an engine — a llama.cpp commit named by
// an `engines/<id>.json` — once on this machine, from its commit's own tree, into `ASHA_HOME/engines/<id>-<commit12>/`,
// and checks that folder before every use. Every command goes through the injected runner with an exact environment and
// a group kill (R24), each tool named by its absolute path; the source is checked before anything of it is checked out
// or run, the configuration and the build tree after, and the binary's links before it is promoted by one rename. A
// folder that fails its check is moved aside and built again at the next ensure. Modelled on HuggingFaceModelStore: the
// pid lock, the staging name, the leftover sweep and the atomic rename. A pack's own engine (R27) is built the same way
// into `<pack id>.<id>-<commit12>/`, its tools alone and no server, its quantiser's version line checked in its place.

import { createHash, randomBytes } from 'node:crypto';
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';

import type { Engine, PackEngineTools } from '../definitions/index.js';
import type { Logger } from '../log.js';
import { CommandNotFound, CommandTimedOut, LockHeld, acquirePidLock } from '../process/index.js';
import type { CommandResult, CommandRunner } from '../process/index.js';
import { MODULE_ID_PATTERN } from '../../shared/modules.js';
import { byCodeUnit } from '../../shared/order.js';

/**
 * The configure's fixed flags, in this order, before the engine's own (R8; the build notes' "The fixed flags"): the
 * build type, the compilers and a static build; every download either tree can make switched off; OpenSSL, OpenMP,
 * ccache, RPC and loadable backends off; the Metal library embedded; Homebrew's two prefixes ignored.
 */
export const FIXED_FLAGS: readonly string[] = [
  '-DCMAKE_BUILD_TYPE=Release',
  '-DCMAKE_C_COMPILER=/usr/bin/cc',
  '-DCMAKE_CXX_COMPILER=/usr/bin/c++',
  '-DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew;/usr/local',
  '-DBUILD_SHARED_LIBS=OFF',
  '-DFETCHCONTENT_FULLY_DISCONNECTED=ON',
  '-DLLAMA_BUILD_TESTS=OFF',
  '-DLLAMA_BUILD_EXAMPLES=OFF',
  '-DLLAMA_OPENSSL=OFF',
  '-DLLAMA_USE_PREBUILT_UI=OFF',
  '-DLLAMA_BUILD_UI=OFF',
  '-DLLAMA_CONNECT=OFF',
  '-DLLAMA_LLGUIDANCE=OFF',
  '-DLLAMA_BUILD_BORINGSSL=OFF',
  '-DLLAMA_BUILD_LIBRESSL=OFF',
  '-DGGML_OPENMP=OFF',
  '-DGGML_OPENMP_FETCH=OFF',
  '-DGGML_CCACHE=OFF',
  '-DGGML_BACKEND_DL=OFF',
  '-DGGML_RPC=OFF',
  '-DGGML_CPU_KLEIDIAI=OFF',
  '-DGGML_METAL_EMBED_LIBRARY=ON',
];

/** Raised whenever FIXED_FLAGS changes, so that a folder built with another list fails R22's check and is rebuilt. */
export const FLAGS_VERSION = 1;

/** Why an engine could not be made ready (R9). */
export type EngineFailure =
  | 'engine_toolchain_missing'
  | 'engine_platform_unsupported'
  | 'engine_commit_mismatch'
  | 'engine_source_refused'
  | 'engine_build_failed'
  | 'engine_build_timeout'
  | 'engine_build_networked'
  | 'engine_links_outside_system'
  | 'engine_binary_mismatch'
  | 'engine_folder_unsafe'
  | 'engine_tool_absent';

/** An engine that could not be built, or whose folder failed its check (R9): its reason, and a detail naming what. */
export class EngineFailed extends Error {
  constructor(
    readonly reason: EngineFailure,
    readonly detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = 'EngineFailed';
  }
}

/** The tools an engine may build beside its server (R26). */
type ToolName = 'quantize' | 'convert';

export interface EngineStore {
  /** Builds when absent; checks when present (R7, R22). Called by prepareModels alone. */
  ensure(
    engine: Engine,
    /** Called once, before the first build command, with the last build's seconds on this machine (R13). */
    onBuilding?: (lastSeconds: number | undefined) => void,
    /**
     * The daemon's stop (R24): given to every command of a build, so its abort kills the running command's group and
     * the build rejects with the signal's reason. A second ensure joining a build in flight shares the first's.
     */
    signal?: AbortSignal,
  ): Promise<{ readonly path: string; readonly status: 'built' | 'found'; readonly seconds: number }>;
  /** Checks and never builds (R22). Called by ensureServing at every start. */
  locate(engine: Engine): Promise<string>;
  /** The absolute path of a tool the engine file lists, after R22's checks and its own hash (R26). */
  tool(engine: Engine, name: ToolName): Promise<string>;
  /**
   * A pack's own engine, for tools (R27): built when absent into `<pack id>.<id>-<commit12>/`, its tools' targets
   * alone, and checked when present; its path is the folder, since it has no server.
   */
  ensurePack(
    pack: string,
    engine: Engine,
    onBuilding?: (lastSeconds: number | undefined) => void,
    /** The daemon's stop (R24), as {@link ensure}'s. */
    signal?: AbortSignal,
  ): Promise<{ readonly path: string; readonly status: 'built' | 'found'; readonly seconds: number }>;
  /** A tool of a pack's engine, after R22's checks of the folder and the sha256 of every tool (R27). */
  packTool(pack: string, engine: Engine, name: ToolName): Promise<string>;
}

/** The three steps' bounds (R9), constants until step 8a sets them from measurement. */
const FETCH_BOUND_MS = 600_000;
const CONFIGURE_BOUND_MS = 300_000;
const BUILD_BOUND_MS = 3_600_000;
export const BUILD_BOUNDS_MS = { fetch: FETCH_BOUND_MS, configure: CONFIGURE_BOUND_MS, build: BUILD_BOUND_MS } as const;
/**
 * The bound on each other command: a toolchain's `--version`, `otool -L`, the binary's `--version`. R9 bounds the
 * three long steps only; each of these answers in well under a second (an implementing reading, 2026-11-26).
 */
const QUICK_BOUND_MS = 60_000;

const GIT = '/usr/bin/git';
const CXX = '/usr/bin/c++';
const OTOOL = '/usr/bin/otool';
/** Where cmake is looked for, in this order (R8): Homebrew's two prefixes, and never the daemon's PATH. */
const CMAKE_CANDIDATES: readonly string[] = ['/opt/homebrew/bin/cmake', '/usr/local/bin/cmake'];
/** The oldest cmake the two trees build with: 3.23 (R8). */
const CMAKE_MIN_MAJOR = 3;
const CMAKE_MIN_MINOR = 23;
const CMAKE_MIN: readonly [number, number] = [CMAKE_MIN_MAJOR, CMAKE_MIN_MINOR];
const UPSTREAM_URL = 'https://github.com/ggml-org/llama.cpp.git';

/** The proxies every command after the fetch is given (R8): a fetch made through git or cmake fails at once. */
const DEAD_PROXY = 'http://127.0.0.1:9';
const PROXIES = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] as const;

/** What a build tree must not hold, after the configure and after the build (R23). */
const NETWORKED_NAMES: readonly string[] = ['_deps', 'dist.tar.gz', 'dist.tar.gz.sha256'];
const NETWORKED_ENDINGS: readonly string[] = ['.tar.gz', '.tgz', '.zip', '.exe'];
/** What a step's log must not hold (R23): the lines those two trees print when they fetch. */
const NETWORKED_LINES: readonly string[] = [
  'UI: downloading',
  'Fetching BoringSSL',
  'Fetching LibreSSL',
  'Populating ',
  'Cloning into',
];

/**
 * A staging folder: `.staging-<pid>-<id>-<12 hex>`, so the sweep can tell a live build's from a dead one's. Matches
 * `.staging-4242-llama-cpp-1.0.0-0123456789ab`; not `.staging-python-0123456789ab` (no pid) or `.lock-llama-cpp-1.0.0`.
 */
const STAGING = /^\.staging-(\d+)-.+-[0-9a-f]{12}$/;
/** How many of the log's last lines a failed configure or build reports (R9). */
const LOG_TAIL_LINES = 40;
/** The paths a binary may link to (R10). */
const SYSTEM_PREFIXES: readonly string[] = ['/usr/lib/', '/System/Library/'];
const MODE_FOLDER = 0o700;
const MODE_BINARY = 0o500;
const MODE_RECORD = 0o400;
const GROUP_OR_OTHER = 0o077;
const PERMISSION_BITS = 0o777;
const OCTAL = 8;
const MS_PER_S = 1000;
/** A folder's name holds the commit's first twelve characters; a staging or temporary name, twelve random hex. */
const COMMIT_PREFIX = 12;
const RANDOM_BYTES = 6;
const JSON_INDENT = 2;

/** A kept file of the converter: its path from the engine's folder (`convert/...`) and its sha256. */
interface KeptFile {
  readonly path: string;
  readonly sha256: string;
}

/** What the converter keeps of the tree, copied unchanged to `convert/` (R26). */
const CONVERTER_KEPT: readonly string[] = ['convert_hf_to_gguf.py', 'gguf-py/gguf', 'conversion'];
/** The tree's requirements file for the converter, kept with the one file it includes as one (R26). */
const CONVERTER_REQUIREMENTS = 'requirements/requirements-convert_hf_to_gguf.txt';
const UPSTREAM_REQUIREMENTS = 'requirements-upstream.txt';
/** A requirements line that includes another file: `-r ./requirements-convert_legacy_llama.txt`; not `-c x.txt`. */
const INCLUDE = /^-r\s+(\S+)\s*$/;

/** What `engine.json` records of a build (the build notes' "On the machine"). */
interface BuiltRecord {
  readonly id: string;
  /** A pack's engine only (R27): the pack that ships it. */
  readonly pack?: string;
  readonly repo: string;
  readonly commit: string;
  readonly cmake: readonly string[];
  readonly flagsVersion: number;
  readonly compiler: string;
  readonly cmakeVersion: string;
  /** The server's line; for a pack's engine, the quantiser's (R27). */
  readonly reportedVersion: string;
  /** The server's sha256; a pack's engine, which has no server, records none (R27). */
  readonly binarySha256?: string;
  readonly tools: {
    readonly quantize?: { readonly path: string; readonly sha256: string };
    readonly convert?: { readonly files: readonly KeptFile[] };
  };
  readonly builtAt: string;
  readonly seconds: { readonly fetch: number; readonly configure: number; readonly build: number };
}

export interface LocalEngineStoreProps {
  /** `ASHA_HOME/engines`. */
  readonly enginesDir: string;
  /** `ASHA_HOME/logs`, where `engine-<id>.log` is written. */
  readonly logsDir: string;
  readonly runner: CommandRunner;
  readonly logger: Logger;
  /** The daemon's pid, in the lock and the staging folder's name. */
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  /** The daemon's user, which must own every engine folder and its files (R22). */
  readonly uid: number;
  /** `process.platform` and `process.arch`: macOS on Apple Silicon only (R8). */
  readonly platform: string;
  readonly arch: string;
  /** The build's `-j` (os.availableParallelism()). */
  readonly parallelism: number;
  /** The clock: milliseconds since the epoch. */
  readonly now: () => number;
}

/** A command's output, standard output then standard error, as the engine's log keeps it. */
function output(result: CommandResult): string {
  return `${result.stdout}${result.stderr}`;
}

function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Writes `path` and syncs it, so that a promoted folder never names an unwritten record. */
async function writeSynced(path: string, text: string): Promise<void> {
  const handle = await open(path, 'w');
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncFolder(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The cmake version a `cmake --version` printed — `cmake version 4.4.0` gives `4.4.0`; `cmake 4` gives none. */
function cmakeVersionOf(text: string): string | undefined {
  return /^cmake version (\d+\.\d+(?:\.\d+)?)/m.exec(text)?.[1];
}

function atLeast(version: string, [major, minor]: readonly [number, number]): boolean {
  const [a = 0, b = 0] = version.split('.').map(Number);
  return a > major || (a === major && b >= minor);
}

/**
 * Each path an `otool -L` output names, its first line (the file's own name) skipped (R10): the line
 * `\t/usr/lib/libc++.1.dylib (compatibility version 1.0.0, current version 1900.180.0)` gives `/usr/lib/libc++.1.dylib`.
 */
function linkedPaths(text: string): string[] {
  return text
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => line.replace(/ \(compatibility version .*\)$/, ''));
}

/** Every name under `dir`, folders included, as paths from `dir`. */
async function treeNames(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1)).sort(byCodeUnit);
}

/** The first thing in a build tree that shows a fetch (R23), or undefined. */
async function networkedInTree(build: string): Promise<string | undefined> {
  for (const path of await treeNames(build)) {
    const name = path.split('/').at(-1) ?? path;
    if (NETWORKED_NAMES.includes(name) || NETWORKED_ENDINGS.some((ending) => name.endsWith(ending)))
      return `the build tree holds ${path}`;
  }
  return undefined;
}

/** The first line of a step's log that shows a fetch (R23), or undefined. */
function networkedInLog(text: string): string | undefined {
  const line = text.split('\n').find((candidate) => NETWORKED_LINES.some((marker) => candidate.includes(marker)));
  return line === undefined ? undefined : `the log holds the line ${JSON.stringify(line)}`;
}

/** A flag's name and value: `-DNAME=value`. */
function flagParts(flag: string): readonly [string, string] {
  const equals = flag.indexOf('=');
  return [flag.slice('-D'.length, equals), flag.slice(equals + 1)];
}

/** The fixed flags R23 reads back from the cache: every one but the four `CMAKE_` lines and `FETCHCONTENT_`. */
const CACHED_FLAGS = FIXED_FLAGS.map(flagParts).filter(
  ([name]) => !name.startsWith('CMAKE_') && !name.startsWith('FETCHCONTENT_'),
);

/**
 * What the store builds: an engine, the harness's or a pack's (R27), and the name its folder, lock, staging folder,
 * log and build time are keyed by — the engine's id, or `<pack id>.<id>`.
 */
interface Target {
  readonly engine: Engine;
  readonly pack: string | undefined;
  readonly name: string;
}

/** The build's targets (R26, R27): the server unless the engine is a pack's, and the quantiser when it is listed. */
function targetsOf(target: Target): string[] {
  const quantize = target.engine.tools?.includes('quantize') === true ? ['llama-quantize'] : [];
  return target.pack === undefined ? ['llama-server', ...quantize] : quantize;
}

/** The type the quantiser is given when run for its version line on an input that does not exist (R27). */
const VERSION_RUN_TYPE = 'Q4_K_M';
/** The exit status llama-quantize gives when it cannot open its input. */
const QUANTIZE_OPEN_FAILED = 1;

/** The commit a version line names: llama.cpp prints `version: <v> (build <n>, commit <hash>)` (common/build-info.cpp.in:33 at b1b770d9). */
function versionCommit(line: string): string | undefined {
  return /^version: \S+ \(build \d+, commit ([0-9a-f]{7,40})\)$/.exec(line)?.[1];
}

/** The line of a command's output that starts `version:`, else its first line. */
function versionLine(said: string): string {
  return said.split('\n').find((candidate) => candidate.startsWith('version:')) ?? said.split('\n')[0] ?? '';
}

/** A step of a build, as its log heads it and its failures name it. */
type Step = 'toolchain' | 'tag' | 'fetch' | 'source' | 'checkout' | 'configure' | 'build' | 'links' | 'version';

/** How a build of one engine runs: its staging folder, its two environments, its log, and its runner. */
interface Build {
  readonly engine: Engine;
  readonly target: Target;
  readonly staging: string;
  readonly log: string;
  /** R8's environment, up to and including the fetch. */
  readonly fetchEnv: Readonly<Record<string, string>>;
  /** And every command after the fetch: the same, and the five proxies. */
  readonly laterEnv: Readonly<Record<string, string>>;
  /** The caller's stop, given to every command (R24); absent for a pack's build. */
  readonly signal: AbortSignal | undefined;
}

export class LocalEngineStore implements EngineStore {
  /** Each ensure in flight, by the folder it fills: a second ensure of an engine being built shares the first (R7). */
  private readonly inFlight = new Map<string, ReturnType<EngineStore['ensure']>>();

  constructor(private readonly props: LocalEngineStoreProps) {}

  /** The engine's folder: `<engines>/<id>-<first 12 of commit>`. */
  folderOf(engine: Engine): string {
    return this.folderFor(harnessTarget(engine));
  }

  ensure(
    engine: Engine,
    onBuilding?: (lastSeconds: number | undefined) => void,
    signal?: AbortSignal,
  ): ReturnType<EngineStore['ensure']> {
    return this.ensureTarget(harnessTarget(engine), onBuilding, signal);
  }

  async locate(engine: Engine): Promise<string> {
    const target = harnessTarget(engine);
    await this.located(target);
    return join(this.folderFor(target), 'bin', 'llama-server');
  }

  async tool(engine: Engine, name: ToolName): Promise<string> {
    return this.toolOf(harnessTarget(engine), name);
  }

  async ensurePack(
    pack: string,
    engine: Engine,
    onBuilding?: (lastSeconds: number | undefined) => void,
    signal?: AbortSignal,
  ): ReturnType<EngineStore['ensure']> {
    const target = packTarget(pack, engine);
    // The quantiser's version line is what shows a pack's build came from its checkout (R27, the owner's answer (a)).
    if (engine.tools?.includes('quantize') !== true)
      throw new EngineFailed(
        'engine_tool_absent',
        `${target.name} is a pack engine and lists no quantize, whose version line checks its build (R27)`,
      );
    return this.ensureTarget(target, onBuilding, signal);
  }

  async packTool(pack: string, engine: Engine, name: ToolName): Promise<string> {
    return this.toolOf(packTarget(pack, engine), name);
  }

  /** The target's folder: `<engines>/<name>-<first 12 of commit>`. */
  private folderFor(target: Target): string {
    return folderIn(this.props.enginesDir, target);
  }

  private ensureTarget(
    target: Target,
    onBuilding: ((lastSeconds: number | undefined) => void) | undefined,
    signal: AbortSignal | undefined,
  ): ReturnType<EngineStore['ensure']> {
    const folder = this.folderFor(target);
    let filling = this.inFlight.get(folder);
    if (filling === undefined) {
      filling = this.ensureFolder(target, folder, onBuilding, signal).finally(() => {
        this.inFlight.delete(folder);
      });
      this.inFlight.set(folder, filling);
    }
    return filling;
  }

  /** R22's checks of the target's folder; a folder that fails them is moved aside. */
  private async located(target: Target): Promise<void> {
    const folder = this.folderFor(target);
    try {
      await this.check(target, folder);
    } catch (error) {
      if (error instanceof EngineFailed && (await exists(folder))) await this.moveAside(target, folder, error);
      throw error;
    }
  }

  /** What ensure returns for a present folder: the server's path, or a pack's folder (R27). */
  private pathOf(target: Target, folder: string): string {
    return target.pack === undefined ? join(folder, 'bin', 'llama-server') : folder;
  }

  private async toolOf(target: Target, name: ToolName): Promise<string> {
    // `name` is typed; a name cast past it (`server`) is one no engine lists, refused as such (R26).
    if (target.engine.tools?.includes(name) !== true)
      throw new EngineFailed('engine_tool_absent', `${target.name} lists no tool ${name}`);
    await this.located(target);
    if (name === 'convert') return this.converterChecked(target);
    return this.quantizerChecked(target);
  }

  /** `bin/llama-quantize` hashed again against `engine.json` (R26): its path. */
  private async quantizerChecked(target: Target): Promise<string> {
    const folder = this.folderFor(target);
    const record = await this.record(target, folder);
    const path = join(folder, 'bin', 'llama-quantize');
    const kept = record.tools.quantize;
    let actual: string | undefined;
    try {
      actual = sha256(await readFile(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (kept === undefined || actual !== kept.sha256)
      throw new EngineFailed(
        'engine_binary_mismatch',
        `${path} has sha256 ${actual ?? 'none'}, and engine.json records ${kept?.sha256 ?? 'none'}`,
      );
    return path;
  }

  /** ensure's work for `folder`: found and checked, or built; one record at error for any failure. */
  private async ensureFolder(
    target: Target,
    folder: string,
    onBuilding: ((lastSeconds: number | undefined) => void) | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ path: string; status: 'built' | 'found'; seconds: number }> {
    const { engine } = target;
    const found = async (): Promise<{ path: string; status: 'found'; seconds: number }> => {
      await this.located(target);
      return { path: this.pathOf(target, folder), status: 'found', seconds: 0 };
    };
    if (await exists(folder)) return found();
    if (this.props.platform !== 'darwin' || this.props.arch !== 'arm64')
      throw this.failed(
        target,
        new EngineFailed(
          'engine_platform_unsupported',
          `${engine.id} builds on macOS on Apple Silicon, not ${this.props.platform} ${this.props.arch}`,
        ),
      );
    await mkdir(this.props.enginesDir, { recursive: true });
    const release = await acquirePidLock({
      file: join(this.props.enginesDir, `.lock-${target.name}`),
      pid: this.props.pid,
      isAlive: this.props.isAlive,
      logger: this.props.logger,
    });
    try {
      await this.removeLeftovers();
      if (await exists(folder)) return await found();
      const staging = join(
        this.props.enginesDir,
        `.staging-${String(this.props.pid)}-${target.name}-${randomBytes(RANDOM_BYTES).toString('hex')}`,
      );
      try {
        const seconds = await this.build(target, staging, folder, onBuilding, signal);
        return { path: this.pathOf(target, folder), status: 'built', seconds };
      } catch (error) {
        throw this.failed(target, error);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    } finally {
      await release();
    }
  }

  /** A failure, logged once at error: a refused source or build as `engine.refused`, any other as `engine.build_failed`. */
  private failed(target: Target, error: unknown): unknown {
    if (error instanceof LockHeld) return error;
    const reason = error instanceof EngineFailed ? error.reason : undefined;
    const refused =
      reason !== undefined &&
      !['engine_toolchain_missing', 'engine_build_failed', 'engine_build_timeout'].includes(reason);
    this.props.logger.error(refused ? 'engine.refused' : 'engine.build_failed', {
      engine: target.name,
      reason: reason ?? 'error',
      error,
    });
    return error;
  }

  /** The staging folders of builds whose process is dead, removed, each logged `engine.staging_removed` at warn. */
  private async removeLeftovers(): Promise<void> {
    for (const name of (await readdir(this.props.enginesDir)).sort(byCodeUnit)) {
      const match = STAGING.exec(name);
      if (match === null || this.props.isAlive(Number(match[1]))) continue;
      const path = join(this.props.enginesDir, name);
      await rm(path, { recursive: true, force: true });
      this.props.logger.warn('engine.staging_removed', { path });
    }
  }

  /** The whole build into `staging`, promoted to `folder`: its seconds, fetch to rename (R7). */
  private async build(
    target: Target,
    staging: string,
    folder: string,
    onBuilding: ((lastSeconds: number | undefined) => void) | undefined,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    const { engine } = target;
    const started = this.props.now();
    for (const sub of ['home', 'tmp']) await mkdir(join(staging, sub), { recursive: true });
    await mkdir(this.props.logsDir, { recursive: true });
    const log = join(this.props.logsDir, `engine-${target.name}.log`);
    await writeFile(log, '');
    const fetchEnv = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: join(staging, 'home'),
      TMPDIR: join(staging, 'tmp'),
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    };
    const laterEnv = { ...fetchEnv, ...Object.fromEntries(PROXIES.map((name) => [name, DEAD_PROXY])) };
    const build: Build = { engine, target, staging, log, fetchEnv, laterEnv, signal };
    onBuilding?.(await this.lastSeconds(target));
    const { cmake, cmakeVersion, compiler } = await this.toolchain(build);
    const fetchStarted = this.props.now();
    await this.fetchSource(build);
    const fetched = this.props.now();
    await this.configure(build, cmake);
    const configured = this.props.now();
    await this.compile(build, cmake);
    const built = this.props.now();
    const binaries = targetsOf(target).map((name) => join(staging, 'build', 'bin', name));
    for (const binary of binaries) await this.checkLinks(build, binary);
    const reportedVersion =
      target.pack === undefined
        ? await this.checkVersion(build, join(staging, 'build', 'bin', 'llama-server'))
        : await this.checkQuantizerVersion(build, join(staging, 'build', 'bin', 'llama-quantize'));
    const converter = engine.tools?.includes('convert') === true ? await this.keepConverter(build) : undefined;
    // The binaries kept, the trees removed, the record written and synced, the modes set, one rename.
    await mkdir(join(staging, 'bin'));
    for (const binary of binaries) await rename(binary, join(staging, 'bin', binary.split('/').at(-1) ?? binary));
    for (const sub of ['src', 'build', 'home', 'tmp']) await rm(join(staging, sub), { recursive: true, force: true });
    const server = target.pack === undefined ? await readFile(join(staging, 'bin', 'llama-server')) : undefined;
    const quantize =
      engine.tools?.includes('quantize') === true ? await readFile(join(staging, 'bin', 'llama-quantize')) : undefined;
    const whole = (ms: number): number => Math.round(ms / MS_PER_S);
    const seconds = {
      fetch: whole(fetched - fetchStarted),
      configure: whole(configured - fetched),
      build: whole(built - configured),
    };
    const record: BuiltRecord = {
      id: engine.id,
      ...(target.pack === undefined ? {} : { pack: target.pack }),
      repo: engine.repo,
      commit: engine.commit,
      cmake: engine.cmake,
      flagsVersion: FLAGS_VERSION,
      compiler,
      cmakeVersion,
      reportedVersion,
      ...(server === undefined ? {} : { binarySha256: sha256(server) }),
      tools: {
        ...(quantize === undefined ? {} : { quantize: { path: 'bin/llama-quantize', sha256: sha256(quantize) } }),
        ...(converter === undefined ? {} : { convert: { files: converter } }),
      },
      builtAt: new Date(this.props.now()).toISOString(),
      seconds,
    };
    await writeSynced(join(staging, 'engine.json'), `${JSON.stringify(record, null, JSON_INDENT)}\n`);
    for (const name of await readdir(join(staging, 'bin'))) await chmod(join(staging, 'bin', name), MODE_BINARY);
    if (converter !== undefined) await setTreeModes(join(staging, 'convert'));
    await chmod(join(staging, 'bin'), MODE_FOLDER);
    await chmod(join(staging, 'engine.json'), MODE_RECORD);
    await syncFolder(join(staging, 'bin'));
    await syncFolder(staging);
    await chmod(staging, MODE_FOLDER);
    await rename(staging, folder);
    await syncFolder(this.props.enginesDir);
    const total = Math.round((this.props.now() - started) / MS_PER_S);
    await this.writeBuildTime(target, total);
    this.props.logger.info('engine.built', { engine: target.name, commit: engine.commit, seconds: total });
    return total;
  }

  /** Runs one command of a step, its output appended to the log under `== <step> ==`; a timeout is R9's, named. */
  private async step(
    build: Build,
    step: Step,
    command: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>,
    timeoutMs: number,
  ): Promise<CommandResult> {
    await appendFile(build.log, `== ${step} ==\n`);
    let result: CommandResult;
    try {
      result = await this.props.runner.run(command, args, {
        timeoutMs,
        env,
        exactEnv: true,
        killGroup: true,
        ...(build.signal === undefined ? {} : { signal: build.signal }),
      });
    } catch (error) {
      if (error instanceof CommandTimedOut)
        throw new EngineFailed(
          'engine_build_timeout',
          `the ${step} did not finish within ${String(timeoutMs)} ms; its process group was killed`,
        );
      throw error;
    }
    await appendFile(build.log, output(result));
    return result;
  }

  /** A step's command that must exit 0, else `engine_build_failed` with the log's last 40 lines. */
  private async stepOk(
    build: Build,
    step: Step,
    command: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>,
    timeoutMs: number,
  ): Promise<CommandResult> {
    const result = await this.step(build, step, command, args, env, timeoutMs);
    if (result.code !== 0) {
      const tail = (await readFile(build.log, 'utf8'))
        .split('\n')
        .filter((line) => line !== '')
        .slice(-LOG_TAIL_LINES)
        .join('\n');
      throw new EngineFailed(
        'engine_build_failed',
        `the ${step} (${command} ${args.join(' ')}) exited ${String(result.code)}; the last lines of its log:\n${tail}`,
      );
    }
    return result;
  }

  /** git, cmake 3.23 or later, and c++, each by its absolute path (R8); none installed by asha. */
  private async toolchain(build: Build): Promise<{ cmake: string; cmakeVersion: string; compiler: string }> {
    const runs = async (command: string): Promise<CommandResult | undefined> => {
      try {
        return await this.step(build, 'toolchain', command, ['--version'], build.fetchEnv, QUICK_BOUND_MS);
      } catch (error) {
        if (error instanceof CommandNotFound) return undefined;
        throw error;
      }
    };
    const missing = (tool: string, install: string): EngineFailed =>
      new EngineFailed('engine_toolchain_missing', `${tool} does not run; install it with ${install}`);
    if ((await runs(GIT))?.code !== 0) throw missing(GIT, 'xcode-select --install');
    let found: { cmake: string; cmakeVersion: string } | undefined;
    for (const candidate of CMAKE_CANDIDATES) {
      const result = await runs(candidate);
      const version = result?.code === 0 ? cmakeVersionOf(result.stdout) : undefined;
      if (version !== undefined && atLeast(version, CMAKE_MIN)) {
        found = { cmake: candidate, cmakeVersion: version };
        break;
      }
    }
    if (found === undefined)
      throw missing(`cmake ${CMAKE_MIN.join('.')} or later (${CMAKE_CANDIDATES.join(', ')})`, 'brew install cmake');
    const compiler = await runs(CXX);
    if (compiler?.code !== 0) throw missing(CXX, 'xcode-select --install');
    return { ...found, compiler: compiler.stdout.split('\n')[0] ?? '' };
  }

  /** The tag asked of upstream, the fetch by the commit's id, and the source checked before its checkout (R7). */
  private async fetchSource(build: Build): Promise<void> {
    const { engine, staging } = build;
    const src = join(staging, 'src');
    const bound = BUILD_BOUNDS_MS.fetch;
    if (engine.analysis.basis === 'upstream-release') {
      const { tag, tagObject } = engine.analysis;
      const listed = await this.stepOk(
        build,
        'tag',
        GIT,
        ['ls-remote', UPSTREAM_URL, `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
        build.fetchEnv,
        bound,
      );
      const ids = new Map(
        listed.stdout
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => {
            const [id = '', ref = ''] = line.split('\t');
            return [ref, id] as const;
          }),
      );
      const object = ids.get(`refs/tags/${tag}`);
      const peeled = ids.get(`refs/tags/${tag}^{}`) ?? (tagObject === null ? object : undefined);
      if (object !== (tagObject ?? engine.commit) || peeled !== engine.commit)
        throw new EngineFailed(
          'engine_commit_mismatch',
          `upstream's tag ${tag} peels to ${peeled ?? 'nothing'}, and ${engine.id} names ${engine.commit}`,
        );
    }
    await this.stepOk(build, 'fetch', GIT, ['init', '-q', src], build.fetchEnv, bound);
    await this.stepOk(
      build,
      'fetch',
      GIT,
      [
        '-C',
        src,
        '-c',
        'protocol.file.allow=never',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'fetch.fsckObjects=true',
        '-c',
        'fetch.recurseSubmodules=false',
        'fetch',
        '-q',
        '--depth',
        '1',
        '--no-tags',
        `https://github.com/${engine.repo}.git`,
        engine.commit,
      ],
      build.fetchEnv,
      bound,
    );
    const head = (
      await this.stepOk(build, 'source', GIT, ['-C', src, 'rev-parse', 'FETCH_HEAD^{commit}'], build.laterEnv, bound)
    ).stdout.trim();
    if (head !== engine.commit)
      throw new EngineFailed('engine_commit_mismatch', `the fetch of ${engine.commit} gave the commit ${head}`);
    const tree = (
      await this.stepOk(build, 'source', GIT, ['-C', src, 'ls-tree', '-r', 'FETCH_HEAD'], build.laterEnv, bound)
    ).stdout;
    const gitlink = tree.split('\n').find((line) => line.startsWith('160000 '));
    if (gitlink !== undefined) throw new EngineFailed('engine_source_refused', `the tree holds a gitlink: ${gitlink}`);
    const license = sha256(
      (await this.stepOk(build, 'source', GIT, ['-C', src, 'show', 'FETCH_HEAD:LICENSE'], build.laterEnv, bound))
        .stdout,
    );
    if (license !== engine.license.sha256)
      throw new EngineFailed(
        'engine_source_refused',
        `LICENSE has sha256 ${license}, and ${engine.id} names ${engine.license.sha256}`,
      );
    await this.stepOk(
      build,
      'checkout',
      GIT,
      [
        '-C',
        src,
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.symlinks=false',
        'checkout',
        '-q',
        '--detach',
        'FETCH_HEAD',
      ],
      build.laterEnv,
      bound,
    );
  }

  /** The configure with the fixed flags then the engine's, and its cache, tree and log checked (R8, R23). */
  private async configure(build: Build, cmake: string): Promise<void> {
    const { engine, staging } = build;
    const result = await this.stepOk(
      build,
      'configure',
      cmake,
      ['-S', join(staging, 'src'), '-B', join(staging, 'build'), ...FIXED_FLAGS, ...engine.cmake],
      build.laterEnv,
      BUILD_BOUNDS_MS.configure,
    );
    const cache = await readFile(join(staging, 'build', 'CMakeCache.txt'), 'utf8');
    const lines = new Set(cache.split('\n'));
    for (const [name, value] of CACHED_FLAGS) {
      if (lines.has(`${name}:BOOL=${value}`)) continue;
      if (lines.has(`${name}:UNINITIALIZED=${value}`)) {
        this.props.logger.info('engine.option_unused', { engine: engine.id, option: name });
        continue;
      }
      throw new EngineFailed(
        'engine_build_networked',
        `CMakeCache.txt does not hold ${name}=${value}, as it was passed`,
      );
    }
    await this.checkNetworked(build, output(result));
  }

  /** The build of the engine's targets, and its tree and log checked (R23). */
  private async compile(build: Build, cmake: string): Promise<void> {
    const targets = targetsOf(build.target).flatMap((name) => ['--target', name]);
    const result = await this.stepOk(
      build,
      'build',
      cmake,
      [
        '--build',
        join(build.staging, 'build'),
        '--config',
        'Release',
        ...targets,
        '-j',
        String(this.props.parallelism),
      ],
      build.laterEnv,
      BUILD_BOUNDS_MS.build,
    );
    await this.checkNetworked(build, output(result));
  }

  private async checkNetworked(build: Build, log: string): Promise<void> {
    const found = (await networkedInTree(join(build.staging, 'build'))) ?? networkedInLog(log);
    if (found !== undefined) throw new EngineFailed('engine_build_networked', found);
  }

  /** Every library the binary links is the system's (R10). */
  private async checkLinks(build: Build, binary: string): Promise<void> {
    const listed = await this.stepOk(build, 'links', OTOOL, ['-L', binary], build.laterEnv, QUICK_BOUND_MS);
    const outside = linkedPaths(listed.stdout).find(
      (path) => !SYSTEM_PREFIXES.some((prefix) => path.startsWith(prefix)),
    );
    if (outside !== undefined) throw new EngineFailed('engine_links_outside_system', `${binary} links ${outside}`);
  }

  /** The binary's `--version` names a commit that prefixes the engine's, seven characters or more (R7): its line. */
  private async checkVersion(build: Build, binary: string): Promise<string> {
    const line = versionLine(
      output(await this.stepOk(build, 'version', binary, ['--version'], build.laterEnv, QUICK_BOUND_MS)),
    );
    const commit = versionCommit(line);
    if (commit === undefined || !build.engine.commit.startsWith(commit))
      throw new EngineFailed(
        'engine_binary_mismatch',
        `${binary} --version reports ${JSON.stringify(line)}, not a prefix of ${build.engine.commit}`,
      );
    return line;
  }

  /**
   * A pack's engine has no server: its quantiser, which has no `--version`, run once on an input in the staging
   * folder that does not exist, prints its version line before it opens it and exits 1, writing nothing; the line
   * must name a prefix of the engine's commit, as the server's must (R27, the owner's answer (a) of 2026-11-26).
   */
  private async checkQuantizerVersion(build: Build, binary: string): Promise<string> {
    const input = join(build.staging, 'tmp', 'absent.gguf');
    const out = join(build.staging, 'tmp', 'absent-out.gguf');
    const result = await this.step(
      build,
      'version',
      binary,
      [input, out, VERSION_RUN_TYPE],
      build.laterEnv,
      QUICK_BOUND_MS,
    );
    if (result.code !== QUANTIZE_OPEN_FAILED)
      throw new EngineFailed(
        'engine_binary_mismatch',
        `${binary} on a file that does not exist exited ${String(result.code)}, not ${String(QUANTIZE_OPEN_FAILED)}`,
      );
    if (await exists(out))
      throw new EngineFailed('engine_binary_mismatch', `${binary} wrote ${out} from a file that does not exist`);
    const line = versionLine(output(result));
    const commit = versionCommit(line);
    if (commit === undefined || !build.engine.commit.startsWith(commit))
      throw new EngineFailed(
        'engine_binary_mismatch',
        `${binary} reports ${JSON.stringify(line)}, not a prefix of ${build.engine.commit}`,
      );
    return line;
  }

  /**
   * The converter's files copied unchanged from the checkout to `convert/`, with `requirements-upstream.txt` beside
   * them (R26): each kept file's path and sha256, sorted, for `engine.json`.
   */
  private async keepConverter(build: Build): Promise<KeptFile[]> {
    const src = join(build.staging, 'src');
    const out = join(build.staging, 'convert');
    for (const kept of CONVERTER_KEPT) {
      const info = await stat(join(src, kept)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (info === undefined)
        throw new EngineFailed(
          'engine_source_refused',
          `the tree at ${build.engine.commit} has no ${kept}, which the converter keeps`,
        );
      const files = info.isDirectory() ? (await filesUnder(join(src, kept))).map((path) => join(kept, path)) : [kept];
      for (const file of files) {
        await mkdir(dirname(join(out, file)), { recursive: true });
        await copyFile(join(src, file), join(out, file));
      }
    }
    await writeSynced(join(out, UPSTREAM_REQUIREMENTS), await upstreamRequirements(src, build.engine.commit));
    const kept: KeptFile[] = [];
    for (const path of await filesUnder(out))
      kept.push({ path: `convert/${path}`, sha256: sha256(await readFile(join(out, path))) });
    return kept;
  }

  /** `convert/` hashed again against `engine.json`, none missing and none extra (R26): the converter's path. */
  private async converterChecked(target: Target): Promise<string> {
    const folder = this.folderFor(target);
    const recorded = (await this.record(target, folder)).tools.convert?.files ?? [];
    const convert = join(folder, 'convert');
    let found: string[] = [];
    try {
      found = await filesUnder(convert);
    } catch (error) {
      // No convert/ at all: every recorded file is missing, named below.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const present = found.map((path) => `convert/${path}`);
    const missing = recorded.find((file) => !present.includes(file.path));
    if (missing !== undefined)
      throw new EngineFailed('engine_binary_mismatch', `${convert} lacks ${missing.path}, which engine.json records`);
    const extra = present.find((path) => !recorded.some((file) => file.path === path));
    if (extra !== undefined)
      throw new EngineFailed('engine_binary_mismatch', `${convert} holds ${extra}, which engine.json does not record`);
    for (const file of recorded) {
      const actual = sha256(await readFile(join(folder, file.path)));
      if (actual !== file.sha256)
        throw new EngineFailed(
          'engine_binary_mismatch',
          `${join(folder, file.path)} has sha256 ${actual}, and engine.json records ${file.sha256}`,
        );
    }
    return join(convert, 'convert_hf_to_gguf.py');
  }

  /**
   * R22's checks of a present folder: its owner and modes, its record, and its binary's sha256 — for a pack's engine,
   * no server present, and the sha256 of every tool in its place (R27).
   */
  private async check(target: Target, folder: string): Promise<void> {
    const { engine } = target;
    const binary = join(folder, 'bin', target.pack === undefined ? 'llama-server' : 'llama-quantize');
    for (const path of [folder, binary, join(folder, 'engine.json')]) {
      const info = await stat(path).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (info === undefined) throw new EngineFailed('engine_binary_mismatch', `${path} is missing`);
      if (info.uid !== this.props.uid || (info.mode & GROUP_OR_OTHER) !== 0)
        throw new EngineFailed(
          'engine_folder_unsafe',
          `${path} is owned by uid ${String(info.uid)} with mode ${(info.mode & PERMISSION_BITS).toString(OCTAL)}; it must be the daemon's (uid ${String(this.props.uid)}) with no group or other permission`,
        );
    }
    const record = await this.record(target, folder);
    const wanted = {
      id: engine.id,
      pack: target.pack,
      commit: engine.commit,
      cmake: engine.cmake,
      flagsVersion: FLAGS_VERSION,
      tools: [...(engine.tools ?? [])].sort(byCodeUnit),
    };
    const recorded = {
      id: record.id,
      pack: record.pack,
      commit: record.commit,
      cmake: record.cmake,
      flagsVersion: record.flagsVersion,
      tools: Object.keys(record.tools).sort(byCodeUnit),
    };
    if (JSON.stringify(recorded) !== JSON.stringify(wanted))
      throw new EngineFailed(
        'engine_binary_mismatch',
        `${join(folder, 'engine.json')} records ${JSON.stringify(recorded)}, and the engine is ${JSON.stringify(wanted)}`,
      );
    if (target.pack !== undefined) {
      const server = join(folder, 'bin', 'llama-server');
      if (await exists(server))
        throw new EngineFailed(
          'engine_binary_mismatch',
          `${server} is present, and a pack's engine keeps no server (R27)`,
        );
      await this.quantizerChecked(target);
      if (engine.tools?.includes('convert') === true) await this.converterChecked(target);
      return;
    }
    const actual = sha256(await readFile(binary));
    if (actual !== record.binarySha256)
      throw new EngineFailed(
        'engine_binary_mismatch',
        `${binary} has sha256 ${actual}, and engine.json records ${record.binarySha256 ?? 'none'}`,
      );
  }

  /** The folder's `engine.json`, parsed; one that does not parse fails R22 as a mismatch. */
  private async record(target: Target, folder: string): Promise<BuiltRecord> {
    const name = target.name;
    const path = join(folder, 'engine.json');
    let record: BuiltRecord;
    try {
      record = JSON.parse(await readFile(path, 'utf8')) as BuiltRecord;
    } catch (error) {
      throw new EngineFailed(
        'engine_binary_mismatch',
        `${path} of ${name} does not parse: ${(error as Error).message}`,
      );
    }
    // A record that parses but holds no tools map is as foreign as one that does not parse (R22).
    const tools: unknown = record.tools;
    if (typeof tools !== 'object' || tools === null)
      throw new EngineFailed('engine_binary_mismatch', `${path} of ${name} records no tools`);
    return record;
  }

  /** A refused folder, renamed `.refused-<name>-<epoch ms>` beside it and logged at error; the next ensure builds (R22). */
  private async moveAside(target: Target, folder: string, error: EngineFailed): Promise<void> {
    const name = folder.split('/').at(-1) ?? folder;
    const aside = join(this.props.enginesDir, `.refused-${name}-${String(this.props.now())}`);
    await rename(folder, aside);
    this.props.logger.error('engine.refused', { engine: target.name, reason: error.reason, folder: aside, error });
  }

  /** `build-times.json`: the engine's last build's whole seconds on this machine, or undefined (R13). */
  private async lastSeconds(target: Target): Promise<number | undefined> {
    const times = await this.buildTimes();
    return times[target.name];
  }

  private async buildTimes(): Promise<Record<string, number>> {
    const path = join(this.props.enginesDir, 'build-times.json');
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed) ||
        !Object.values(parsed).every((v) => Number.isInteger(v))
      )
        throw new Error('not an object of whole seconds');
      return parsed as Record<string, number>;
    } catch (error) {
      this.props.logger.error('engine.build_times_unreadable', { path, error });
      return {};
    }
  }

  /** The engine's seconds written into `build-times.json`, through a run-unique file and a rename (R13). */
  private async writeBuildTime(target: Target, seconds: number): Promise<void> {
    const path = join(this.props.enginesDir, 'build-times.json');
    const next = { ...(await this.buildTimes()), [target.name]: seconds };
    const temporary = `${path}.${String(this.props.pid)}-${randomBytes(RANDOM_BYTES).toString('hex')}`;
    await writeSynced(temporary, `${JSON.stringify(next, null, JSON_INDENT)}\n`);
    await rename(temporary, path);
  }
}

/** The harness's own engine: keyed by its id. */
/** A target's folder under `enginesDir`: `<name>-<first 12 of commit>` (R7, R27). */
function folderIn(enginesDir: string, target: Target): string {
  return join(enginesDir, `${target.name}-${target.engine.commit.slice(0, COMMIT_PREFIX)}`);
}

/**
 * The read-only paths a `host` environment's sandbox is given for its engine tools (R26; the owner's answer (d) to
 * `model-builds-engine-sandbox-path`): for each `engineTool` argument of a command of the environment `env`, its
 * engine's folder under `enginesDir` — the one `ensure` or `ensurePack` fills — joined with `bin/llama-quantize` or
 * `convert/`, never the folder itself; deduplicated, in code-unit order. Computed from the engine files alone, so the
 * install and every start give the same list whether the engine is built or not. `enginesDir` is the real home's.
 */
export function hostToolPaths(
  enginesDir: string,
  pack: { readonly commands: readonly { readonly name: string; readonly env: string }[] },
  env: string,
  tools: PackEngineTools,
): string[] {
  const paths = pack.commands
    .filter((command) => command.env === env)
    .flatMap((command) => [...(tools.get(command.name)?.values() ?? [])])
    .map((ref) => {
      const folder = folderIn(
        enginesDir,
        ref.pack === undefined ? harnessTarget(ref.engine) : packTarget(ref.pack, ref.engine),
      );
      return ref.tool === 'quantize' ? join(folder, 'bin', 'llama-quantize') : `${join(folder, 'convert')}/`;
    });
  return [...new Set(paths)].toSorted(byCodeUnit);
}

function harnessTarget(engine: Engine): Target {
  return { engine, pack: undefined, name: engine.id };
}

/** A pack's own engine (R27): keyed `<pack id>.<id>`; a pack id is a module id, and nothing else is one. */
function packTarget(pack: string, engine: Engine): Target {
  if (!MODULE_ID_PATTERN.test(pack))
    throw new Error(`the pack id ${JSON.stringify(pack)} does not match ${String(MODULE_ID_PATTERN)}`);
  return { engine, pack, name: `${pack}.${engine.id}` };
}

/** Every file under `dir`, as paths from it, sorted. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort(byCodeUnit);
}

/** The converter's folder and files: each file 0400, each folder 0700, deepest first (R26). */
async function setTreeModes(dir: string): Promise<void> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const paths = entries.map((entry) => ({ path: join(entry.parentPath, entry.name), file: entry.isFile() }));
  for (const { path } of paths.filter((entry) => entry.file)) await chmod(path, MODE_RECORD);
  const folders = paths.filter((entry) => !entry.file).map((entry) => entry.path);
  for (const folder of folders.toSorted((a, b) => b.length - a.length)) await syncFolder(folder);
  for (const folder of folders) await chmod(folder, MODE_FOLDER);
  await syncFolder(dir);
  await chmod(dir, MODE_FOLDER);
}

/** A tree file's text, or undefined when the tree has none. */
async function treeText(src: string, path: string): Promise<string | undefined> {
  try {
    return await readFile(join(src, path), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The include lines of a requirements file's text. */
function includesOf(text: string): string[] {
  return text.split('\n').filter((line) => INCLUDE.test(line));
}

/**
 * `convert/requirements-upstream.txt` (R26; the lead's implementation call, 2026-11-26): the tree's requirements file
 * with its one `-r <included>` line replaced in place by the included file's lines, verbatim, beneath one comment line
 * per source naming its path at the commit and its sha256. A file with two includes, or an included file that
 * includes another, is refused: R26 keeps one included file.
 */
async function upstreamRequirements(src: string, commit: string): Promise<string> {
  const text = await treeText(src, CONVERTER_REQUIREMENTS);
  if (text === undefined)
    throw new EngineFailed(
      'engine_source_refused',
      `the tree at ${commit} has no ${CONVERTER_REQUIREMENTS}, which the converter keeps`,
    );
  const sources = [`# ${CONVERTER_REQUIREMENTS} at ${commit}, sha256 ${sha256(text)}`];
  const includes = includesOf(text);
  if (includes.length > 1)
    throw new EngineFailed(
      'engine_source_refused',
      `${CONVERTER_REQUIREMENTS} includes ${String(includes.length)} files; R26 keeps one included file`,
    );
  const [include] = includes;
  if (include === undefined) return `${sources.join('\n')}\n${text}`;
  const included = posix.normalize(posix.join(posix.dirname(CONVERTER_REQUIREMENTS), INCLUDE.exec(include)?.[1] ?? ''));
  const includedText = await treeText(src, included);
  if (includedText === undefined)
    throw new EngineFailed(
      'engine_source_refused',
      `${CONVERTER_REQUIREMENTS} includes ${included}, which the tree at ${commit} does not hold`,
    );
  const nested = includesOf(includedText)[0];
  if (nested !== undefined)
    throw new EngineFailed(
      'engine_source_refused',
      `${included} includes another file (${nested}); R26 keeps one included file`,
    );
  sources.push(`# ${included} at ${commit}, sha256 ${sha256(includedText)}`);
  const body = text
    .split('\n')
    .map((line) => (line === include ? includedText.replace(/\n$/, '') : line))
    .join('\n');
  return `${sources.join('\n')}\n${body}`;
}
