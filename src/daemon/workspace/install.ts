// The coding team's install (docs/plans/archive/coding-team.md R36, R10, R37; the build notes' "The install's argument
// lists"): two containers of the director's image, one after the other, each as uid 1001 with a command plugin's
// limits, an environment holding no token and no daemon address, and HOME /tmp/home. The fetch container has the
// launch's packages volume at /packages and the inputs alone at /packages/in/, never the workspace; it is the one
// container of the run with a way out, an internal network whose only other member is the egress proxy, which lets it
// reach port 443 of the pack's hosts and nothing else. The build container has the workspace at /repo and /packages
// read-only, with no network. The inputs pass from the director's container to the fetch container as a tar stream
// and are never written to the host's disk (R10): each read out of the director as a one-entry tar, refused unless it
// is a regular file of at most 1 MiB, and written into a new tar under its relative path. The harness holds the
// argument lists; no model chooses a word of them. The runtime's half is ColimaRuntime's (runStage, copyOut,
// removeContainer) and the fetch network ModuleHost's (openFetch, closeFetch).

import { posix } from 'node:path';

import type { CopyOutcome } from '../container-runtime/index.js';
import type { Logger } from '../log.js';
import {
  padOf,
  TAR_BLOCK,
  TarParser,
  tarDirectory,
  tarFile,
  type TarFormatFailure,
  type TarHeader,
} from '../state/tar.js';
import {
  INSTALL_INPUT_MAX_BYTES,
  type InstallAnswer,
  type InstallManager,
  type InstallRequest,
  type InstallStage,
} from '../../shared/workspace.js';

/** Each stage's kept output (R36). */
const STAGE_OUTPUT_MAX_BYTES = 1_048_576;
/** Where the fetch container finds the inputs, and where the packages go (R36). */
const PACKAGES_PATH = '/packages';
const INPUTS_FOLDER = 'in';
const INPUTS_PATH = `${PACKAGES_PATH}/${INPUTS_FOLDER}`;
/** The uid and gid both stages run as (R36). */
export const INSTALL_USER = '1001:1001';
/** The HOME both stages are given, made first (the build notes). */
const INSTALL_HOME = '/tmp/home';
/** The PATH both stages are given: Node's and Alpine's programs. */
const INSTALL_PATH = '/usr/local/bin:/usr/bin:/bin';

/** A command plugin container's process cap (container-runtime's CONTAINER_LIMITS). */
const INSTALL_PIDS = 256;

/** A command plugin container's limits (R36): every capability dropped, no-new-privileges, 256 pids, one CPU, 1 GiB. */
export const INSTALL_LIMITS = {
  capDropAll: true,
  noNewPrivileges: true,
  pids: INSTALL_PIDS,
  cpus: 1,
  memory: '1g',
  readOnlyRoot: true,
  tmpfs: '/tmp:size=64m',
} as const;

/** A volume mounted into a stage's container. */
interface StageMount {
  readonly volume: string;
  readonly path: string;
  readonly readOnly: boolean;
}

/** One stage's container (R36), as the runtime creates it: the entry point replaced by `argv`. */
export interface InstallContainerSpec {
  readonly name: string;
  readonly image: string;
  readonly user: string;
  readonly workdir: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly mounts: readonly StageMount[];
  /** The fetch network's name, or `none`. */
  readonly network: string;
  readonly limits: typeof INSTALL_LIMITS;
}

/** How a stage's container ran: to its exit, or past its bound and killed. */
export type StageRun =
  | { readonly kind: 'exited'; readonly code: number; readonly output: string; readonly ms: number }
  | { readonly kind: 'timeout'; readonly output: string; readonly ms: number };

/** The runtime's half: the director's file out, a stage's container run once and removed, and a container killed. */
export interface InstallRuntime {
  /** `docker rm --force`: kills it if it runs; one already gone is no failure. */
  removeContainer(name: string): Promise<void>;
  /** `docker cp <container>:<path> -`, its tar handed on chunk by chunk. */
  copyOut(container: string, path: string, onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>): Promise<CopyOutcome>;
  /**
   * Creates the container, copies `archive` into it at `archivePath` before it starts, runs it attached within
   * `timeoutMs` keeping at most `maxOutputBytes` of its output, and removes it on every path, the bound's among them.
   */
  runStage(
    spec: InstallContainerSpec,
    input: { readonly archive: AsyncIterable<Uint8Array>; readonly archivePath: string } | undefined,
    timeoutMs: number,
    maxOutputBytes: number,
    signal?: AbortSignal,
  ): Promise<StageRun>;
}

/** The run's fetch network (R36, R37): made, fenced and listened on by the proxy with `hosts`, then removed. */
export interface FetchNetworks {
  /** The network and the proxy's URL on it, for HTTPS_PROXY. */
  open(run: string, hosts: readonly string[]): Promise<{ readonly network: string; readonly proxy: string }>;
  close(run: string): Promise<void>;
}

/** Where a run's install happens: the director's container and image, the run's two volumes, the pack's hosts. */
export interface InstallTarget {
  readonly run: string;
  readonly director: string;
  readonly image: string;
  readonly workspace: string;
  readonly packages: string;
  readonly hosts: readonly string[];
}

/** An expected refusal of the install (R36, R10), in the builder's words where R36 gives none. */
export class InstallRefused extends Error {
  constructor(
    readonly reason: string,
    readonly detail = '',
  ) {
    super(reason);
    this.name = 'InstallRefused';
  }
}

/** The shell line each stage starts through: HOME made first, then the harness's argument list run as itself. */
const MAKE_HOME = `mkdir -p ${INSTALL_HOME} && exec "$@"`;
/** pip's build: the virtual environment made in /repo first. */
const MAKE_HOME_AND_VENV = `mkdir -p ${INSTALL_HOME} && python3 -m venv .venv && exec "$@"`;

/** pip's `-r` for each requirements file and `-c` for each constraints file, in the inputs' order. */
function pipFiles(inputs: readonly string[]): readonly string[] {
  return inputs.flatMap((path) => [posix.basename(path).startsWith('requirements') ? '-r' : '-c', path]);
}

/** The fetch stage's argument list (the build notes), run in /packages/in. */
export function fetchArgv(manager: InstallManager, inputs: readonly string[]): readonly string[] {
  const command =
    manager === 'npm'
      ? ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--cache', '/packages/npm']
      : ['python3', '-m', 'pip', 'download', '--only-binary=:all:', '--dest', '/packages/pip', ...pipFiles(inputs)];
  return ['/bin/sh', '-c', MAKE_HOME, 'sh', ...command];
}

/** The build stage's argument list (the build notes), run in /repo. */
export function buildArgv(manager: InstallManager, inputs: readonly string[]): readonly string[] {
  if (manager === 'npm')
    return [
      '/bin/sh',
      '-c',
      MAKE_HOME,
      'sh',
      ...['npm', 'ci', '--offline', '--no-audit', '--no-fund', '--no-update-notifier'],
      ...['--logs-dir', '/tmp/npm-logs', '--cache', '/packages/npm'],
    ];
  return [
    '/bin/sh',
    '-c',
    MAKE_HOME_AND_VENV,
    'sh',
    ...['.venv/bin/python', '-m', 'pip', 'install', '--no-index', '--find-links', '/packages/pip'],
    ...pipFiles(inputs),
  ];
}

/** A run's stage container's name: the stop kills both by it (R8). */
function stageName(homeId: string, run: string, stage: 'fetch' | 'build'): string {
  return `asha-${homeId}-run-${run}-${stage}`;
}

/** The fetch container's spec (R36): the packages volume, the fetch network, the proxy named, no workspace. */
function fetchSpec(
  target: InstallTarget,
  request: InstallRequest,
  homeId: string,
  network: { readonly network: string; readonly proxy: string },
): InstallContainerSpec {
  return {
    name: stageName(homeId, target.run, 'fetch'),
    image: target.image,
    user: INSTALL_USER,
    workdir: INPUTS_PATH,
    argv: fetchArgv(request.manager, request.inputs),
    env: { PATH: INSTALL_PATH, HOME: INSTALL_HOME, HTTPS_PROXY: network.proxy, https_proxy: network.proxy },
    mounts: [{ volume: target.packages, path: PACKAGES_PATH, readOnly: false }],
    network: network.network,
    limits: INSTALL_LIMITS,
  };
}

/** The build container's spec (R36): the workspace read-write, the packages read-only, no network. */
function buildSpec(target: InstallTarget, request: InstallRequest, homeId: string): InstallContainerSpec {
  return {
    name: stageName(homeId, target.run, 'build'),
    image: target.image,
    user: INSTALL_USER,
    workdir: '/repo',
    argv: buildArgv(request.manager, request.inputs),
    env: { PATH: INSTALL_PATH, HOME: INSTALL_HOME },
    mounts: [
      { volume: target.workspace, path: '/repo', readOnly: false },
      { volume: target.packages, path: PACKAGES_PATH, readOnly: true },
    ],
    network: 'none',
    limits: INSTALL_LIMITS,
  };
}

/** The one entry of a `docker cp` of one file: refused unless a regular file of at most 1 MiB (R36). */
class OneInput {
  private entries = 0;
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  failure: string | undefined;

  constructor(private readonly path: string) {}

  entry(header: TarHeader): Promise<TarFormatFailure | undefined> {
    this.entries += 1;
    const regular = header.type === '0' || header.type === '\0';
    if (this.entries > 1 || !regular) {
      this.failure = `${this.path} is not a regular file`;
      return Promise.resolve({ entry: header.name, detail: this.failure });
    }
    if (header.size > INSTALL_INPUT_MAX_BYTES) {
      this.failure = `${this.path} is larger than 1 MiB`;
      return Promise.resolve({ entry: header.name, detail: this.failure });
    }
    return Promise.resolve(undefined);
  }

  data(chunk: Buffer): Promise<void> {
    this.bytes += chunk.length;
    if (this.bytes > INSTALL_INPUT_MAX_BYTES) throw new InstallRefused(`${this.path} is larger than 1 MiB`);
    this.chunks.push(chunk);
    return Promise.resolve();
  }

  entryEnd(): Promise<TarFormatFailure | undefined> {
    return Promise.resolve(undefined);
  }

  end(): Promise<void> {
    return Promise.resolve();
  }

  /** The file's bytes, once the tar held exactly one regular file. */
  content(): Buffer {
    if (this.entries !== 1) throw new InstallRefused(`${this.path} is not a regular file`);
    return Buffer.concat(this.chunks);
  }
}

/** One input read out of the director's container (R10, R36): its bytes, or a refusal naming the path. */
async function readInput(runtime: InstallRuntime, director: string, path: string): Promise<Buffer> {
  const one = new OneInput(path);
  const parser = new TarParser(one);
  let failed: TarFormatFailure | undefined;
  const outcome = await runtime.copyOut(director, `/repo/${path}`, async (chunk) => {
    failed = await parser.push(chunk);
    return failed === undefined ? 'more' : 'stop';
  });
  if (one.failure !== undefined) throw new InstallRefused(one.failure);
  if (failed !== undefined) throw new InstallRefused(`${path} is not a well-formed copy`, failed.detail);
  if (!outcome.ok)
    throw new InstallRefused(
      outcome.missing === true ? `${path} is not in the workspace` : `${path} could not be copied`,
      outcome.detail,
    );
  const end = parser.finish();
  if (end !== undefined) throw new InstallRefused(`${path} is not a well-formed copy`, end.detail);
  return one.content();
}

/** The tar's end: two zero blocks. */
const TAR_END = Buffer.alloc(2 * TAR_BLOCK);

/** The folders above `paths`, each once, parents first: `a/b/x.json` gives `a`, `a/b`. */
function parentFolders(paths: readonly string[]): readonly string[] {
  const folders = paths.flatMap((path) =>
    path
      .split('/')
      .slice(0, -1)
      .map((_, i, parts) => parts.slice(0, i + 1).join('/')),
  );
  return [...new Set(folders)];
}

/**
 * The inputs as one tar for /packages (R10, R36): each read out of the director's container and checked, `in/` and the
 * folders above them first, each file under `in/` and its relative path; held in memory, never written to the host's
 * disk.
 */
async function inputsArchive(runtime: InstallRuntime, director: string, inputs: readonly string[]): Promise<Buffer> {
  // One copy at a time, in the inputs' order.
  const files = await inputs.reduce<Promise<Buffer[]>>(
    async (done, path) => [
      ...(await done),
      tarFile(`${INPUTS_FOLDER}/${path}`, await readInput(runtime, director, path), 0),
    ],
    Promise.resolve([]),
  );
  const folders = [INPUTS_FOLDER, ...parentFolders(inputs).map((folder) => `${INPUTS_FOLDER}/${folder}`)].map(
    (folder) => tarDirectory(folder, 0),
  );
  const archive = Buffer.concat([...folders, ...files, TAR_END]);
  // Every entry is whole blocks: a defect here would hand docker a tar it reads short.
  if (padOf(archive.length) !== 0) throw new Error('the inputs archive is not whole tar blocks');
  return archive;
}

/** A stage's answer from its run (R36). */
function stageOf(run: StageRun): InstallStage {
  return run.kind === 'exited'
    ? { exit: run.code, ms: run.ms, output: run.output, boundHit: false }
    : { exit: null, ms: run.ms, output: run.output, boundHit: true };
}

async function* once(bytes: Buffer): AsyncIterable<Uint8Array> {
  await Promise.resolve();
  yield bytes;
}

export interface InstallProps {
  readonly runtime: InstallRuntime;
  readonly networks: FetchNetworks;
  readonly logger: Logger;
  readonly homeId: string;
}

/**
 * A run's install (R36): the inputs read and checked, the fetch network opened with the pack's hosts, the fetch
 * stage run within the profile's bound, then, when it exited 0 with time left, the build stage within what is left;
 * the network closed however it ended. Logs `workspace.install` with the manager and each stage's exit code, duration
 * and output. A pack that lists no host has no install: refused.
 */
export async function runInstall(
  props: InstallProps,
  target: InstallTarget,
  request: InstallRequest,
  signal?: AbortSignal,
): Promise<InstallAnswer> {
  if (target.hosts.length === 0) throw new InstallRefused('the team lists no package registry, so it has no install');
  const archive = await inputsArchive(props.runtime, target.director, request.inputs);
  const network = await props.networks.open(target.run, target.hosts);
  let fetch: InstallStage;
  try {
    fetch = stageOf(
      await props.runtime.runStage(
        fetchSpec(target, request, props.homeId, network),
        // Into /packages, which its volume makes exist, as in/…: docker cp refuses a destination folder not yet
        // there (the ct9b builder's probe on asha's VM, 2026-11-27).
        { archive: once(archive), archivePath: PACKAGES_PATH },
        request.timeoutMs,
        STAGE_OUTPUT_MAX_BYTES,
        signal,
      ),
    );
  } finally {
    await props.networks.close(target.run);
  }
  // A team stopped during its fetch starts no build, however the fetch ended (R8).
  if (signal?.aborted === true) throw new InstallRefused(INSTALL_STOPPED);
  const left = request.timeoutMs - fetch.ms;
  const build =
    fetch.exit === 0 && left > 0
      ? stageOf(
          await props.runtime.runStage(
            buildSpec(target, request, props.homeId),
            undefined,
            left,
            STAGE_OUTPUT_MAX_BYTES,
            signal,
          ),
        )
      : null;
  props.logger.info('workspace.install', {
    run: target.run,
    manager: request.manager,
    fetch: { exit: fetch.exit, ms: fetch.ms, boundHit: fetch.boundHit, output: fetch.output },
    build: build === null ? null : { exit: build.exit, ms: build.ms, boundHit: build.boundHit, output: build.output },
  });
  return { ok: true, fetch, build };
}

/** A stopped team's install, refused: the builder's words. */
const INSTALL_STOPPED = 'the team stopped during its install';

/**
 * A run's install stopped with its team (R8: "the daemon MUST first kill and remove any install container of the
 * run", then the volumes, the fetch network and the proxy's listener on it): `stop` aborted, so a stage in flight
 * ends and no next one starts, both stages' containers killed and removed by name, and the fetch network closed. A run
 * with no install in flight is stopped the same, at no cost: each removal of a container not there succeeds.
 */
export async function stopInstall(
  props: Pick<InstallProps, 'runtime' | 'networks' | 'homeId'>,
  run: string,
  stop: AbortController,
): Promise<void> {
  stop.abort(new InstallRefused(INSTALL_STOPPED));
  await props.runtime.removeContainer(stageName(props.homeId, run, 'fetch'));
  await props.runtime.removeContainer(stageName(props.homeId, run, 'build'));
  await props.networks.close(run);
}

/** The runs whose install was asked: a second request in a run is refused (R36). */
export class InstallsAsked {
  private readonly runs = new Set<string>();

  /** Marks `run`'s install asked; throws InstallRefused when it was already. */
  take(run: string): void {
    if (this.runs.has(run)) throw new InstallRefused('this run has had its install');
    this.runs.add(run);
  }

  /** Forgets `run` once its team stops. */
  forget(run: string): void {
    this.runs.delete(run);
  }
}
