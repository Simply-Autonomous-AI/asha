// `ColimaRuntime`: `ensureReady`, confinement (the network, the one `colima ssh`, each failure as
// `ContainerIsolationFailed`), `reclaim`, the rule scripts, docker operations (`ensureImage`: one tag per source
// digest, built only when missing, never replaced, one build per tag in flight, D23, under the shared images lock;
// `stop`: `drain` with its grace in whole seconds, or `kill`); `parseDockerSocket`; the image prune — `selectPrunable`
// clause by clause, `pruneImages`' commands, skips, refusals, failures, 10 s bound, 50 cap and lock interplay —
// `remoteExitStatus`, and `--pull never` with `ImageGone` at every create or run
// (`docs/plans/archive/debt-paydown-2.md` A1–A4); every step past its bound failing typed, and every docker call of a
// start, a stop or a one-shot past its bound as `DockerTimedOut`, naming the command and its container, never its other
// arguments; a failed copy into a created container removing it, a space emptied, and the module operations' failures;
// saved state (`docs/plans/archive/agent-persistence.md` R10, R11, R16): a restore between create and start, a copy out
// as a tar stream, the one-shots and their output cap; the reclaim's removal of a dead daemon's containers and the
// sweeps of a home's volumes, run in bash against a scripted docker, and `installScript` against a fake iptables; the
// channel file spaces' volume, holder, copy and root one-shots (`docs/plans/archive/agent-files.md` R3a, R10); in the
// cases round 2's review named, each fake's whole record and each error compared whole (the checks still weaker are
// debt D83's T1), the prune's 10 s bound after a batch is removed, and each of the four rule scripts taking the rules
// lock once, before it reads the rules; two packs' environment images of one environment id kept by the prune, each its
// own pack's repository, where under one shared name the older pack's was removed (`docs/plans/archive/nonneural-3d-modeler.md`
// R5); the image listing's rows read with their zone offsets and an untagged `<none>` row skipped (2026-11-05, removal step
// 9's R1-SEM-002); `vmResourcesWhenRunning` — the runtime ensured running once before the first VM read, one start and
// one read shared by askers at once, a read kept once it succeeds and neither a failed start nor a failed read kept —
// and one `colima start` for an `ensureRunning` and an `ensureReady` at once on a stopped VM
// (`docs/plans/archive/host-pack-auto-install.md` R15); a copy out's `missing`, set only for docker's own sentence naming the
// path and the container asked for — not for a daemon it cannot reach, a container that is gone or another path's
// sentence, each for a path that holds the words (the short review of `c4cbbe21`); asha's own VM
// (`docs/plans/archive/asha-vm.md` R2–R7; A2–A4, A6's half, A9, A10) — a VM colima does not list created at `vmSizes`'
// three numbers and one listed `Stopped` started, each with `--mount none`, `--activate=false` and
// `--ssh-config=false`, and no listing read when the status exits 0; `colima list --json`'s three failures, after which
// nothing is started; a half-made VM and one listed as anything but `Stopped` refused naming `colima stop --profile
// asha`; a lost create or start followed by status reads 2,000 fake ms apart, for at most 60,000; the whole-table mount
// read after the first status and after every start, its refusal with `vm.host_mount`, its 30,000 ms bound, and the
// boot id that decides whether a launch reads it again; the rule-install script's first step, in its text and run under
// `/bin/sh` on a planted `virtiofs`, `9p` and `fuse.sshfs` line; the shared VM's unchanged start while `checkMounts` is
// false; and, after every test of the file, that no runtime ran a colima `stop`, `restart` or `delete` or named a
// profile but its own

import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ColimaRuntime,
  ContainerIsolationFailed,
  ContainerRuntimeError,
  ContainerStoppedBeforeStart,
  AGENT_DNS_SERVER,
  DockerSocketUnknown,
  egressRulesScript,
  HOST_GATEWAY,
  ImageBuildFailed,
  imageLockFile,
  imageLockScript,
  IMAGES_LOCK_FILE,
  ImageGone,
  PRUNE_LOCK_SCRIPT,
  remoteExitStatus,
  selectPrunable,
  type ImageVersion,
  type PruneKeep,
  imageTag,
  installScript,
  parseDockerSocket,
  parseImageInspect,
  parseImageListing,
  reclaimScript,
  removeHomeContainers,
  removeHomeVolumes,
  vmResourcesWhenRunning,
  type RuntimeReadiness,
  type VmResources,
} from '../../src/daemon/container-runtime/index.js';
import { bundleArchive, workspaceArchive } from '../../src/daemon/container-runtime/archive.js';
import { LIST_CAPTURE_BYTES, LIST_SPACE_SCRIPT } from '../../src/daemon/container-runtime/list-space.js';
import { PrerequisiteMissing, ToolInstallFailed } from '../../src/daemon/host-tools/index.js';
import type { InstallContainerSpec } from '../../src/daemon/workspace/install.js';
import { serializeError } from '../../src/daemon/log.js';
import { CommandTimedOut, LogWriteFailed } from '../../src/daemon/process/index.js';
import { envRepository } from '../../src/daemon/python/env-image.js';
import { AGENT_STOP_GRACE_MS } from '../../src/shared/protocol.js';
import { present } from '../../src/shared/assert-present.js';
import { DOCKER_TABLE, FAKE_VM_BOOT_ID, FAKE_VM_MOUNTS, FakeVm, warmFakeCommands } from '../helpers/fake-iptables.js';
import { colimaBreaks } from '../helpers/r4-calls.js';
import {
  FakeInteractive,
  FakeLauncher,
  FakeRunner,
  LockingRunner,
  RecordingLogger,
  type LogEntry,
  type RecordedCommand,
  VmLocks,
  colimaExit,
  fail,
  ok,
} from '../helpers/fakes.js';

/** `runner.calls[index]`, which must exist. */
function callAt(runner: FakeRunner, index: number): RecordedCommand {
  return present(runner.calls[index], `runner.calls[${String(index)}]`);
}

/** `launcher.launched[index]`, which must exist. */
function launchedAt<T>(launcher: { launched: readonly T[] }, index: number): T {
  return present(launcher.launched[index], `launcher.launched[${String(index)}]`);
}

/** `logger.entries[index]`, which must exist. */
function entryAt(logger: RecordingLogger, index: number): LogEntry {
  return present(logger.entries[index], `logger.entries[${String(index)}]`);
}

/** What `fn` throws, or undefined when it returns: its type and message both asserted, where `toThrow` checks the message alone. */
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** An abort signal already aborted with `reason`: a caller's own bound, already passed. */
function abortedWith(reason: Error): AbortSignal {
  const controller = new AbortController();
  controller.abort(reason);
  return controller.signal;
}

/**
 * An error as these tests compare it whole: its exact class, its message, its cause, and its own fields (its name, a
 * ContainerIsolationFailed's `what`, an ImageBuildFailed's `tag` and `output`). `toThrow('…')` matches a substring of
 * the message alone, and `toEqual` compares a cause only when the expectation names one (vitest 5.0.2's isErrorEqual).
 */
function whole(error: unknown): { type: unknown; message: unknown; cause: unknown; fields: unknown } {
  const e = error as Error;
  return { type: e.constructor, message: e.message, cause: e.cause, fields: Object.fromEntries(Object.entries(e)) };
}

/** What `attempt` rejects with, as whole() reads it; 'resolved' when it does not reject. */
function rejection(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => 'resolved',
    (e: unknown) => whole(e),
  );
}

/** A plain ContainerRuntimeError with this message, as whole() reads it. */
function runtimeError(message: string): ReturnType<typeof whole> {
  return { type: ContainerRuntimeError, message, cause: undefined, fields: { name: 'ContainerRuntimeError' } };
}

/**
 * whole() of an error whose class the runtime keeps to itself (DockerTimedOut, R1-DOCS-001): its type is read as its
 * class's name and whether it is a ContainerRuntimeError, the rest as whole() reads it. Anything not an Error (a cause
 * that is missing) is itself, so it fails the comparison as a difference rather than as a TypeError.
 */
function wholeUnexported(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  return { ...whole(error), type: [error.constructor.name, error instanceof ContainerRuntimeError] };
}

/** A DockerTimedOut with this message, as wholeUnexported() reads it: no cause, its name its one own field. */
function dockerTimedOut(message: string): ReturnType<typeof whole> {
  return { type: ['DockerTimedOut', true], message, cause: undefined, fields: { name: 'DockerTimedOut' } };
}

/**
 * Date frozen at NOW for each test of the describe that calls this (R1-ASR-004): a duration the runtime takes from
 * Date.now() — agent.isolation_ready's durationMs — is then exactly the time a test lets pass, 0 unless it advances it.
 */
function freezeDate(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

/** Has every command `runner` runs from now on take `stepMs` of the (faked) Date, as it is called. */
function takesTime(runner: FakeRunner, stepMs: number): void {
  const run = runner.run.bind(runner);
  runner.run = (command, args, options) => {
    vi.setSystemTime(Date.now() + stepMs);
    return run(command, args, options);
  };
}

const SOCKET = 'unix:///Users/u/.colima/default/docker.sock';
const STATUS = JSON.stringify({ runtime: 'docker', docker_socket: SOCKET });
const HOME_ID = 'abcd1234';
const NETWORK = `asha-${HOME_ID}`;
const PORT = 51234;
/** The runtime's clock: dates the files placed in a container's /workspace. */
const NOW = new Date('2026-09-29T00:00:00.000Z');
const SUBNET = '172.18.0.0/16';
/** `docker network inspect --format '{{json .}}'` of the network as created, with fields overridden. */
const inspected = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    Name: NETWORK,
    Driver: 'bridge',
    EnableIPv6: false,
    IPAM: { Driver: 'default', Config: [{ Subnet: SUBNET, Gateway: '172.18.0.1' }] },
    Options: { 'com.docker.network.bridge.name': `asha${HOME_ID}`, 'com.docker.network.bridge.enable_icc': 'false' },
    ...over,
  });
/** The rule install's output in asha's own VM: the boot id whose table was checked, then its summary. */
const BOOT_LINE = `asha-isolation: boot ${FAKE_VM_BOOT_ID}\n`;
const INSTALLED = ok(`${BOOT_LINE}asha-isolation: ready jump_fixed=0 input_jump_fixed=0 home_rules_replaced=1\n`);
/** The whole-table mount read (asha-vm R6 (a)): its command line, and a VM's answer with no host mount. */
const MOUNT_READ_LINE = 'colima ssh --profile default -- sh -c cat /proc/sys/kernel/random/boot_id; cat /proc/mounts';
const CLEAN_VM = ok(`${FAKE_VM_BOOT_ID}\n${FAKE_VM_MOUNTS}`);
/** A machine and the fixture size sets a created VM is sized from (asha-vm A11's). */
const MACHINE = { memoryGiB: 512, cpus: 32 };
const SIZE_SETS = { full: { cpus: 16, memoryGiB: 48, diskGiB: 300 }, base: { cpus: 4, memoryGiB: 9, diskGiB: 100 } };
const SSH = `colima ssh --profile default -- sudo sh -s`;

/** Two source digests of one image, and the tag each is built and run as. */
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const TAG_A = `img:${'a'.repeat(64)}`;
const TAG_B = `img:${'b'.repeat(64)}`;

/** Every runner `setup` gave a runtime in the running test, with that runtime's profile: read by {@link neverStops}. */
const madeBySetup: { readonly runner: FakeRunner; readonly profile: string }[] = [];

/**
 * The colima calls among `calls` that asha must never make (asha-vm R4), read as colima reads them
 * (`tests/helpers/r4-calls.ts`): a `stop`, `restart` or `delete`, and one that does not name exactly `profile` in
 * every spelling it uses (`--profile`, `--profile=`, `-p`, a positional profile, `COLIMA_PROFILE`), or names none and
 * so acts on `default` — but `colima list --json`, which lists every profile and changes none.
 */
function forbiddenColimaCalls(calls: readonly RecordedCommand[], profile: string): string[] {
  return calls
    .filter((c) => c.command === 'colima')
    .filter((c) =>
      colimaBreaks(
        { command: c.command, args: c.args, ...(c.options.env === undefined ? {} : { env: c.options.env }) },
        profile,
      ),
    )
    .map((c) => ['colima', ...c.args].join(' '));
}

// asha-vm A6, across every scenario of this file: whatever a test drove, no runtime `setup` made ran a colima stop,
// restart or delete, or a colima command against a profile other than its own.
afterEach(() => {
  const forbidden = madeBySetup.flatMap(({ runner, profile }) => forbiddenColimaCalls(runner.calls, profile));
  madeBySetup.length = 0;
  expect(forbidden).toEqual([]);
});

/**
 * A runtime of asha's own VM on `runner`. Unless `mounts` is
 * 'scripted', the whole-table mount read is answered with a VM that mounts nothing of the host, ahead of whatever the
 * test scripted for `colima ssh`.
 */
function setup<R extends FakeRunner>(
  runner: R,
  options: { readonly mounts?: 'clean' | 'scripted'; readonly profile?: string } = {},
) {
  const logger = new RecordingLogger();
  const launcher = new FakeLauncher();
  const interactive = new FakeInteractive();
  const profile = options.profile ?? 'default';
  if (options.mounts !== 'scripted') runner.first(MOUNT_READ_LINE.replace('default', profile), CLEAN_VM);
  madeBySetup.push({ runner, profile });
  const runtime = new ColimaRuntime({
    runner,
    launcher,
    interactive,
    logger,
    profile,
    homeId: HOME_ID,
    clock: () => NOW,
    machine: () => MACHINE,
    sizeSets: SIZE_SETS,
  });
  return { runtime, runner, logger, launcher, interactive };
}

/**
 * Every double's record at once (R1-MCK-010): the runner's calls, the logger's entries, and what each launcher
 * started, so one comparison checks every call's count and arguments and that nothing else was called.
 */
function recorded(parts: {
  readonly runner: FakeRunner;
  readonly logger: RecordingLogger;
  readonly launcher: FakeLauncher;
  readonly interactive: FakeInteractive;
}) {
  return {
    calls: parts.runner.calls,
    entries: parts.logger.entries,
    // Each started client with the signals it was sent; each attached one with what was written to its stdin,
    // whether that was ended, and its signals: so "nothing else was called" covers kill(), write() and end() too.
    launched: parts.launcher.launched.map((p) => ({
      command: p.command,
      args: p.args,
      options: p.options,
      signals: p.signals,
    })),
    attached: parts.interactive.launched.map((p) => ({
      command: p.command,
      args: p.args,
      options: p.options,
      written: p.written,
      ended: p.ended,
      signals: p.signals,
    })),
  };
}

/** recorded(), each attached run's two readers read as their types: the caller's own, and the runtime's wrapper. */
function recordedAttached(parts: Parameters<typeof recorded>[0]) {
  return {
    ...recorded(parts),
    attached: parts.interactive.launched.map((p) => ({
      command: p.command,
      args: p.args,
      options: { ...p.options, onStdout: typeof p.options.onStdout, onStderrLine: typeof p.options.onStderrLine },
      written: p.written,
      ended: p.ended,
      signals: p.signals,
    })),
  };
}

/**
 * runAttached's `docker run` of `name` (image m:1) on `network`, as recordedAttached() reads it: confined, read-only,
 * on colima's socket.
 */
function attachedRun(
  name: string,
  network = 'asha-m-1',
  client: { written: string[]; ended: boolean; signals: NodeJS.Signals[] } = { written: [], ended: false, signals: [] },
) {
  return {
    command: 'docker',
    args: [
      ...['run', '--pull', 'never', '--interactive', '--rm', '--name', name, '--network', network],
      ...['--label', `asha.home=${HOME_ID}`, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'],
      ...[
        '--pids-limit',
        '256',
        '--cpus',
        '1',
        '--memory',
        '512m',
        '--read-only',
        '--tmpfs',
        '/tmp:rw,size=64m',
        'm:1',
      ],
    ],
    options: { env: { DOCKER_HOST: SOCKET }, onStdout: 'function', onStderrLine: 'function' },
    ...client,
  };
}

/**
 * What `calls` leaves out of each streamed command, by its index in `calls`: its standard input read in full (as
 * text), whether it passed onStdout and onStderr (the runtime's own closures), its stderrFile and its signal. With
 * recorded(), every option a streamed command was given.
 */
function streams(runner: FakeRunner) {
  return [...runner.streamOptions].map(([index, o]) => ({
    index,
    stdin: o.stdin === undefined ? undefined : present(runner.stdins.get(index), `stdin ${String(index)}`).toString(),
    onStdout: typeof o.onStdout,
    stderrFile: o.stderrFile,
    onStderr: typeof o.onStderr,
    signal: o.signal,
  }));
}

/** Scripts the network and rule steps of a first confinement, all succeeding. */
function confines(runner: FakeRunner): FakeRunner {
  return runner
    .on('docker ps --all --quiet --filter label=', ok(''))
    .on('docker volume ls', ok(''))
    .on('docker network ls', ok(''))
    .on('docker network create', ok('e7a7b590\n'))
    .on('docker network inspect', ok(inspected()))
    .on('colima ssh', INSTALLED);
}

/** A command as FakeRunner records it. */
function call(command: string, args: readonly string[], options: RecordedCommand['options']): RecordedCommand {
  return { command, args, options };
}
/** The options of a docker call on colima's socket within the usual 60 s bound (DOCKER_TIMEOUT_MS). */
const DOCKER_CALL = { timeoutMs: 60_000, env: { DOCKER_HOST: SOCKET } };
/** A docker call on colima's socket within the usual 60 s bound. */
const dockerCall = (...args: string[]): RecordedCommand => call('docker', args, DOCKER_CALL);
/** The probes and colima's status, each bounded at 30 s (host-tools PROBE_TIMEOUT_MS, STATUS_TIMEOUT_MS). */
/** colima's probe, naming the runtime's profile: `colima version` alone would read `default`'s server (asha-vm R4). */
const COLIMA_VERSION = call('colima', ['version', '--profile', 'default'], { timeoutMs: 30_000 });
const DOCKER_VERSION = call('docker', ['--version'], { timeoutMs: 30_000 });
const BREW_VERSION = call('brew', ['--version'], { timeoutMs: 30_000 });
const COLIMA_STATUS = call('colima', ['status', '--profile', 'default', '--json'], { timeoutMs: 30_000 });
/** colima start, bounded at 10 minutes; a brew install at 15. */
const COLIMA_START = call(
  'colima',
  ['start', '--profile', 'default', '--mount', 'none', '--activate=false', '--ssh-config=false'],
  { timeoutMs: 600_000 },
);
/** colima's listing of its profiles, bounded at 30 s; and one that lists the runtime's profile, stopped. */
const COLIMA_LIST = call('colima', ['list', '--json'], { timeoutMs: 30_000 });
const listedAs = (status: string, name = 'default'): string =>
  `${JSON.stringify({ name, status, arch: 'aarch64', cpus: 4, memory: 9_663_676_416, disk: 107_374_182_400, runtime: 'docker' })}\n`;
const LISTED_STOPPED = ok(listedAs('Stopped'));
/** The create command of `profile` at three sizes, bounded at 10 minutes (asha-vm R2, R3). */
const colimaCreate = (profile: string, cpus: number, memoryGiB: number, diskGiB: number): RecordedCommand =>
  call(
    'colima',
    [
      'start',
      '--profile',
      profile,
      '--cpus',
      String(cpus),
      '--memory',
      String(memoryGiB),
      '--disk',
      String(diskGiB),
      '--runtime',
      'docker',
      '--vm-type',
      'vz',
      '--mount-type',
      'virtiofs',
      '--mount',
      'none',
      '--vz-rosetta=false',
      '--activate=false',
      '--ssh-config=false',
    ],
    { timeoutMs: 600_000 },
  );
const brewInstall = (formula: string) => call('brew', ['install', formula], { timeoutMs: 900_000 });
/** The rule install's colima ssh: bounded at 30 s, its script on stdin. */
const RULE_INSTALL = call('colima', ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-s'], {
  timeoutMs: 30_000,
  stdin: installScript(HOME_ID, PORT),
});
const NETWORK_INSPECT = dockerCall('network', 'inspect', '--format', '{{json .}}', NETWORK);
/** The calls the first confinement of a daemon's life runs, after colima status: every docker call on colima's socket, bounded. */
const FIRST_CONFINE_CALLS = [
  dockerCall('ps', '--all', '--quiet', '--filter', `label=asha.home=${HOME_ID}`),
  dockerCall('volume', 'ls', '--quiet', '--filter', `label=asha.home=${HOME_ID}`),
  dockerCall('network', 'ls', '--filter', `name=^${NETWORK}$`, '--format', '{{.Name}}'),
  dockerCall(
    'network',
    'create',
    '--driver',
    'bridge',
    '--opt',
    `com.docker.network.bridge.name=asha${HOME_ID}`,
    '--opt',
    'com.docker.network.bridge.enable_icc=false',
    '--ipv6=false',
    NETWORK,
  ),
  NETWORK_INSPECT,
  RULE_INSTALL,
];
/** A ready runtime's commands up to its confinement: the probes and colima's status. */
/** The whole-table mount read: one colima ssh, bounded at 30 s, with no standard input. */
const MOUNT_READ = call(
  'colima',
  ['ssh', '--profile', 'default', '--', 'sh', '-c', 'cat /proc/sys/kernel/random/boot_id; cat /proc/mounts'],
  { timeoutMs: 30_000 },
);
const READY_CALLS = [COLIMA_VERSION, DOCKER_VERSION, COLIMA_STATUS, MOUNT_READ];
/** A later readiness check of a runtime whose VM's table was read: the probes and the status, and no mount read. */
const STATUS_CALLS = [COLIMA_VERSION, DOCKER_VERSION, COLIMA_STATUS];
/** A stopped VM started (asha-vm R2 (b)): the status, the listing, the start, the status again, and its mount table read. */
const STARTED_CALLS = [...STATUS_CALLS, COLIMA_LIST, COLIMA_START, COLIMA_STATUS, MOUNT_READ];

/** colima.ready, as ensureReady logs it once colima runs. */
const colimaReady = (started: boolean): LogEntry => ({
  level: 'info',
  event: 'colima.ready',
  fields: { profile: 'default', dockerHost: SOCKET, started },
});
const COLIMA_STARTING: LogEntry = { level: 'info', event: 'colima.starting', fields: { profile: 'default' } };
const NETWORK_CREATED: LogEntry = {
  level: 'info',
  event: 'isolation.network_created',
  fields: { network: NETWORK, bridge: `asha${HOME_ID}`, subnets: [SUBNET] },
};
/** agent.isolation_ready after INSTALLED's script, with the time the confinement took (R14). */
const isolationReady = (
  durationMs: number,
  fixed: { jumpFixed: boolean; inputJumpFixed: boolean; homeRulesReplaced: boolean } = {
    jumpFixed: false,
    inputJumpFixed: false,
    homeRulesReplaced: true,
  },
): LogEntry => ({
  level: 'info',
  event: 'agent.isolation_ready',
  fields: { homeId: HOME_ID, network: NETWORK, hostPort: PORT, ...fixed, durationMs },
});
/** host_tool.installing and host_tool.installed of one formula. */
const installed = (tool: string): LogEntry[] => [
  { level: 'info', event: 'host_tool.installing', fields: { tool, formula: tool } },
  { level: 'info', event: 'host_tool.installed', fields: { tool, formula: tool } },
];

/** The inspect of TAG_A's labels, its build lock's session (bounded at 1,410 s, debt-paydown-2 R4), and its build. */
const INSPECT_A = dockerCall('image', 'inspect', '--format', '{{ json .Config.Labels }}', TAG_A);
const LOCK_SESSION_A = call(
  'colima',
  ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-c', imageLockScript('a'.repeat(64))],
  { timeoutMs: 1_410_000 },
);
const buildA = (contextDir = '/ctx'): RecordedCommand =>
  call('docker', ['build', '--network=none', '--label', `asha.source=${DIGEST_A}`, '--tag', TAG_A, contextDir], {
    timeoutMs: 600_000,
    env: { DOCKER_HOST: SOCKET },
  });
const BUILDING_A: LogEntry = { level: 'info', event: 'image.building', fields: { tag: TAG_A, sourceDigest: DIGEST_A } };

describe('ColimaRuntime.ensureReady', () => {
  freezeDate();

  it('only probes when colima and docker are installed and colima is running, then confines containers', async () => {
    const runner = confines(
      new FakeRunner().on('colima version', ok('0.10.1')).on('docker --version', ok()).on('colima status', ok(STATUS)),
    );
    // Each command takes 100 ms: the confinement's six, 600 ms in all, are its durationMs (R14).
    takesTime(runner, 100);
    const parts = setup(runner);

    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('ready');

    expect(recorded(parts)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS],
      entries: [colimaReady(false), NETWORK_CREATED, isolationReady(600)],
      launched: [],
      attached: [],
    });
  });

  // Each of the script's three flags read into its own field: none swapped with another, none a constant.
  it.each([
    [
      'jump_fixed=1 input_jump_fixed=0 home_rules_replaced=0',
      { jumpFixed: true, inputJumpFixed: false, homeRulesReplaced: false },
    ],
    [
      'jump_fixed=0 input_jump_fixed=1 home_rules_replaced=0',
      { jumpFixed: false, inputJumpFixed: true, homeRulesReplaced: false },
    ],
    [
      'jump_fixed=0 input_jump_fixed=0 home_rules_replaced=0',
      { jumpFixed: false, inputJumpFixed: false, homeRulesReplaced: false },
    ],
    [
      'jump_fixed=1 input_jump_fixed=1 home_rules_replaced=1',
      { jumpFixed: true, inputJumpFixed: true, homeRulesReplaced: true },
    ],
  ])("logs agent.isolation_ready with the rule install's own summary: %s", async (summary, fixed) => {
    const runner = confines(
      new FakeRunner()
        .on('colima ssh', ok(`${BOOT_LINE}asha-isolation: ready ${summary}\n`))
        .on('colima version', ok('0.10.1'))
        .on('docker --version', ok())
        .on('colima status', ok(STATUS)),
    );
    const parts = setup(runner);

    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('ready');

    expect(recorded(parts)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS],
      entries: [colimaReady(false), NETWORK_CREATED, isolationReady(0, fixed)],
      launched: [],
      attached: [],
    });
  });

  it('starts colima when it is installed but stopped', async () => {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', fail(1, 'colima is not running'), ok(STATUS))
      .on('colima list', LISTED_STOPPED)
      .on('colima start', ok());
    const parts = setup(confines(runner));

    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('started');

    expect(recorded(parts)).toEqual({
      calls: [...STARTED_CALLS, ...FIRST_CONFINE_CALLS],
      entries: [COLIMA_STARTING, colimaReady(true), NETWORK_CREATED, isolationReady(0)],
      launched: [],
      attached: [],
    });
  });

  it('installs colima with Homebrew when it is missing, then starts it', async () => {
    const runner = new FakeRunner()
      .on('colima version', 'not-found', ok())
      .on('brew --version', ok('Homebrew 6'))
      .on('brew install colima', ok())
      .on('docker --version', ok())
      .on('colima status', fail(1, 'not running'), ok(STATUS))
      .on('colima list', LISTED_STOPPED)
      .on('colima start', ok());
    const parts = setup(confines(runner));

    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('installed');

    expect(recorded(parts)).toEqual({
      calls: [COLIMA_VERSION, BREW_VERSION, brewInstall('colima'), ...STARTED_CALLS, ...FIRST_CONFINE_CALLS],
      entries: [...installed('colima'), COLIMA_STARTING, colimaReady(true), NETWORK_CREATED, isolationReady(0)],
      launched: [],
      attached: [],
    });
  });

  it('installs the docker CLI when only it is missing', async () => {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', 'not-found', ok())
      .on('brew --version', ok())
      .on('brew install docker', ok())
      .on('colima status', ok(STATUS));
    const parts = setup(confines(runner));

    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('installed');
    expect(recorded(parts)).toEqual({
      calls: [
        COLIMA_VERSION,
        DOCKER_VERSION,
        BREW_VERSION,
        brewInstall('docker'),
        DOCKER_VERSION,
        COLIMA_STATUS,
        MOUNT_READ,
        ...FIRST_CONFINE_CALLS,
      ],
      entries: [...installed('docker'), colimaReady(false), NETWORK_CREATED, isolationReady(0)],
      launched: [],
      attached: [],
    });
  });

  it('fails with PrerequisiteMissing when Homebrew is absent', async () => {
    const runner = new FakeRunner().on('colima version', 'not-found').on('brew --version', 'not-found');
    const parts = setup(runner);

    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    const remedy = 'install it from https://brew.sh, then retry (needed to install colima)';
    expect(whole(error)).toEqual({
      type: PrerequisiteMissing,
      message: `Homebrew is required and not installed: ${remedy}`,
      cause: undefined,
      fields: { name: 'PrerequisiteMissing', prerequisite: 'Homebrew', remedy },
    });
    expect(recorded(parts)).toEqual({
      calls: [COLIMA_VERSION, BREW_VERSION],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it("surfaces brew's output when the install fails", async () => {
    const runner = new FakeRunner()
      .on('colima version', 'not-found')
      .on('brew --version', ok())
      .on('brew install colima', { code: 1, stdout: 'Downloading…', stderr: 'Error: no bottle available' });
    const parts = setup(runner);

    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ToolInstallFailed,
      message: 'installing colima with Homebrew failed:\nDownloading…\nError: no bottle available',
      cause: undefined,
      fields: { name: 'ToolInstallFailed', tool: 'colima', output: 'Downloading…\nError: no bottle available' },
    });
    expect(recorded(parts)).toEqual({
      calls: [COLIMA_VERSION, BREW_VERSION, brewInstall('colima')],
      entries: [{ level: 'info', event: 'host_tool.installing', fields: { tool: 'colima', formula: 'colima' } }],
      launched: [],
      attached: [],
    });
  });

  it('fails when brew exits 0 but the tool still does not run', async () => {
    const runner = new FakeRunner()
      .on('colima version', 'not-found')
      .on('brew --version', ok())
      .on('brew install colima', ok());
    const parts = setup(runner);
    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    const output = 'brew install colima exited 0 but colima is still not runnable: colima is not on PATH';
    expect(whole(error)).toEqual({
      type: ToolInstallFailed,
      message: `installing colima with Homebrew failed:\n${output}`,
      cause: undefined,
      fields: { name: 'ToolInstallFailed', tool: 'colima', output },
    });
    expect(recorded(parts)).toEqual({
      calls: [COLIMA_VERSION, BREW_VERSION, brewInstall('colima'), COLIMA_VERSION],
      entries: [{ level: 'info', event: 'host_tool.installing', fields: { tool: 'colima', formula: 'colima' } }],
      launched: [],
      attached: [],
    });
  });

  it("starts a stopped VM once for an ensureRunning and an ensureReady at once: the boot's install and a launch share one start (host-pack-auto-install R15)", async () => {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', fail(1, 'colima is not running'), ok(STATUS))
      .on('colima list', LISTED_STOPPED)
      .on('colima start', ok());
    const parts = setup(confines(runner));

    // The install's ensureRunning asks first; the launch's ensureReady in the same turn, before either has settled.
    const outcomes = await Promise.all([parts.runtime.ensureRunning(), parts.runtime.ensureReady(PORT)]);

    // One start, by the first; the second finds the VM running and confines it.
    expect({ outcomes, ...recorded(parts) }).toEqual({
      outcomes: ['started', 'ready'],
      calls: [...STARTED_CALLS, ...STATUS_CALLS, ...FIRST_CONFINE_CALLS],
      entries: [COLIMA_STARTING, colimaReady(true), colimaReady(false), NETWORK_CREATED, isolationReady(0)],
      launched: [],
      attached: [],
    });
  });

  it('fails at once, with the command output, when the create fails and colima then lists no such profile', async () => {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', fail(1, 'not running'))
      .on('colima list', ok(''))
      .on('colima start', fail(1, 'FATA error starting vm: insufficient memory'));
    const parts = setup(runner);

    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerRuntimeError,
      message: 'colima start --profile default failed:\n\nFATA error starting vm: insufficient memory',
      cause: undefined,
      fields: { name: 'ContainerRuntimeError' },
    });
    expect(recorded(parts)).toEqual({
      calls: [...STATUS_CALLS, COLIMA_LIST, colimaCreate('default', 16, 48, 300), COLIMA_LIST],
      entries: [COLIMA_STARTING],
      launched: [],
      attached: [],
    });
  });

  it('starts nothing when the status fails for any reason but a stopped VM, and says the status with its output', async () => {
    // The studio, 2026-11-05: a daemon that outlived its login session ran lima, which panicked looking up its user.
    const panic = 'panic: user: unknown userid 501\n\ngoroutine 1 [running]:';
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', fail(2, panic))
      .on('colima list', LISTED_STOPPED)
      .on('colima start', ok());
    const parts = setup(runner);

    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    expect(whole(error)).toEqual(
      runtimeError(`colima status --profile default failed, so colima was not started:\n\n${panic}`),
    );
    expect(recorded(parts)).toEqual({
      calls: [...STATUS_CALLS, COLIMA_LIST],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it('starts a VM colima says is not running, in its own words for a named profile', async () => {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on(
        'colima status',
        fail(1, 'time="2026-11-05T08:11:04-06:00" level=fatal msg="colima [profile=default] is not running"'),
        ok(STATUS),
      )
      .on('colima list', LISTED_STOPPED)
      .on('colima start', ok());
    const parts = setup(runner);

    await parts.runtime.ensureRunning();
    expect(recorded(parts).calls).toEqual(STARTED_CALLS);
  });

  it('fails naming the status when colima starts but its status still fails, and confines nothing', async () => {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', fail(1, 'colima is not running'), fail(1, 'FATA[0000] error retrieving current runtime'))
      .on('colima list', LISTED_STOPPED)
      .on('colima start', ok());
    const parts = setup(runner);

    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);

    // A plain ContainerRuntimeError, never a ContainerIsolationFailed: nothing was confined.
    expect(whole(error)).toEqual(
      runtimeError('colima started but its status still fails:\nFATA[0000] error retrieving current runtime'),
    );
    expect(recorded(parts)).toEqual({
      calls: [...STATUS_CALLS, COLIMA_LIST, COLIMA_START, COLIMA_STATUS],
      entries: [COLIMA_STARTING],
      launched: [],
      attached: [],
    });
  });
});

/** asha's own profile, as the tests of R2's and R6's words name it. */
const ASHA_STATUS = call('colima', ['status', '--profile', 'asha', '--json'], { timeoutMs: 30_000 });
const ASHA_START = call(
  'colima',
  ['start', '--profile', 'asha', '--mount', 'none', '--activate=false', '--ssh-config=false'],
  { timeoutMs: 600_000 },
);
const ASHA_MOUNT_READ = call(
  'colima',
  ['ssh', '--profile', 'asha', '--', 'sh', '-c', 'cat /proc/sys/kernel/random/boot_id; cat /proc/mounts'],
  { timeoutMs: 30_000 },
);
const ASHA_PROBES = [
  call('colima', ['version', '--profile', 'asha'], { timeoutMs: 30_000 }),
  DOCKER_VERSION,
  ASHA_STATUS,
];
const ashaStarting: LogEntry = { level: 'info', event: 'colima.starting', fields: { profile: 'asha' } };
const ashaReady = (started: boolean): LogEntry => ({
  level: 'info',
  event: 'colima.ready',
  fields: { profile: 'asha', dockerHost: SOCKET, started },
});
/** colima's words for a stopped profile and for a missing one alike (the probe). */
const NOT_RUNNING = fail(1, 'time="2026-11-25T10:00:00-06:00" level=fatal msg="colima [profile=asha] is not running"');
/** NOT_RUNNING as bringUp says it after a listing that fails (R1-DESIGN-003). */
const NOT_RUNNING_FAILED =
  'colima status --profile asha failed:\n\ntime="2026-11-25T10:00:00-06:00" level=fatal msg="colima [profile=asha] is not running"';
/** A runner whose host tools are installed. */
const tools = () => new FakeRunner().on('colima version', ok()).on('docker --version', ok());
/** The shared VM, listed beside whatever a test lists of asha's. */
const SHARED_LISTED = listedAs('Running', 'default');

describe("asha's VM: found in colima's listing, then created or started with the no-mount commands (asha-vm R2, R3; A2)", () => {
  it('creates a VM colima does not list, at the sizes the rule gives this machine: the status, the listing, exactly the create command', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING, ok(STATUS))
      .on('colima list', ok(SHARED_LISTED))
      .on('colima start', ok());
    const parts = setup(runner, { profile: 'asha' });

    await expect(parts.runtime.ensureRunning()).resolves.toBe('started');

    // MACHINE is 512 GiB and 32 CPUs: the full set, whole.
    expect(recorded(parts)).toEqual({
      calls: [...ASHA_PROBES, COLIMA_LIST, colimaCreate('asha', 16, 48, 300), ASHA_STATUS, ASHA_MOUNT_READ],
      entries: [ashaStarting, ashaReady(true)],
      launched: [],
      attached: [],
    });
    const create = callAt(runner, 4).args;
    expect(['--mount', '--activate=false', '--ssh-config=false'].map((flag) => create.includes(flag))).toEqual([
      true,
      true,
      true,
    ]);
    expect(create[create.indexOf('--mount') + 1]).toBe('none');
  });

  it('sizes the create from the machine it is given: a 48 GiB, 2 CPU machine gets the base set and its own CPUs', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING, ok(STATUS))
      .on('colima list', ok(''))
      .on('colima start', ok());
    const logger = new RecordingLogger();
    runner.first('colima ssh --profile asha -- sh -c', CLEAN_VM);
    const runtime = new ColimaRuntime({
      runner,
      launcher: new FakeLauncher(),
      interactive: new FakeInteractive(),
      logger,
      profile: 'asha',
      homeId: HOME_ID,
      clock: () => NOW,
      machine: () => ({ memoryGiB: 48, cpus: 2 }),
      sizeSets: SIZE_SETS,
    });

    await runtime.ensureRunning();

    expect(runner.calls).toEqual([
      ...ASHA_PROBES,
      COLIMA_LIST,
      colimaCreate('asha', 2, 9, 100),
      ASHA_STATUS,
      ASHA_MOUNT_READ,
    ]);
  });

  it('starts a VM colima lists as Stopped with exactly the start command, which names no size', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING, ok(STATUS))
      .on('colima list', ok(`${SHARED_LISTED}${listedAs('Stopped', 'asha')}`))
      .on('colima start', ok());
    const parts = setup(runner, { profile: 'asha' });

    await expect(parts.runtime.ensureRunning()).resolves.toBe('started');

    expect(recorded(parts)).toEqual({
      calls: [...ASHA_PROBES, COLIMA_LIST, ASHA_START, ASHA_STATUS, ASHA_MOUNT_READ],
      entries: [ashaStarting, ashaReady(true)],
      launched: [],
      attached: [],
    });
  });

  it('reads no listing and starts nothing when the status exits 0', async () => {
    const runner = tools().on('colima status', ok(STATUS));
    const parts = setup(runner, { profile: 'asha' });

    await expect(parts.runtime.ensureRunning()).resolves.toBe('ready');

    expect(recorded(parts)).toEqual({
      calls: [...ASHA_PROBES, ASHA_MOUNT_READ],
      entries: [ashaReady(false)],
      launched: [],
      attached: [],
    });
  });

  it('refuses to create on a machine whose VM would have under 9 GiB, and creates nothing', async () => {
    const runner = tools().on('colima status', NOT_RUNNING).on('colima list', ok(''));
    const logger = new RecordingLogger();
    const runtime = new ColimaRuntime({
      runner,
      launcher: new FakeLauncher(),
      interactive: new FakeInteractive(),
      logger,
      profile: 'asha',
      homeId: HOME_ID,
      clock: () => NOW,
      machine: () => ({ memoryGiB: 12, cpus: 8 }),
      sizeSets: SIZE_SETS,
    });

    expect(await rejection(runtime.ensureRunning())).toEqual(
      runtimeError("this machine has 12 GiB of memory; asha's VM needs 9"),
    );
    expect({ calls: runner.calls, entries: logger.entries }).toEqual({
      calls: [...ASHA_PROBES, COLIMA_LIST],
      entries: [],
    });
  });

  it('fails, creating nothing, when a VM must be created and the runtime was given no size sets', async () => {
    const runner = tools().on('colima status', NOT_RUNNING).on('colima list', ok(''));
    const runtime = new ColimaRuntime({
      runner,
      launcher: new FakeLauncher(),
      interactive: new FakeInteractive(),
      logger: new RecordingLogger(),
      profile: 'asha',
      homeId: HOME_ID,
      clock: () => NOW,
      machine: () => MACHINE,
    });

    expect(await rejection(runtime.ensureRunning())).toEqual(
      runtimeError(
        'colima profile asha does not exist and this runtime was given no size sets to create it with (docs/plans/archive/asha-vm.md R8, R17)',
      ),
    );
    expect(runner.calls).toEqual([...ASHA_PROBES, COLIMA_LIST]);
  });
});

describe('colima list --json that fails or does not read fails the readiness check, and nothing is started (asha-vm R2; A3)', () => {
  const listTimedOut = new CommandTimedOut('colima', ['list', '--json'], 30_000);

  it.each([
    [
      'does not answer in 30,000 ms',
      listTimedOut,
      { ...runtimeError('colima list --json did not finish within 30000 ms'), cause: listTimedOut },
    ],
    [
      'exits non-zero',
      fail(1, 'error retrieving instances: exit status 1'),
      runtimeError('colima list --json failed:\n\nerror retrieving instances: exit status 1'),
    ],
    [
      'prints a line that is not JSON',
      ok(`${listedAs('Stopped', 'asha')}WARN[0000] something\n`),
      {
        ...runtimeError('colima list --json printed a line that is not JSON: WARN[0000] something'),
        cause: expect.any(SyntaxError) as unknown,
      },
    ],
    [
      'prints a line with no status',
      ok('{"name":"asha"}\n'),
      runtimeError('colima list --json printed a line that is not an object with a name and a status: {"name":"asha"}'),
    ],
    [
      'prints a line with no name',
      ok('{"status":"Stopped"}\n'),
      runtimeError(
        'colima list --json printed a line that is not an object with a name and a status: {"status":"Stopped"}',
      ),
    ],
  ])('a listing that %s', async (_, listing, expected) => {
    const runner = tools().on('colima status', NOT_RUNNING).on('colima list', listing).on('colima start', ok());
    const parts = setup(runner, { profile: 'asha' });

    // The listing's own error, then the status's failure with its output (R1-DESIGN-003); the listing's error its cause.
    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      ...runtimeError(`${String(expected.message)}\nafter ${NOT_RUNNING_FAILED}`),
      cause: expect.any(ContainerRuntimeError) as unknown,
    });
    expect(whole((error as Error).cause)).toEqual(expected);

    // The status and the listing; no colima start.
    expect(recorded(parts)).toEqual({ calls: [...ASHA_PROBES, COLIMA_LIST], entries: [], launched: [], attached: [] });
  });

  it('a line with no runtime key parses: a VM listed Stopped without one is started', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING, ok(STATUS))
      .on(
        'colima list',
        ok('{"name":"asha","status":"Stopped","arch":"aarch64","cpus":2,"memory":2147483648,"disk":21474836480}\n'),
      )
      .on('colima start', ok());
    const parts = setup(runner, { profile: 'asha' });

    await expect(parts.runtime.ensureRunning()).resolves.toBe('started');

    expect(parts.runner.calls).toEqual([...ASHA_PROBES, COLIMA_LIST, ASHA_START, ASHA_STATUS, ASHA_MOUNT_READ]);
  });
});

describe('a VM left half made, or listed as anything but Stopped, is refused and never started (asha-vm R2 (b), (c); A4)', () => {
  const HALF_MADE = fail(
    1,
    'time="2026-11-25T10:00:00-06:00" level=fatal msg="error retrieving current runtime: empty value"',
  );

  it("half made: a status that cannot read the runtime, with the profile listed Running, is refused naming colima stop, with the status's own output", async () => {
    const runner = tools()
      .on('colima status', HALF_MADE)
      .on(
        'colima list',
        ok('{"name":"asha","status":"Running","arch":"aarch64","cpus":2,"memory":2147483648,"disk":21474836480}\n'),
      )
      .on('colima start', ok());
    const parts = setup(runner, { profile: 'asha' });

    expect(await rejection(parts.runtime.ensureReady(PORT))).toEqual(
      runtimeError(
        'asha\'s VM is running but colima cannot read its runtime, as a create or a start that was interrupted leaves it; run "colima stop --profile asha" and start asha again (asha never stops a VM itself)\n\ntime="2026-11-25T10:00:00-06:00" level=fatal msg="error retrieving current runtime: empty value"',
      ),
    );
    expect(recorded(parts)).toEqual({ calls: [...ASHA_PROBES, COLIMA_LIST], entries: [], launched: [], attached: [] });
  });

  it.each([
    ['listed Stopped', ok(listedAs('Stopped', 'asha'))],
    ['not listed', ok(SHARED_LISTED)],
  ])(
    'half made: the same status with the profile %s fails as before, with the status and its output',
    async (_, listing) => {
      const runner = tools().on('colima status', HALF_MADE).on('colima list', listing).on('colima start', ok());
      const parts = setup(runner, { profile: 'asha' });

      expect(await rejection(parts.runtime.ensureReady(PORT))).toEqual(
        runtimeError(
          'colima status --profile asha failed, so colima was not started:\n\ntime="2026-11-25T10:00:00-06:00" level=fatal msg="error retrieving current runtime: empty value"',
        ),
      );
      expect(recorded(parts)).toEqual({
        calls: [...ASHA_PROBES, COLIMA_LIST],
        entries: [],
        launched: [],
        attached: [],
      });
    },
  );

  it.each([['Running'], ['Broken']])(
    'half made: a profile listed %s under a status that says it is not running is refused naming colima stop',
    async (listed) => {
      const runner = tools()
        .on('colima status', NOT_RUNNING)
        .on('colima list', ok(listedAs(listed, 'asha')))
        .on('colima start', ok());
      const parts = setup(runner, { profile: 'asha' });

      expect(await rejection(parts.runtime.ensureReady(PORT))).toEqual(
        runtimeError(
          `colima lists the profile asha as ${listed} but its status says it is not running; run "colima stop --profile asha" and start asha again`,
        ),
      );
      expect(recorded(parts)).toEqual({
        calls: [...ASHA_PROBES, COLIMA_LIST],
        entries: [],
        launched: [],
        attached: [],
      });
    },
  );
});

describe("a create or a start that lost to another process's waits for the status (asha-vm R2 (d); A4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const LOST = fail(1, 'FATA[0000] instance `colima-asha` already exists');
  const failure = 'colima start --profile asha failed:\n\nFATA[0000] instance `colima-asha` already exists';

  it('contention: a create that exits 1 while the listing then names the profile reads the status 2,000 ms apart and goes on when the third exits 0', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING, NOT_RUNNING, NOT_RUNNING, ok(STATUS))
      .on('colima list', ok(''), ok(listedAs('Running', 'asha')))
      .on('colima start', LOST);
    const parts = setup(runner, { profile: 'asha' });
    // When each status was read, on the fake clock.
    const statusAt: number[] = [];
    const run = runner.run.bind(runner);
    runner.run = (command, args, options) => {
      if (args[0] === 'status') statusAt.push(Date.now() - NOW.getTime());
      return run(command, args, options);
    };

    const outcome = parts.runtime.ensureRunning();
    await vi.advanceTimersByTimeAsync(5_999);
    expect(statusAt).toEqual([0, 2_000, 4_000]);
    await vi.advanceTimersByTimeAsync(1);

    await expect(outcome).resolves.toBe('started');
    expect(statusAt).toEqual([0, 2_000, 4_000, 6_000]);
    expect(recorded(parts)).toEqual({
      calls: [
        ...ASHA_PROBES,
        COLIMA_LIST,
        colimaCreate('asha', 16, 48, 300),
        COLIMA_LIST,
        ASHA_STATUS,
        ASHA_STATUS,
        ASHA_STATUS,
        ASHA_MOUNT_READ,
      ],
      entries: [ashaStarting, ashaReady(true)],
      launched: [],
      attached: [],
    });
  });

  it("contention: thirty failing status reads fail after 60,000 ms with the create's output and the words launch again", async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING)
      .on('colima list', ok(''), ok(listedAs('Running', 'asha')))
      .on('colima start', LOST);
    const parts = setup(runner, { profile: 'asha' });

    let settledAt: number | undefined;
    const outcome = rejection(parts.runtime.ensureRunning()).then((error) => {
      settledAt = Date.now() - NOW.getTime();
      return error;
    });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(settledAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toEqual(
      runtimeError(`${failure}\nanother start of asha's VM may still be running; launch again`),
    );
    expect(settledAt).toBe(60_000);
    expect(recorded(parts)).toEqual({
      calls: [
        ...ASHA_PROBES,
        COLIMA_LIST,
        colimaCreate('asha', 16, 48, 300),
        COLIMA_LIST,
        // Read at 2,000 ms, 4,000 ms, …, 60,000 ms, each bounded by the time left to the deadline, at most 30,000 ms
        // and at least 1 ms (the step 10 review's R1-RELIABILITY-001).
        ...Array.from({ length: 30 }, (_, i) =>
          call('colima', ['status', '--profile', 'asha', '--json'], {
            timeoutMs: Math.max(1, Math.min(30_000, 60_000 - 2_000 * (i + 1))),
          }),
        ),
      ],
      entries: [ashaStarting],
      launched: [],
      attached: [],
    });
  });

  it('contention: status reads that each run to their bound end the wait at 60,000 ms by the clock, each bounded by the time left (the step 10 review: R1-RELIABILITY-001)', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING)
      .on('colima list', ok(''), ok(listedAs('Running', 'asha')))
      .on('colima start', LOST);
    const parts = setup(runner, { profile: 'asha' });
    // After the create, every status read hangs: it takes its whole bound on the fake clock, then times out.
    let created = false;
    const run = runner.run.bind(runner);
    runner.run = (command, args, options) => {
      if (args[0] === 'start') created = true;
      if (!created || args[0] !== 'status') return run(command, args, options);
      runner.calls.push({ command, args, options });
      vi.setSystemTime(Date.now() + options.timeoutMs);
      return Promise.reject(new CommandTimedOut(command, args, options.timeoutMs));
    };

    let settledAt: number | undefined;
    const outcome = rejection(parts.runtime.ensureRunning()).then((error) => {
      settledAt = Date.now() - NOW.getTime();
      return error;
    });
    await vi.advanceTimersByTimeAsync(4_000);

    // Read at 2,000 ms (bound 30,000 ms, to 32,000) and at 34,000 ms (bound 26,000 ms, to 60,000): two reads, not
    // thirty of 30 s each.
    expect(await outcome).toEqual(
      runtimeError(
        `${failure}\nanother start of asha's VM may still be running; launch again\ncolima status --profile asha --json did not finish within 26000 ms`,
      ),
    );
    expect(settledAt).toBe(60_000);
    expect(recorded(parts)).toEqual({
      calls: [
        ...ASHA_PROBES,
        COLIMA_LIST,
        colimaCreate('asha', 16, 48, 300),
        COLIMA_LIST,
        call('colima', ['status', '--profile', 'asha', '--json'], { timeoutMs: 30_000 }),
        call('colima', ['status', '--profile', 'asha', '--json'], { timeoutMs: 26_000 }),
      ],
      entries: [ashaStarting],
      launched: [],
      attached: [],
    });
  });

  it('contention: a start that exits 1 of a VM still listed waits the same way', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING, ok(STATUS))
      .on('colima list', ok(listedAs('Stopped', 'asha')), ok(listedAs('Running', 'asha')))
      .on('colima start', fail(1, 'errors inspecting instance'));
    const parts = setup(runner, { profile: 'asha' });

    const outcome = parts.runtime.ensureRunning();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(outcome).resolves.toBe('started');
    expect(parts.runner.calls).toEqual([
      ...ASHA_PROBES,
      COLIMA_LIST,
      ASHA_START,
      COLIMA_LIST,
      ASHA_STATUS,
      ASHA_MOUNT_READ,
    ]);
  });

  it('contention: a create that exits 1 with no line naming the profile afterwards fails at once, with its output', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING)
      .on('colima list', ok(''), ok(SHARED_LISTED))
      .on('colima start', LOST);
    const parts = setup(runner, { profile: 'asha' });

    // No timer is advanced: it fails without a wait.
    expect(await rejection(parts.runtime.ensureRunning())).toEqual(runtimeError(failure));
    expect(recorded(parts)).toEqual({
      calls: [...ASHA_PROBES, COLIMA_LIST, colimaCreate('asha', 16, 48, 300), COLIMA_LIST],
      entries: [ashaStarting],
      launched: [],
      attached: [],
    });
  });

  it('contention: a listing that fails after the failed create fails the check naming colima list --json, then the create’s own failure', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING)
      .on('colima list', ok(''), fail(1, 'boom'))
      .on('colima start', LOST);
    const parts = setup(runner, { profile: 'asha' });

    // The listing's error, then the create's own failure with its output (R1-DESIGN-003).
    const error = await parts.runtime.ensureRunning().catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      ...runtimeError(
        'colima list --json failed:\n\nboom\nafter colima start --profile asha failed:\n\nFATA[0000] instance `colima-asha` already exists',
      ),
      cause: expect.any(ContainerRuntimeError) as unknown,
    });
    expect(whole((error as Error).cause)).toEqual(runtimeError('colima list --json failed:\n\nboom'));
    expect(parts.runner.calls).toEqual([...ASHA_PROBES, COLIMA_LIST, colimaCreate('asha', 16, 48, 300), COLIMA_LIST]);
  });
});

describe('a VM that mounts a folder of the host runs nothing (asha-vm R5–R7; A9)', () => {
  freezeDate();
  const HOME_MOUNT = 'mount0 /Users/x virtiofs rw,relatime 0 0\n';
  const refusal = (mountPoint: string, type: string) => ({
    type: ContainerIsolationFailed,
    message: `container isolation failed: host mount: colima's VM can read ${mountPoint} on this machine (${type}); asha runs only in a VM that mounts nothing of it`,
    cause: undefined,
    fields: { name: 'ContainerIsolationFailed', what: 'host mount' },
  });
  /** vm.host_mount, with the error it carries read as whole() reads one. */
  const hostMountEntries = (logger: RecordingLogger) =>
    logger.entries.map((e) =>
      e.event === 'vm.host_mount' ? { ...e, fields: { ...e.fields, error: whole(e.fields['error']) } } : e,
    );
  const hostMountLogged = (mountPoint: string, type: string) => ({
    level: 'error',
    event: 'vm.host_mount',
    fields: { profile: 'asha', mountPoint, type, error: refusal(mountPoint, type) },
  });
  const ASHA_RULE_INSTALL = call('colima', ['ssh', '--profile', 'asha', '--', 'sudo', 'sh', '-s'], {
    timeoutMs: 30_000,
    stdin: installScript(HOME_ID, PORT),
  });
  const MOUNTS_KEY = 'colima ssh --profile asha -- sh -c';
  const RULES_KEY = 'colima ssh --profile asha -- sudo sh -s';

  it('host mount: a table with a virtiofs line fails running() naming the mount point, logs vm.host_mount once, and starts nothing', async () => {
    const runner = confines(
      tools()
        .on('colima status', ok(STATUS))
        .on(MOUNTS_KEY, ok(`${FAKE_VM_BOOT_ID}\n${FAKE_VM_MOUNTS}${HOME_MOUNT}`)),
    );
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });

    expect(await rejection(parts.runtime.ensureReady(PORT))).toEqual(refusal('/Users/x', 'virtiofs'));

    // No docker call, no rule, no colima.ready; no container was started.
    expect({ ...recorded(parts), entries: hostMountEntries(parts.logger) }).toEqual({
      calls: [...ASHA_PROBES, ASHA_MOUNT_READ],
      entries: [hostMountLogged('/Users/x', 'virtiofs')],
      launched: [],
      attached: [],
    });
    // The docker socket is not known to a runtime whose VM was refused.
    expect(whole(await parts.runtime.imagePresent('r', DIGEST_A).catch((e: unknown) => e))).toEqual({
      type: DockerSocketUnknown,
      message: 'ColimaRuntime used before ensureReady(); the docker socket is unknown',
      cause: undefined,
      fields: { name: 'DockerSocketUnknown' },
    });
  });

  it.each([
    ['a 9p line', 'mount0 /Users/x 9p rw 0 0\n', '/Users/x', '9p'],
    ['a fuse.sshfs line', ':/Users/x /mnt/x fuse.sshfs rw 0 0\n', '/mnt/x', 'fuse.sshfs'],
    ['a type outside the VM-local list', 'server:/e /mnt/nfs nfs4 rw 0 0\n', '/mnt/nfs', 'nfs4'],
  ])('host mount: a table with %s is refused the same way', async (_, line, mountPoint, type) => {
    const runner = tools()
      .on('colima status', ok(STATUS))
      .on(MOUNTS_KEY, ok(`${FAKE_VM_BOOT_ID}\n${FAKE_VM_MOUNTS}${line}`));
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });

    expect(await rejection(parts.runtime.ensureRunning())).toEqual(refusal(mountPoint, type));
    expect(hostMountEntries(parts.logger)).toEqual([hostMountLogged(mountPoint, type)]);
  });

  it('host mount: a VM whose table was read, then found stopped and started, has its table read again; a read that then fails leaves nothing checked', async () => {
    const runner = tools()
      .on('colima status', ok(STATUS), NOT_RUNNING, ok(STATUS))
      .on('colima list', ok(listedAs('Stopped', 'asha')))
      .on('colima start', ok())
      .on(MOUNTS_KEY, CLEAN_VM, fail(1, 'ssh: connect refused'), ok(`${FAKE_VM_BOOT_ID}\n${HOME_MOUNT}`));
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });
    await expect(parts.runtime.ensureRunning()).resolves.toBe('ready');
    runner.calls.length = 0;

    // The start is followed by a read, though a boot id is already held; it fails.
    expect(await rejection(parts.runtime.ensureRunning())).toEqual({
      type: ContainerIsolationFailed,
      message:
        "container isolation failed: host mount: the VM's mount table could not be read, so nothing is run in it:\n\nssh: connect refused",
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'host mount' },
    });
    expect(runner.calls).toEqual([...ASHA_PROBES, COLIMA_LIST, ASHA_START, ASHA_STATUS, ASHA_MOUNT_READ]);

    // The next check finds the VM running and, with nothing checked, reads the table: the mount is found.
    runner.calls.length = 0;
    expect(await rejection(parts.runtime.ensureRunning())).toEqual(refusal('/Users/x', 'virtiofs'));
    expect(runner.calls).toEqual([...ASHA_PROBES, ASHA_MOUNT_READ]);
  });

  it('host mount: of a table with two, the first is named, and logged once', async () => {
    const table = `${HOME_MOUNT}vz-rosetta /mnt/lima-rosetta virtiofs rw,relatime 0 0\n${FAKE_VM_MOUNTS}`;
    const runner = tools()
      .on('colima status', ok(STATUS))
      .on(MOUNTS_KEY, ok(`${FAKE_VM_BOOT_ID}\n${table}`));
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });

    expect(await rejection(parts.runtime.ensureRunning())).toEqual(refusal('/Users/x', 'virtiofs'));
    expect(hostMountEntries(parts.logger)).toEqual([hostMountLogged('/Users/x', 'virtiofs')]);
  });

  it('host mount: the table is read again after a start, and a mount found then refuses', async () => {
    const runner = tools()
      .on('colima status', NOT_RUNNING, ok(STATUS))
      .on('colima list', ok(listedAs('Stopped', 'asha')))
      .on('colima start', ok())
      .on(MOUNTS_KEY, ok(`${FAKE_VM_BOOT_ID}\n${HOME_MOUNT}`));
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });

    expect(await rejection(parts.runtime.ensureRunning())).toEqual(refusal('/Users/x', 'virtiofs'));
    // One start, by R2; after the refusal no colima start, stop or delete: the VM is left as it is (R7).
    expect(parts.runner.calls).toEqual([...ASHA_PROBES, COLIMA_LIST, ASHA_START, ASHA_STATUS, ASHA_MOUNT_READ]);
  });

  it("host mount: a rule install whose stderr holds the script's host-mount line under exit code 1 fails the launch with the same words and the same log line", async () => {
    const runner = confines(
      tools().on('colima status', ok(STATUS)).on(MOUNTS_KEY, CLEAN_VM).on(RULES_KEY, {
        code: 1,
        stdout: '',
        stderr:
          'asha-isolation: host-mount /Users/x virtiofs\ntime="2026-11-25T10:00:00-06:00" level=fatal msg="exit status 7"\n',
      }),
    );
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });

    expect(await rejection(parts.runtime.ensureReady(PORT))).toEqual(refusal('/Users/x', 'virtiofs'));

    // Every call, exactly: the probes, the status, the whole-table read that passed, the first confinement's sweep and
    // network, and the rule install that refused. No docker call after it, and nothing launched; the VM is ready and its
    // network made, but no agent.isolation_ready.
    expect({ ...recorded(parts), entries: hostMountEntries(parts.logger) }).toEqual({
      calls: [...ASHA_PROBES, ASHA_MOUNT_READ, ...FIRST_CONFINE_CALLS.slice(0, 5), ASHA_RULE_INSTALL],
      entries: [ashaReady(false), NETWORK_CREATED, hostMountLogged('/Users/x', 'virtiofs')],
      launched: [],
      attached: [],
    });
  });

  it('host mount: after the rule install refuses a host mount, nothing is left checked: the next ensureRunning reads the whole table again and refuses (the completion review F5)', async () => {
    const runner = confines(
      tools()
        .on('colima status', ok(STATUS))
        .on(MOUNTS_KEY, CLEAN_VM, ok(`${FAKE_VM_BOOT_ID}\n${FAKE_VM_MOUNTS}${HOME_MOUNT}`))
        .on(RULES_KEY, {
          code: 1,
          stdout: '',
          stderr:
            'asha-isolation: host-mount /Users/x virtiofs\ntime="2026-11-25T10:00:00-06:00" level=fatal msg="exit status 7"\n',
        }),
    );
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });
    expect(await rejection(parts.runtime.ensureReady(PORT))).toEqual(refusal('/Users/x', 'virtiofs'));
    parts.runner.calls.length = 0;
    parts.logger.entries.length = 0;

    // Work that calls only ensureRunning (a pack's install, the egress rules) is refused too, by the whole table.
    expect(await rejection(parts.runtime.ensureRunning())).toEqual(refusal('/Users/x', 'virtiofs'));
    expect({ calls: parts.runner.calls, entries: hostMountEntries(parts.logger) }).toEqual({
      calls: [...ASHA_PROBES, ASHA_MOUNT_READ],
      entries: [hostMountLogged('/Users/x', 'virtiofs')],
    });
  });

  it('host mount: any other failure of the rule install passes through as it is, and logs no vm.host_mount', async () => {
    const runner = confines(
      tools()
        .on('colima status', ok(STATUS))
        .on(RULES_KEY, { code: 1, stdout: '', stderr: 'asha-isolation: verify: host-mount is not what failed\n' }),
    );
    const parts = setup(runner, { profile: 'asha' });

    expect(await rejection(parts.runtime.ensureReady(PORT))).toEqual({
      type: ContainerIsolationFailed,
      message:
        'container isolation failed: rule install: verify: host-mount is not what failed\nasha-isolation: verify: host-mount is not what failed',
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'rule install' },
    });
    expect(parts.logger.entries.filter((e) => e.event === 'vm.host_mount')).toEqual([]);
  });

  /** A ready runtime of asha's VM whose rule install answers `outputs` in turn, its record cleared. */
  async function readyThen(...outputs: string[]) {
    const runner = confines(
      tools()
        .on('colima status', ok(STATUS))
        .on(RULES_KEY, INSTALLED, ...outputs.map((o) => ok(o))),
    );
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });
    runner.first(MOUNTS_KEY, CLEAN_VM);
    await parts.runtime.ensureReady(PORT);
    runner.calls.length = 0;
    parts.logger.entries.length = 0;
    return parts;
  }
  const READY_LINE = 'asha-isolation: ready jump_fixed=0 input_jump_fixed=0 home_rules_replaced=0\n';
  const ASHA_NETWORK_INSPECT = NETWORK_INSPECT;

  it('host mount: a launch whose script reports the boot id already checked reads no table', async () => {
    const parts = await readyThen(`${BOOT_LINE}${READY_LINE}`, `${BOOT_LINE}${READY_LINE}`);

    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('ready');

    expect(parts.runner.calls).toEqual([...ASHA_PROBES, ASHA_NETWORK_INSPECT, ASHA_RULE_INSTALL]);
  });

  it('host mount: a launch whose script reports another boot id reads the whole table once, before any container, and the next launch with that id reads none', async () => {
    const restarted = 'asha-isolation: boot 11111111-2222-4333-8444-555555555555\n';
    const parts = await readyThen(`${restarted}${READY_LINE}`, `${restarted}${READY_LINE}`);
    parts.runner.first(MOUNTS_KEY, ok(`11111111-2222-4333-8444-555555555555\n${FAKE_VM_MOUNTS}`));

    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('ready');
    expect(recorded(parts)).toEqual({
      calls: [...ASHA_PROBES, ASHA_NETWORK_INSPECT, ASHA_RULE_INSTALL, ASHA_MOUNT_READ],
      entries: [
        ashaReady(false),
        {
          level: 'info',
          event: 'agent.isolation_ready',
          fields: {
            homeId: HOME_ID,
            network: NETWORK,
            hostPort: PORT,
            jumpFixed: false,
            inputJumpFixed: false,
            homeRulesReplaced: false,
            durationMs: 0,
          },
        },
      ],
      launched: [],
      attached: [],
    });

    parts.runner.calls.length = 0;
    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('ready');
    expect(parts.runner.calls).toEqual([...ASHA_PROBES, ASHA_NETWORK_INSPECT, ASHA_RULE_INSTALL]);
  });

  it('host mount: a VM restarted with a mount the three families do not cover is refused by the whole-table read its new boot id causes', async () => {
    const restarted = 'asha-isolation: boot 11111111-2222-4333-8444-555555555555\n';
    const parts = await readyThen(`${restarted}${READY_LINE}`);
    parts.runner.first(
      MOUNTS_KEY,
      ok(`11111111-2222-4333-8444-555555555555\n${FAKE_VM_MOUNTS}server:/e /mnt/nfs nfs4 rw 0 0\n`),
    );

    expect(await rejection(parts.runtime.ensureReady(PORT))).toEqual(refusal('/mnt/nfs', 'nfs4'));

    expect(parts.runner.calls).toEqual([...ASHA_PROBES, ASHA_NETWORK_INSPECT, ASHA_RULE_INSTALL, ASHA_MOUNT_READ]);
    expect(parts.logger.entries.some((e) => e.event === 'agent.isolation_ready')).toBe(false);
    expect(hostMountEntries(parts.logger).filter((e) => e.event === 'vm.host_mount')).toEqual([
      hostMountLogged('/mnt/nfs', 'nfs4'),
    ]);
  });

  it("host mount: a rule install that does not report the VM's boot id fails the launch", async () => {
    const parts = await readyThen(READY_LINE);

    expect(await rejection(parts.runtime.ensureReady(PORT))).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: rule install: the script did not report the VM's boot id:\n${READY_LINE.trim()}`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'rule install' },
    });
  });

  it('host mount: a table read that passes 30,000 ms fails naming the bound', async () => {
    const timedOut = new CommandTimedOut('colima', ['ssh'], 30_000);
    const runner = tools().on('colima status', ok(STATUS)).on(MOUNTS_KEY, timedOut);
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });

    const error = await parts.runtime.ensureRunning().catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message:
        "container isolation failed: host mount: the VM's mount table was not read within 30000 ms, so nothing is run in it",
      cause: timedOut,
      fields: { name: 'ContainerIsolationFailed', what: 'host mount' },
    });
    expect((error as Error).cause).toBe(timedOut);
    expect(recorded(parts)).toEqual({
      calls: [...ASHA_PROBES, ASHA_MOUNT_READ],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it.each([
    [
      'exits non-zero',
      fail(1, 'ssh: connect refused'),
      "the VM's mount table could not be read, so nothing is run in it:\n\nssh: connect refused",
    ],
    [
      'prints nothing',
      ok(''),
      "the VM's mount table did not read as a boot id and a table, so nothing is run in it:\n",
    ],
    [
      'prints a boot id and no table',
      ok(`${FAKE_VM_BOOT_ID}\n`),
      `the VM's mount table did not read as a boot id and a table, so nothing is run in it:\n${FAKE_VM_BOOT_ID}`,
    ],
  ])('host mount: a table read that %s refuses, and the next check reads it again', async (_, answer, detail) => {
    const runner = tools().on('colima status', ok(STATUS)).on(MOUNTS_KEY, answer, CLEAN_VM);
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });

    expect(await rejection(parts.runtime.ensureRunning())).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: host mount: ${detail}`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'host mount' },
    });
    await expect(parts.runtime.ensureRunning()).resolves.toBe('ready');
    expect(parts.runner.calls).toEqual([...ASHA_PROBES, ASHA_MOUNT_READ, ...ASHA_PROBES, ASHA_MOUNT_READ]);
  });

  it('host mount: a table with a line that does not read refuses as isolation failed, and the next check reads it again (R1-DESIGN-004)', async () => {
    const runner = tools()
      .on('colima status', ok(STATUS))
      .on(MOUNTS_KEY, ok(`${FAKE_VM_BOOT_ID}\nmount0\n`), CLEAN_VM);
    const parts = setup(runner, { profile: 'asha', mounts: 'scripted' });

    const error = await parts.runtime.ensureRunning().catch((e: unknown) => e);
    const unread = 'a line of the VM\'s /proc/mounts does not read as "<device> <mount point> <type> …": "mount0"';
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: host mount: ${unread}, so nothing is run in it`,
      cause: expect.any(ContainerRuntimeError) as unknown,
      fields: { name: 'ContainerIsolationFailed', what: 'host mount' },
    });
    expect(whole((error as Error).cause)).toEqual(runtimeError(unread));
    await expect(parts.runtime.ensureRunning()).resolves.toBe('ready');
    expect(parts.runner.calls).toEqual([...ASHA_PROBES, ASHA_MOUNT_READ, ...ASHA_PROBES, ASHA_MOUNT_READ]);
  });
});

describe("the rule install script's first step in asha's own VM (asha-vm R6 (b); A10)", () => {
  const script = installScript(HOME_ID, PORT);
  const MOUNT_STEP = `while read -r _dev point type _rest; do
  case "$type" in
    virtiofs|9p|fuse.*) echo "asha-isolation: host-mount $point $type" >&2; exit 7 ;;
  esac
done < /proc/mounts
echo "asha-isolation: boot $(cat /proc/sys/kernel/random/boot_id)"
`;

  it("install script: the mount loop comes before its flock and before any iptables word, refuses on stderr with the prefix, and prints the VM's boot id", () => {
    // The step is the script's first, and the iptables lock is taken straight after it, before anything else runs.
    expect(script.startsWith(`set -eu\n${MOUNT_STEP}exec 9>/run/asha-iptables.lock\n`)).toBe(true);
    const loopEnd = script.indexOf('done < /proc/mounts');
    expect(loopEnd).toBeGreaterThan(0);
    expect(loopEnd).toBeLessThan(script.indexOf('flock'));
    expect(loopEnd).toBeLessThan(script.indexOf('iptables'));
    expect(MOUNT_STEP).toContain('echo "asha-isolation: host-mount $point $type" >&2; exit 7');
    expect(MOUNT_STEP).toContain('echo "asha-isolation: boot $(cat /proc/sys/kernel/random/boot_id)"');
    // The boot id's line comes before the lock too: it is printed whatever the rules' outcome.
    expect(script.indexOf('asha-isolation: boot ')).toBeLessThan(script.indexOf('flock'));
  });

  it.each([
    ['virtiofs', 'mount0 /Users/x virtiofs rw,relatime 0 0', '/Users/x virtiofs'],
    ['9p', 'mount0 /mnt/y 9p rw 0 0', '/mnt/y 9p'],
    ['fuse.sshfs', ':/Users/x /mnt/z fuse.sshfs rw 0 0', '/mnt/z fuse.sshfs'],
  ])(
    'install script, run for real: a %s line exits non-zero with the host-mount line on stderr, before a rule is read or written',
    async (_, line, named) => {
      const vm = await FakeVm.create(DOCKER_TABLE);
      await vm.setMounts(`${FAKE_VM_MOUNTS}${line}\nmount1 /later virtiofs rw 0 0\n`);
      const before = await vm.table();

      const run = await vm.run(script);

      // Only the first is named; nothing on stdout, so no boot id and no summary; the table untouched.
      expect({ run, table: await vm.table() }).toEqual({
        run: { code: 7, stdout: '', stderr: `asha-isolation: host-mount ${named}\n` },
        table: before,
      });
    },
  );

  it('install script, run for real: fusectl, and a type outside the three families, pass the script, which prints the boot id and installs the rules', async () => {
    const vm = await FakeVm.create(DOCKER_TABLE);
    await vm.setMounts(
      `${FAKE_VM_MOUNTS}fusectl /sys/fs/fuse/connections fusectl rw 0 0\nserver:/e /mnt/nfs nfs4 rw 0 0\n`,
    );

    const run = await vm.run(script);

    // Its stderr is the fresh VM's alone — `iptables -C`'s answer for each rule not yet there, 2 of them — with no
    // line of the mount loop's.
    expect(run).toEqual({
      code: 0,
      stdout: `${BOOT_LINE}asha-isolation: ready jump_fixed=1 input_jump_fixed=1 home_rules_replaced=1\n`,
      stderr: 'iptables: Bad rule (does a matching rule exist in that chain?).\n'.repeat(2),
    });
  });
});

describe('asha never stops, restarts or deletes a VM, and runs colima against no profile but its own (asha-vm R4; A6)', () => {
  it('never stops: the check every test of this file ends with finds each forbidden call, and passes the calls asha makes', () => {
    const made = (...args: string[]): RecordedCommand => call('colima', args, { timeoutMs: 1 });
    expect(
      forbiddenColimaCalls(
        [
          made('stop', '--profile', 'asha'),
          made('restart', '--profile', 'asha'),
          made('delete', '--profile', 'asha', '--force'),
          made('status', '--profile', 'default', '--json'),
          made('ssh', '--profile', 'default', '--', 'uname', '-m'),
          made('start', '--profile', 'asha', '--mount', 'none'),
          made('status', '--profile', 'asha', '--json'),
          made('list', '--json'),
          made('version', '--profile', 'asha'),
          made('status', '-p', 'asha', '--json'),
          made('ssh', '--profile=asha', '--', 'colima', 'status', '--profile', 'default'),
          call('docker', ['stop', 'c1'], { timeoutMs: 1 }),
          // Every other spelling colima 0.10.3 accepts: none at all (`default`), `-p x`, `-px`, `-p=x`,
          // `--profile=x`, a positional profile, COLIMA_PROFILE, and a stop behind a global flag.
          made('version'),
          made('status', '--json'),
          made('status', '-p', 'default', '--json'),
          made('status', '-pdefault', '--json'),
          made('status', '-p=default', '--json'),
          made('status', '--profile=default', '--json'),
          made('start', 'default', '--cpus', '4'),
          call('colima', ['status', '--json'], { timeoutMs: 1, env: { COLIMA_PROFILE: 'default' } }),
          made('--profile', 'asha', 'stop'),
          made('status', '--profile', 'asha', '-p', 'default'),
        ],
        'asha',
      ),
    ).toEqual([
      'colima stop --profile asha',
      'colima restart --profile asha',
      'colima delete --profile asha --force',
      'colima status --profile default --json',
      'colima ssh --profile default -- uname -m',
      'colima version',
      'colima status --json',
      'colima status -p default --json',
      'colima status -pdefault --json',
      'colima status -p=default --json',
      'colima status --profile=default --json',
      'colima start default --cpus 4',
      'colima status --json',
      'colima --profile asha stop',
      'colima status --profile asha -p default',
    ]);
  });

  it('never stops: a create, a start, a refusal for a host mount, a half-made VM and a lost create run none of them', async () => {
    const scenarios: FakeRunner[] = [
      tools().on('colima status', NOT_RUNNING, ok(STATUS)).on('colima list', ok('')).on('colima start', ok()),
      tools()
        .on('colima status', NOT_RUNNING, ok(STATUS))
        .on('colima list', ok(listedAs('Stopped', 'asha')))
        .on('colima start', ok()),
      tools()
        .on('colima status', fail(1, 'error retrieving current runtime: empty value'))
        .on('colima list', ok(listedAs('Running', 'asha'))),
      tools().on('colima status', NOT_RUNNING).on('colima list', ok(''), ok('')).on('colima start', fail(1, 'boom')),
    ];
    // Each scenario's outcome, kept: each reached colima and ended as it should (R1-MCK-002).
    const outcomes: unknown[] = [];
    for (const runner of scenarios)
      outcomes.push(await setup(runner, { profile: 'asha' }).runtime.ensureRunning().catch(whole));
    const refused = tools()
      .on('colima status', ok(STATUS))
      .on('colima ssh --profile asha -- sh -c', ok(`${FAKE_VM_BOOT_ID}\nmount0 /Users/x virtiofs rw 0 0\n`));
    outcomes.push(await setup(refused, { profile: 'asha', mounts: 'scripted' }).runtime.ensureRunning().catch(whole));
    expect(outcomes).toEqual([
      'started',
      'started',
      runtimeError(
        'asha\'s VM is running but colima cannot read its runtime, as a create or a start that was interrupted leaves it; run "colima stop --profile asha" and start asha again (asha never stops a VM itself)\n\nerror retrieving current runtime: empty value',
      ),
      runtimeError('colima start --profile asha failed:\n\nboom'),
      {
        type: ContainerIsolationFailed,
        message:
          "container isolation failed: host mount: colima's VM can read /Users/x on this machine (virtiofs); asha runs only in a VM that mounts nothing of it",
        cause: undefined,
        fields: { name: 'ContainerIsolationFailed', what: 'host mount' },
      },
    ]);

    const lines = [...scenarios, refused].flatMap((runner) =>
      runner.lines().filter((line) => line.startsWith('colima ')),
    );
    expect(lines.filter((line) => /^colima (stop|restart|delete)\b/.test(line))).toEqual([]);
    expect(lines.filter((line) => line.includes('--profile') && !line.includes('--profile asha'))).toEqual([]);
    // And they did run colima: 2 creates and a start among them.
    expect(lines.filter((line) => line.startsWith('colima start '))).toHaveLength(3);
  });
});

describe('parseDockerSocket', () => {
  it('reads docker_socket from colima status JSON', () => {
    expect(parseDockerSocket(STATUS)).toBe(SOCKET);
  });
  it('rejects a status with no docker socket (a containerd runtime)', () => {
    expect(whole(thrownBy(() => parseDockerSocket(JSON.stringify({ runtime: 'containerd' }))))).toEqual({
      type: ContainerRuntimeError,
      message: 'colima status --json has no docker_socket (is the runtime docker?): {"runtime":"containerd"}',
      cause: undefined,
      fields: { name: 'ContainerRuntimeError' },
    });
  });
  it('rejects a docker_socket that is not unix:// (a TCP endpoint)', () => {
    expect(
      whole(thrownBy(() => parseDockerSocket('{"runtime":"docker","docker_socket":"tcp://1.2.3.4:2375"}'))),
    ).toEqual(
      runtimeError(
        'colima status --json has no docker_socket (is the runtime docker?): {"runtime":"docker","docker_socket":"tcp://1.2.3.4:2375"}',
      ),
    );
  });
  it('rejects output that is not JSON', () => {
    // The cause is JSON.parse's own error for that output, whatever this Node's wording of it.
    const parseError = thrownBy(() => JSON.parse('colima is running'));
    expect(parseError).toBeInstanceOf(SyntaxError);
    expect(whole(thrownBy(() => parseDockerSocket('colima is running')))).toEqual({
      type: ContainerRuntimeError,
      message: 'colima status --json printed invalid JSON: colima is running',
      cause: parseError,
      fields: { name: 'ContainerRuntimeError' },
    });
  });
});

describe("a plugin container's create past its bound (extension-modules R30; R1-SECURITY-002)", () => {
  it("names the container and the bound, and holds none of the call's arguments, in its message or its cause", async () => {
    const args = ['s3', 'cp', 's3://secret-bucket/reports/q3.csv', '-'];
    const runner = new FakeRunner().on(
      'docker create',
      new CommandTimedOut('docker', ['create', '--name', 'asha-plugin-1', 'p:1', ...args], 60_000),
    );
    const parts = await readyRuntime(runner);
    const signal = new AbortController().signal;
    const error = await parts.runtime
      .pluginContainer({
        name: 'asha-plugin-1',
        image: 'p:1',
        network: 'n',
        entrypoint: 'aws',
        args,
        env: {},
        labels: {},
      })
      .create(signal)
      .catch((e: unknown) => e);
    // Its message, its one own field and its absent cause are all it holds: none of the call's arguments.
    expect(wholeUnexported(error)).toEqual(
      dockerTimedOut('docker create asha-plugin-1 did not finish within 60000 ms'),
    );
    // Created once, confined (MODULE_LIMITS, the egress proxy, its own entrypoint), and given the caller's signal.
    expect(recorded(parts)).toEqual({
      calls: [
        dockerCall(
          'create',
          '--pull',
          'never',
          '--name',
          'asha-plugin-1',
          '--network',
          'n',
          '--label',
          `asha.home=${HOME_ID}`,
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--pids-limit',
          '256',
          '--cpus',
          '1',
          '--memory',
          '1g',
          '-e',
          'HTTPS_PROXY=http://asha-egress:3128',
          '-e',
          'HTTP_PROXY=http://asha-egress:3128',
          '--entrypoint',
          'aws',
          'p:1',
          ...args,
        ),
      ],
      entries: [],
      launched: [],
      attached: [],
    });
    // Its one streamed call's options whole: the caller's signal, and no stdin, reader or stderr file (R1-MCK-001).
    expect(streams(runner)).toEqual([
      { index: 0, stdin: undefined, onStdout: 'undefined', stderrFile: undefined, onStderr: 'undefined', signal },
    ]);
  });
});

// Each docker call of a start, a stop and a one-shot is the next describe's, one test each (R1-DOCS-001; R1-SEM-023). A
// step whose bound passing is data, not a failure — a copy out, a one-shot's attached run, a plugin container's steps,
// the prune's commands — is its own describe's.
describe('a runtime step that passes its bound fails typed, never as an untyped timeout (R1-DOCS-006)', () => {
  const base = () =>
    new FakeRunner().on('colima version', ok()).on('docker --version', ok()).on('colima status', ok(STATUS));

  it("the confinement's colima ssh: ContainerIsolationFailed naming the step and the bound", async () => {
    const timedOut = new CommandTimedOut('colima', ['ssh'], 30_000);
    const parts = setup(confines(base().on('colima ssh', timedOut)));
    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message: 'container isolation failed: rule install: colima ssh did not finish within 30000 ms',
      cause: timedOut,
      fields: { name: 'ContainerIsolationFailed', what: 'rule install' },
    });
    // The very timeout the runner threw, never another of the same kind.
    expect((error as Error).cause).toBe(timedOut);
    expect(recorded(parts)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS],
      entries: [colimaReady(false), NETWORK_CREATED],
      launched: [],
      attached: [],
    });
  });

  it('a docker network call of the confinement: ContainerIsolationFailed naming the network and the command, never its arguments', async () => {
    const runner = confines(
      base().on('docker network create', new CommandTimedOut('docker', ['network', 'create', '--opt', 'x'], 60_000)),
    );
    const parts = setup(runner);
    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    // Its cause is the DockerTimedOut, which holds the command alone (R1-DOCS-001), never the runner's CommandTimedOut.
    expect({ ...whole(error), cause: wholeUnexported((error as Error).cause) }).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: network ${NETWORK}: docker network create did not finish within 60000 ms`,
      cause: dockerTimedOut('docker network create did not finish within 60000 ms'),
      fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
    });
    expect(recorded(parts)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS.slice(0, 4)],
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
  });

  it('colima start: ContainerRuntimeError naming it and its bound', async () => {
    const timedOut = new CommandTimedOut('colima', ['start'], 600_000);
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', fail(1, 'colima is not running'))
      .on('colima list', LISTED_STOPPED)
      .on('colima start', timedOut);
    const parts = setup(runner);
    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      ...runtimeError(
        'colima start --profile default --mount none --activate=false --ssh-config=false did not finish within 600000 ms',
      ),
      cause: timedOut,
    });
    // The very timeout the runner threw, never another of the same kind.
    expect((error as Error).cause).toBe(timedOut);
    expect(recorded(parts)).toEqual({
      calls: [...STATUS_CALLS, COLIMA_LIST, COLIMA_START],
      entries: [COLIMA_STARTING],
      launched: [],
      attached: [],
    });
  });

  it('docker build: ImageBuildFailed naming the tag and its bound', async () => {
    const runner = new LockingRunner()
      .on('docker image inspect', fail(1, 'No such image'))
      .on('docker build', new CommandTimedOut('docker', ['build'], 600_000));
    const parts = await readyRuntime(runner);
    const error = await parts.runtime
      .ensureImage({ repository: 'img', contextDir: '/ctx', sourceDigest: DIGEST_A, labels: {} })
      .catch((e: unknown) => e);
    // Its cause is the DockerTimedOut, which holds the command alone (R1-DOCS-001), never the build's arguments.
    expect({ ...whole(error), cause: wholeUnexported((error as Error).cause) }).toEqual({
      type: ImageBuildFailed,
      message: `docker build of ${TAG_A} failed:\ndocker build did not finish within 600000 ms`,
      cause: dockerTimedOut('docker build did not finish within 600000 ms'),
      fields: { name: 'ImageBuildFailed', tag: TAG_A, output: 'docker build did not finish within 600000 ms' },
    });
    expect(recorded(parts)).toEqual({
      calls: [INSPECT_A, LOCK_SESSION_A, INSPECT_A, buildA()],
      entries: [BUILDING_A],
      launched: [],
      attached: [],
    });
  });

  it("a docker call outside a start, a stop or a one-shot (removeVolume's docker volume rm): ContainerRuntimeError naming the command and its bound", async () => {
    const runner = new FakeRunner().on(
      'docker volume rm',
      new CommandTimedOut('docker', ['volume', 'rm', 'v'], 60_000),
    );
    const parts = await readyRuntime(runner);
    const error = await parts.runtime.removeVolume('v').catch((e: unknown) => e);
    expect(wholeUnexported(error)).toEqual(dockerTimedOut('docker volume rm did not finish within 60000 ms'));
    expect(recorded(parts)).toEqual({
      calls: [dockerCall('volume', 'rm', 'v')],
      entries: [],
      launched: [],
      attached: [],
    });
  });
});

describe('every docker call of a start, a stop or a one-shot that throws on its bound throws DockerTimedOut, a ContainerRuntimeError naming the command and its container, never the rest of its arguments, with no cause (R1-DOCS-001)', () => {
  /** [is a ContainerRuntimeError, its name, its message, its cause] of what `promise` rejects with. */
  async function rejection(promise: Promise<unknown>): Promise<unknown[]> {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    return [
      error instanceof ContainerRuntimeError,
      (error as Error).name,
      (error as Error).message,
      (error as Error).cause,
    ];
  }
  const timeout = (args: readonly string[], ms = 60_000) => new CommandTimedOut('docker', args, ms);
  const START = {
    name: 'asha-x',
    image: 'img',
    env: { ASHA_AGENT_TOKEN: 'secret' },
    logFile: '/nonexistent/agent.log',
    files: [],
    channelVolume: 'asha-vol',
  };
  async function* archive(): AsyncIterable<Uint8Array> {
    await Promise.resolve();
    yield Buffer.from('tar');
  }
  const ONE_SHOT = {
    name: 'o',
    image: 'i',
    args: ['erase-user', '--user', 'ivy'],
    logFile: '/nonexistent/o.log',
    archive,
    timeoutMs: 1_000,
    maxStdoutBytes: 64,
  };
  /** The one-shot's create: no network, no environment, the home's label, on colima's socket. */
  const ONE_SHOT_CREATE = dockerCall(
    ...['create', '--pull', 'never', '--name', 'o', '--network', 'none', '--label', `asha.home=${HOME_ID}`, 'i'],
    ...['erase-user', '--user', 'ivy'],
  );
  /** The one-shot's restore: its archive streamed into /, as streams() reads it. */
  const ONE_SHOT_RESTORE = dockerCall('cp', '-a', '-', 'o:/');
  const RESTORE_STREAM = {
    index: 1,
    stdin: 'tar',
    onStdout: 'undefined',
    stderrFile: undefined,
    onStderr: 'undefined',
    signal: undefined,
  };
  /** START's create: its variable's value in its environment, beside colima's socket. */
  const START_CREATE = call(
    'docker',
    [
      ...['create', '--pull', 'never', '--rm', '--name', 'asha-x', '--network', NETWORK, '--dns', '192.0.2.1'],
      ...[
        '--add-host',
        'host.docker.internal:192.168.5.2',
        '--label',
        `asha.home=${HOME_ID}`,
        '-v',
        'asha-vol:/channel',
      ],
      ...['-e', 'ASHA_AGENT_TOKEN', 'img'],
    ],
    { timeoutMs: 60_000, env: { ASHA_AGENT_TOKEN: 'secret', DOCKER_HOST: SOCKET } },
  );
  const STOP_KILL = dockerCall('stop', '--timeout', '0', 'asha-x');
  /** START's `docker start --attach`, as the launcher starts it: colima's socket, its output to its log file. */
  const LAUNCHED_START = {
    command: 'docker',
    args: ['start', '--attach', 'asha-x'],
    options: { env: { DOCKER_HOST: SOCKET }, logFile: '/nonexistent/agent.log' },
    signals: [],
  };

  it("start's docker create", async () => {
    const runner = new FakeRunner().on('docker create', timeout(['create', '-e', 'ASHA_AGENT_TOKEN', 'img']));
    const parts = await readyRuntime(runner);
    expect(await rejection(parts.runtime.start(START).exited)).toEqual([
      true,
      'DockerTimedOut',
      'docker create asha-x did not finish within 60000 ms',
      undefined,
    ]);
    expect(recorded(parts)).toEqual({ calls: [START_CREATE], entries: [], launched: [], attached: [] });
  });

  it("start's removal of a container stopped while it was being created", async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker stop', ok(''))
      .on('docker rm', timeout(['rm', '--force', 'asha-x']));
    const parts = await readyRuntime(runner);
    const { exited } = parts.runtime.start(START);
    await parts.runtime.stop('asha-x', 'kill');
    expect(await rejection(exited)).toEqual([
      true,
      'DockerTimedOut',
      'docker rm asha-x did not finish within 60000 ms',
      undefined,
    ]);
    expect(recorded(parts)).toEqual({
      calls: [START_CREATE, STOP_KILL, dockerCall('rm', '--force', 'asha-x')],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it("stop's docker stop, past the grace plus 60 s", async () => {
    const runner = new FakeRunner().on('docker stop', timeout(['stop', '--timeout', '70', 'asha-x'], 130_000));
    const parts = await readyRuntime(runner);
    expect(await rejection(parts.runtime.stop('asha-x', 'drain', 70))).toEqual([
      true,
      'DockerTimedOut',
      'docker stop asha-x did not finish within 130000 ms',
      undefined,
    ]);
    expect(recorded(parts)).toEqual({
      calls: [
        call('docker', ['stop', '--timeout', '70', 'asha-x'], { timeoutMs: 130_000, env: { DOCKER_HOST: SOCKET } }),
      ],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it("a stop's inspect, and its removal, of a container whose docker start --attach is launched: the stop throws it, and the start, seeing no removal, settles with its client's exit code", async () => {
    const INSPECT = dockerCall('container', 'inspect', '--format', '{{.State.Status}}', 'asha-x');
    for (const [inspected, removal, message, calls] of [
      [
        timeout(['container', 'inspect', 'asha-x']),
        ok(''),
        'docker container inspect asha-x did not finish within 60000 ms',
        [START_CREATE, STOP_KILL, INSPECT],
      ],
      [
        ok('created\n'),
        timeout(['container', 'rm', 'asha-x']),
        'docker container rm asha-x did not finish within 60000 ms',
        [START_CREATE, STOP_KILL, INSPECT, dockerCall('container', 'rm', 'asha-x')],
      ],
    ] as const) {
      const runner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker stop', ok(''))
        .on('docker container inspect', inspected)
        .on('docker container rm', removal);
      const parts = await readyRuntime(runner);
      const { exited } = parts.runtime.start(START);
      await new Promise((resolve) => setImmediate(resolve));
      expect(await rejection(parts.runtime.stop('asha-x', 'kill'))).toEqual([
        true,
        'DockerTimedOut',
        message,
        undefined,
      ]);
      launchedAt(parts.launcher, 0).exit(1);
      await expect(exited, message).resolves.toBe(1);
      // The one client launched, never signalled: the start settles with its own exit.
      expect([recorded(parts), launchedAt(parts.launcher, 0).signals], message).toEqual([
        { calls, entries: [], launched: [LAUNCHED_START], attached: [] },
        [],
      ]);
    }
  });

  it("a one-shot's restore", async () => {
    const runner = new FakeRunner().on('docker create', ok('')).on('docker cp -a', timeout(['cp', '-a', '-', 'o:/']));
    const parts = await readyRuntime(runner);
    expect(await rejection(parts.runtime.oneShot(ONE_SHOT).run())).toEqual([
      true,
      'DockerTimedOut',
      'docker cp o did not finish within 60000 ms',
      undefined,
    ]);
    expect([recorded(parts), streams(runner)]).toEqual([
      { calls: [ONE_SHOT_CREATE, ONE_SHOT_RESTORE], entries: [], launched: [], attached: [] },
      [RESTORE_STREAM],
    ]);
  });

  it("a one-shot's removal at its bound, and its removal after", async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp -a', ok(''))
      .on('docker start', timeout(['start', '--attach', 'o'], 1_000))
      .on('docker rm', timeout(['rm', '--force', 'o']));
    const parts = await readyRuntime(runner);
    const oneShot = parts.runtime.oneShot(ONE_SHOT);
    const removed = ['DockerTimedOut', 'docker rm o did not finish within 60000 ms', undefined];
    expect(await rejection(oneShot.run())).toEqual([true, ...removed]);
    expect(await rejection(oneShot.remove())).toEqual([true, ...removed]);
    const remove = dockerCall('rm', '--force', 'o');
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [
          ONE_SHOT_CREATE,
          ONE_SHOT_RESTORE,
          // Attached within the one-shot's own bound, its standard error only in its log file.
          call('docker', ['start', '--attach', 'o'], { timeoutMs: 1_000, env: { DOCKER_HOST: SOCKET } }),
          remove,
          remove,
        ],
        entries: [],
        launched: [],
        attached: [],
      },
      [
        RESTORE_STREAM,
        {
          index: 2,
          stdin: undefined,
          onStdout: 'function',
          stderrFile: '/nonexistent/o.log',
          onStderr: 'undefined',
          signal: undefined,
        },
      ],
    ]);
  });
});

/** A runtime whose first ensureReady has run; what its runner ran and its logger logged are cleared. */
async function readyRuntime<R extends FakeRunner>(runner: R) {
  confines(runner.on('colima version', ok()).on('docker --version', ok()).on('colima status', ok(STATUS)));
  const parts = setup(runner);
  await parts.runtime.ensureReady(PORT);
  runner.calls.length = 0;
  parts.logger.entries.length = 0;
  return parts;
}

describe('ColimaRuntime docker operations', () => {
  it('refuses docker operations before ensureReady', async () => {
    const parts = setup(new FakeRunner());
    const error = await parts.runtime
      .ensureImage({ repository: 'img', contextDir: '/c', sourceDigest: DIGEST_A, labels: {} })
      .catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: DockerSocketUnknown,
      message: 'ColimaRuntime used before ensureReady(); the docker socket is unknown',
      cause: undefined,
      fields: { name: 'DockerSocketUnknown' },
    });
    expect(recorded(parts)).toEqual({ calls: [], entries: [], launched: [], attached: [] });
  });

  it('refuses a source digest that is not sha256:<64 hex>, running nothing', async () => {
    const parts = await readyRuntime(new FakeRunner());
    const error = await parts.runtime
      .ensureImage({ repository: 'img', contextDir: '/c', sourceDigest: 'sha256:abc', labels: {} })
      .catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: Error,
      message: 'sourceDigest must be sha256:<64 hex>, not "sha256:abc"',
      cause: undefined,
      fields: {},
    });
    expect(recorded(parts)).toEqual({ calls: [], entries: [], launched: [], attached: [] });
  });

  it('names each image by its source digest: imageTag is <repository>:<digest hex>', () => {
    expect(imageTag({ repository: 'asha-image-demo', sourceDigest: DIGEST_A })).toBe(
      `asha-image-demo:${'a'.repeat(64)}`,
    );
  });

  it("reuses the image when its digest tag exists, with no build, pointing docker at colima's socket (D23)", async () => {
    const runner = new FakeRunner().on('docker image inspect', ok(`${JSON.stringify({ 'asha.source': DIGEST_A })}\n`));
    const parts = await readyRuntime(runner);

    await expect(
      parts.runtime.ensureImage({ repository: 'img', contextDir: '/ctx', sourceDigest: DIGEST_A, labels: {} }),
    ).resolves.toEqual({ tag: TAG_A, status: 'current', labels: { 'asha.source': DIGEST_A } });

    expect(recorded(parts)).toEqual({
      calls: [
        {
          command: 'docker',
          args: ['image', 'inspect', '--format', '{{ json .Config.Labels }}', TAG_A],
          options: { timeoutMs: 60_000, env: { DOCKER_HOST: SOCKET } },
        },
      ],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it('builds a missing digest tag with --tag <repository>:<digest>, labelled with the digest, and touches no other tag (D23)', async () => {
    const missing = fail(1, `Error response from daemon: No such image: ${TAG_B}`);
    const runner = new LockingRunner()
      .on('docker image inspect', missing, missing, ok(JSON.stringify({ 'asha.source': DIGEST_B })))
      .on('docker build', ok());
    const parts = await readyRuntime(runner);

    await expect(
      parts.runtime.ensureImage({ repository: 'img', contextDir: '/ctx', sourceDigest: DIGEST_B, labels: {} }),
    ).resolves.toEqual({ tag: TAG_B, status: 'built', labels: { 'asha.source': DIGEST_B } });
    // Exactly the inspect of its own tag, its lock (debt-paydown R18), the inspect again under it, and the build to it:
    // no tag, rmi or inspect of another digest's tag (TAG_A stays as it was).
    const inspectB = dockerCall('image', 'inspect', '--format', '{{ json .Config.Labels }}', TAG_B);
    expect(recorded(parts)).toEqual({
      calls: [
        inspectB,
        call('colima', ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-c', imageLockScript('b'.repeat(64))], {
          timeoutMs: 1_410_000,
        }),
        inspectB,
        call('docker', ['build', '--network=none', '--label', `asha.source=${DIGEST_B}`, '--tag', TAG_B, '/ctx'], {
          timeoutMs: 600_000,
          env: { DOCKER_HOST: SOCKET },
        }),
        // The built image's labels, as it carries them.
        inspectB,
      ],
      entries: [{ level: 'info', event: 'image.building', fields: { tag: TAG_B, sourceDigest: DIGEST_B } }],
      launched: [],
      attached: [],
    });
    expect(runner.locks.events).toEqual([
      `share ${IMAGES_LOCK_FILE}`,
      `take ${imageLockFile('b'.repeat(64))}`,
      `release ${imageLockFile('b'.repeat(64))}`,
      `unshare ${IMAGES_LOCK_FILE}`,
    ]);
  });

  it('shares one build between concurrent ensureImage calls for the same tag, so a second build never replaces the first (D23)', async () => {
    const none = fail(1, 'No such image');
    const built = ok(JSON.stringify({ 'asha.source': DIGEST_A }));
    const runner = new LockingRunner()
      .on('docker image inspect', none, none, built, none, none, built)
      .on('docker build', ok());
    const parts = await readyRuntime(runner);
    const { runtime } = parts;

    const both = await Promise.all([
      runtime.ensureImage({ repository: 'img', contextDir: '/ctx1', sourceDigest: DIGEST_A, labels: {} }),
      runtime.ensureImage({ repository: 'img', contextDir: '/ctx2', sourceDigest: DIGEST_A, labels: {} }),
    ]);
    // The one that joined built nothing itself: for it the image is current.
    expect(both).toEqual([
      { tag: TAG_A, status: 'built', labels: { 'asha.source': DIGEST_A } },
      { tag: TAG_A, status: 'current', labels: { 'asha.source': DIGEST_A } },
    ]);
    // One build, of the first caller's context.
    const first = [INSPECT_A, LOCK_SESSION_A, INSPECT_A, buildA('/ctx1'), INSPECT_A];
    expect(recorded(parts)).toEqual({ calls: first, entries: [BUILDING_A], launched: [], attached: [] });

    // Once settled, the next call inspects again, and builds again, from its own context.
    await expect(
      runtime.ensureImage({ repository: 'img', contextDir: '/ctx3', sourceDigest: DIGEST_A, labels: {} }),
    ).resolves.toEqual({ tag: TAG_A, status: 'built', labels: { 'asha.source': DIGEST_A } });
    expect(recorded(parts)).toEqual({
      calls: [...first, INSPECT_A, LOCK_SESSION_A, INSPECT_A, buildA('/ctx3'), INSPECT_A],
      entries: [BUILDING_A, BUILDING_A],
      launched: [],
      attached: [],
    });
  });

  it.each([
    ['is labelled with another source', JSON.stringify({ 'asha.source': DIGEST_B }), DIGEST_B],
    ['carries no asha.source label', '{}', ''],
    ['carries no labels at all (its inspect prints null)', 'null', ''],
  ])('refuses a digest tag that %s, and never rebuilds or replaces it', async (_case, printed, label) => {
    const runner = new FakeRunner().on('docker image inspect', ok(printed));
    const parts = await readyRuntime(runner);

    const error = await parts.runtime
      .ensureImage({ repository: 'img', contextDir: '/ctx', sourceDigest: DIGEST_A, labels: {} })
      .catch((e: unknown) => e);
    expect(whole(error)).toEqual(
      runtimeError(
        `image ${TAG_A} carries asha.source="${label}", not ${DIGEST_A}: asha did not build it from this source; remove it (docker image rm ${TAG_A})`,
      ),
    );
    expect(recorded(parts)).toEqual({ calls: [INSPECT_A], entries: [], launched: [], attached: [] });
  });

  it('fails, building nothing, when docker image inspect fails for another reason than a missing image', async () => {
    const runner = new FakeRunner().on('docker image inspect', fail(1, 'Cannot connect to the Docker daemon'));
    const parts = await readyRuntime(runner);

    const error = await parts.runtime
      .ensureImage({ repository: 'img', contextDir: '/ctx', sourceDigest: DIGEST_A, labels: {} })
      .catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerRuntimeError,
      message: `docker image inspect ${TAG_A} failed:\n\nCannot connect to the Docker daemon`,
      cause: undefined,
      fields: { name: 'ContainerRuntimeError' },
    });
    expect(recorded(parts)).toEqual({ calls: [INSPECT_A], entries: [], launched: [], attached: [] });
  });

  it('fails with the build output when docker build fails', async () => {
    const runner = new LockingRunner()
      .on('docker image inspect', fail(1, 'No such image'))
      .on('docker build', { code: 1, stdout: 'Step 3/5', stderr: 'COPY failed: file not found' });
    const parts = await readyRuntime(runner);

    const error = await parts.runtime
      .ensureImage({ repository: 'img', contextDir: '/ctx', sourceDigest: DIGEST_A, labels: {} })
      .catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ImageBuildFailed,
      message: `docker build of ${TAG_A} failed:\nStep 3/5\nCOPY failed: file not found`,
      cause: undefined,
      fields: { name: 'ImageBuildFailed', tag: TAG_A, output: 'Step 3/5\nCOPY failed: file not found' },
    });
    // A failed build still releases its lock.
    expect(runner.locks.events).toEqual([
      `share ${IMAGES_LOCK_FILE}`,
      `take ${imageLockFile('a'.repeat(64))}`,
      `release ${imageLockFile('a'.repeat(64))}`,
      `unshare ${IMAGES_LOCK_FILE}`,
    ]);
    expect(recorded(parts)).toEqual({
      calls: [INSPECT_A, LOCK_SESSION_A, INSPECT_A, buildA()],
      entries: [BUILDING_A],
      launched: [],
      attached: [],
    });
  });

  it('a build that exits 0 after which its tag is not there fails naming the tag, its lock released', async () => {
    const missing = fail(1, `Error response from daemon: No such image: ${TAG_A}`);
    const runner = new LockingRunner().on('docker image inspect', missing).on('docker build', ok());
    const parts = await readyRuntime(runner);

    const error = await parts.runtime
      .ensureImage({ repository: 'img', contextDir: '/ctx', sourceDigest: DIGEST_A, labels: {} })
      .catch((e: unknown) => e);

    // A plain ContainerRuntimeError, never an ImageBuildFailed: the build itself passed.
    expect(whole(error)).toEqual(runtimeError(`docker build of ${TAG_A} exited 0, and the image is not there`));
    // Its own inspect, the lock, the inspect under it, the build, and the inspect of what it built.
    expect(recorded(parts)).toEqual({
      calls: [INSPECT_A, LOCK_SESSION_A, INSPECT_A, buildA(), INSPECT_A],
      entries: [BUILDING_A],
      launched: [],
      attached: [],
    });
    expect(runner.locks.events).toEqual([
      `share ${IMAGES_LOCK_FILE}`,
      `take ${imageLockFile('a'.repeat(64))}`,
      `release ${imageLockFile('a'.repeat(64))}`,
      `unshare ${IMAGES_LOCK_FILE}`,
    ]);
  });

  it.each([
    ['not JSON', 'Template parsing error: unexpected "}"', 'not JSON', true],
    ['a list', '["asha.source"]', 'not an object of strings', false],
    ['an object holding a number', '{"asha.source":1}', 'not an object of strings', false],
  ])(
    "labels printed as %s fail the image's inspect, naming the tag and what was printed, and build nothing",
    async (_label, printed, what, unparsed) => {
      const runner = new LockingRunner().on('docker image inspect', ok(printed));
      const parts = await readyRuntime(runner);

      const error = await parts.runtime
        .ensureImage({ repository: 'img', contextDir: '/ctx', sourceDigest: DIGEST_A, labels: {} })
        .catch((e: unknown) => e);

      // Text that is not JSON: its cause is JSON.parse's own error for it, whatever this Node's wording of it.
      expect(whole(error)).toEqual({
        ...runtimeError(`docker image inspect ${TAG_A} printed labels that are ${what}: ${printed}`),
        cause: unparsed ? thrownBy(() => JSON.parse(printed)) : undefined,
      });
      expect(recorded(parts)).toEqual({ calls: [INSPECT_A], entries: [], launched: [], attached: [] });
      expect(runner.locks.events).toEqual([]);
    },
  );

  describe("one build per tag across daemons: the tag's VM lock (debt-paydown R18, A15; D28)", () => {
    const SPEC = { repository: 'img', contextDir: '/ctx', sourceDigest: DIGEST_A, labels: {} };
    const LOCK_A = imageLockFile('a'.repeat(64));
    /** A build of SPEC from start to end: its inspect, its lock, the inspect under it, the build, the built image's. */
    const BUILT_A = [INSPECT_A, LOCK_SESSION_A, INSPECT_A, buildA(), INSPECT_A];
    const ENSURED_A = { tag: TAG_A, status: 'built', labels: { 'asha.source': DIGEST_A } };
    /** TAG_A's ImageBuildFailed with this output and no cause, as whole() reads it. */
    const buildFailedA = (output: string): ReturnType<typeof whole> => ({
      type: ImageBuildFailed,
      message: `docker build of ${TAG_A} failed:\n${output}`,
      cause: undefined,
      fields: { name: 'ImageBuildFailed', tag: TAG_A, output },
    });

    it("runs exactly debt-paydown-2 R3's script — the images lock shared, then the tag's — in one colima ssh session bounded at 1,410 s, and an existing tag opens none", async () => {
      expect(imageLockScript('a'.repeat(64))).toBe(
        `exec 8>/run/asha-images.lock; flock -s -w 30 8 || exit 6; exec 9>/run/asha-image-${'a'.repeat(64)}.lock; flock -w 600 9 || exit 4; echo locked; read _ || true`,
      );
      const runner = new LockingRunner()
        .on(
          'docker image inspect',
          fail(1, 'No such image'),
          fail(1, 'No such image'),
          ok(JSON.stringify({ 'asha.source': DIGEST_A })),
        )
        .on('docker build', ok());
      const parts = await readyRuntime(runner);
      await expect(parts.runtime.ensureImage(SPEC)).resolves.toEqual(ENSURED_A);
      const sessions = runner.calls.filter((c) => c.command === 'colima');
      expect(sessions.map((c) => [c.args, c.options])).toEqual([
        [
          ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-c', imageLockScript('a'.repeat(64))],
          { timeoutMs: 1_410_000 },
        ],
      ]);
      expect(recorded(parts)).toEqual({ calls: BUILT_A, entries: [BUILDING_A], launched: [], attached: [] });
      // An existing tag: one inspect, no session.
      const present = new LockingRunner().on('docker image inspect', ok(JSON.stringify({ 'asha.source': DIGEST_A })));
      const ready = await readyRuntime(present);
      await expect(ready.runtime.ensureImage(SPEC)).resolves.toEqual({ ...ENSURED_A, status: 'current' });
      expect(recorded(ready)).toEqual({ calls: [INSPECT_A], entries: [], launched: [], attached: [] });
      expect(present.locks.events).toEqual([]);
    });

    it('a second daemon ensuring the same tag while the first holds its lock builds nothing: it inspects again under the lock and finds it', async () => {
      const locks = new VmLocks();
      let building!: () => void;
      const buildStarted = new Promise<void>((resolve) => (building = resolve));
      let finishBuild!: () => void;
      const buildHeld = new Promise<void>((resolve) => (finishBuild = resolve));
      const first = new LockingRunner(locks).on(
        'docker image inspect',
        fail(1, 'No such image'),
        fail(1, 'No such image'),
        ok(JSON.stringify({ 'asha.source': DIGEST_A })),
      );
      const firstBuild = first.run.bind(first);
      first.run = async (command, args, options) => {
        if (args[0] === 'build') {
          first.calls.push({ command, args, options });
          building();
          await buildHeld;
          return { code: 0, stdout: '', stderr: '' };
        }
        return firstBuild(command, args, options);
      };
      // The second daemon's runtime, on the same VM: its first inspect misses (the first is still building), its
      // inspect under the lock finds the first's image.
      const second = new LockingRunner(locks).on(
        'docker image inspect',
        fail(1, 'No such image'),
        ok(JSON.stringify({ 'asha.source': DIGEST_A })),
      );
      const one = await readyRuntime(first);
      const two = await readyRuntime(second);
      const a = one.runtime.ensureImage(SPEC);
      await buildStarted;
      const b = two.runtime.ensureImage(SPEC);
      // The second waits on the lock: its session is open, its inspect under the lock not yet made.
      await new Promise((resolve) => setImmediate(resolve));
      expect(second.calls).toEqual([INSPECT_A, LOCK_SESSION_A]);
      finishBuild();
      expect(await a).toEqual(ENSURED_A);
      expect(await b).toEqual({ ...ENSURED_A, status: 'current' });
      // The first built, once; the second only inspected, before its lock and under it.
      expect(recorded(one)).toEqual({ calls: BUILT_A, entries: [BUILDING_A], launched: [], attached: [] });
      expect(recorded(two)).toEqual({
        calls: [INSPECT_A, LOCK_SESSION_A, INSPECT_A],
        entries: [],
        launched: [],
        attached: [],
      });
      // Both share the images lock at once (builds never wait for each other there); the tag's lock is taken in turn.
      expect(locks.events).toEqual([
        `share ${IMAGES_LOCK_FILE}`,
        `take ${LOCK_A}`,
        `share ${IMAGES_LOCK_FILE}`,
        `release ${LOCK_A}`,
        `unshare ${IMAGES_LOCK_FILE}`,
        `take ${LOCK_A}`,
        `release ${LOCK_A}`,
        `unshare ${IMAGES_LOCK_FILE}`,
      ]);
    });

    it('two different tags take two different locks, neither waiting for the other', async () => {
      const runner = new LockingRunner()
        .on(
          `docker image inspect --format {{ json .Config.Labels }} ${TAG_A}`,
          fail(1, 'No such image'),
          fail(1, 'No such image'),
          ok(JSON.stringify({ 'asha.source': DIGEST_A })),
        )
        .on(
          `docker image inspect --format {{ json .Config.Labels }} ${TAG_B}`,
          fail(1, 'No such image'),
          fail(1, 'No such image'),
          ok(JSON.stringify({ 'asha.source': DIGEST_B })),
        )
        .on('docker build', ok());
      const parts = await readyRuntime(runner);
      await expect(
        Promise.all([parts.runtime.ensureImage(SPEC), parts.runtime.ensureImage({ ...SPEC, sourceDigest: DIGEST_B })]),
      ).resolves.toEqual([ENSURED_A, { tag: TAG_B, status: 'built', labels: { 'asha.source': DIGEST_B } }]);
      const inspectB = dockerCall('image', 'inspect', '--format', '{{ json .Config.Labels }}', TAG_B);
      const lockB = call(
        'colima',
        ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-c', imageLockScript('b'.repeat(64))],
        { timeoutMs: 1_410_000 },
      );
      const buildB = call(
        'docker',
        ['build', '--network=none', '--label', `asha.source=${DIGEST_B}`, '--tag', TAG_B, '/ctx'],
        { timeoutMs: 600_000, env: { DOCKER_HOST: SOCKET } },
      );
      // Each step of one beside the same step of the other: neither waits for the other's lock.
      expect(recorded(parts)).toEqual({
        calls: [INSPECT_A, inspectB, LOCK_SESSION_A, lockB, INSPECT_A, inspectB, buildA(), buildB, INSPECT_A, inspectB],
        entries: [
          BUILDING_A,
          { level: 'info', event: 'image.building', fields: { tag: TAG_B, sourceDigest: DIGEST_B } },
        ],
        launched: [],
        attached: [],
      });
      // Both were taken before either was released, and each released once its build was done.
      expect(runner.locks.events).toEqual([
        `share ${IMAGES_LOCK_FILE}`,
        `take ${LOCK_A}`,
        `share ${IMAGES_LOCK_FILE}`,
        `take ${imageLockFile('b'.repeat(64))}`,
        `release ${LOCK_A}`,
        `unshare ${IMAGES_LOCK_FILE}`,
        `release ${imageLockFile('b'.repeat(64))}`,
        `unshare ${IMAGES_LOCK_FILE}`,
      ]);
    });

    it('the images lock not taken within 30 s (flock exits 6: an image prune held it) is ImageBuildFailed naming /run/asha-images.lock, building nothing (debt-paydown-2 R3)', async () => {
      const runner = new LockingRunner().on('docker image inspect', fail(1, 'No such image'));
      runner.lockAnswer = 6;
      const parts = await readyRuntime(runner);
      const error = await parts.runtime.ensureImage(SPEC).catch((e: unknown) => e);
      expect(whole(error)).toEqual(
        buildFailedA(
          `the build lock /run/asha-images.lock was not taken: colima ssh exited 6 (an image prune held it for 30 s): ${colimaExit(6).stderr.trimEnd()}`,
        ),
      );
      expect(recorded(parts)).toEqual({ calls: [INSPECT_A, LOCK_SESSION_A], entries: [], launched: [], attached: [] });
    });

    it('a lock not taken within 600 s (flock exits 4) is ImageBuildFailed naming the lock, building nothing', async () => {
      const runner = new LockingRunner().on('docker image inspect', fail(1, 'No such image'));
      runner.lockAnswer = 4;
      const parts = await readyRuntime(runner);
      const error = await parts.runtime.ensureImage(SPEC).catch((e: unknown) => e);
      expect(whole(error)).toEqual(
        buildFailedA(
          `the build lock ${LOCK_A} was not taken: colima ssh exited 4 (flock waited 600 s): ${colimaExit(4).stderr.trimEnd()}`,
        ),
      );
      expect(recorded(parts)).toEqual({ calls: [INSPECT_A, LOCK_SESSION_A], entries: [], launched: [], attached: [] });
    });

    it('a lock session that ends before "locked" with any other status (ssh\'s 255) is ImageBuildFailed naming the lock and the status, with no flock note, building nothing', async () => {
      const runner = new LockingRunner().on('docker image inspect', fail(1, 'No such image'));
      runner.lockAnswer = 255;
      const parts = await readyRuntime(runner);
      const error = await parts.runtime.ensureImage(SPEC).catch((e: unknown) => e);
      expect(whole(error)).toEqual({
        type: ImageBuildFailed,
        message: `docker build of ${TAG_A} failed:\nthe build lock ${LOCK_A} was not taken: colima ssh exited 255: ${colimaExit(255).stderr.trimEnd()}`,
        cause: undefined,
        fields: {
          name: 'ImageBuildFailed',
          tag: TAG_A,
          output: `the build lock ${LOCK_A} was not taken: colima ssh exited 255: ${colimaExit(255).stderr.trimEnd()}`,
        },
      });
      expect(recorded(parts)).toEqual({ calls: [INSPECT_A, LOCK_SESSION_A], entries: [], launched: [], attached: [] });
    });

    it("a session that prints nothing for 660 s (the images lock 30 s, the tag's 600 s, one ssh round trip) is killed and is ImageBuildFailed naming the lock", async () => {
      const runner = new LockingRunner().on('docker image inspect', fail(1, 'No such image'));
      runner.lockAnswer = 'hang';
      const parts = await readyRuntime(runner);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let settled = false;
        const failed = parts.runtime
          .ensureImage(SPEC)
          .catch((e: unknown) => e)
          .finally(() => {
            settled = true;
          });
        // Still waiting 1 ms before its bound (debt-paydown-2 R4's 660 s), and failed at it.
        await vi.advanceTimersByTimeAsync(659_999);
        expect([settled, runner.calls]).toEqual([false, [INSPECT_A, LOCK_SESSION_A]]);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        const error = await failed;
        expect(whole(error)).toEqual(
          buildFailedA(`the build lock ${LOCK_A} was not taken: colima ssh printed no "locked" within 660000 ms`),
        );
        expect(recorded(parts)).toEqual({
          calls: [INSPECT_A, LOCK_SESSION_A],
          entries: [],
          launched: [],
          attached: [],
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('a lock session that fails before "locked" (colima itself could not run) is ImageBuildFailed naming the lock and the failure, building nothing', async () => {
      const runner = new LockingRunner().on('docker image inspect', fail(1, 'No such image'));
      const stream = runner.stream.bind(runner);
      runner.stream = (command, args, options) => {
        if (!args.includes(imageLockScript('a'.repeat(64)))) return stream(command, args, options);
        runner.calls.push({ command, args, options: { timeoutMs: options.timeoutMs } });
        return Promise.reject(new Error('spawn colima EAGAIN'));
      };
      const parts = await readyRuntime(runner);
      const error = await parts.runtime.ensureImage(SPEC).catch((e: unknown) => e);
      expect(whole(error)).toEqual(
        buildFailedA(`the build lock ${LOCK_A} was not taken: colima ssh failed: spawn colima EAGAIN`),
      );
      expect(recorded(parts)).toEqual({ calls: [INSPECT_A, LOCK_SESSION_A], entries: [], launched: [], attached: [] });
    });

    /**
     * A LockingRunner for SPEC's build whose tag-lock session, once its lock is released, ends as `end` says instead of
     * exiting 0: with that result, failing with that error, or ('hang') never ending until it is killed.
     */
    function releasing(end: ReturnType<typeof colimaExit> | Error | 'hang', build = ok()): LockingRunner {
      const runner = new LockingRunner()
        .on(
          'docker image inspect',
          fail(1, 'No such image'),
          fail(1, 'No such image'),
          ok(JSON.stringify({ 'asha.source': DIGEST_A })),
        )
        .on('docker build', build);
      const stream = runner.stream.bind(runner);
      runner.stream = async (command, args, options) => {
        if (!args.includes(imageLockScript('a'.repeat(64)))) return stream(command, args, options);
        if (end !== 'hang') {
          // Taken, held until its standard input closes, and released, as the VM does; then it ends as scripted.
          await stream(command, args, options);
          if (end instanceof Error) throw end;
          return end;
        }
        runner.calls.push({ command, args, options: { timeoutMs: options.timeoutMs } });
        await options.onStdout?.(Buffer.from('locked\n'));
        const signal = present(options.signal, 'options.signal');
        return new Promise((_, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(signal.reason as Error);
            },
            { once: true },
          );
        });
      };
      return runner;
    }

    it('a lock session that exits non-zero once released fails the ensure naming the lock and the exit, though the build succeeded', async () => {
      const runner = releasing({
        code: 255,
        stderr: 'Connection to 127.0.0.1 closed by remote host.\n',
        stopped: false,
      });
      const parts = await readyRuntime(runner);
      const error = await parts.runtime.ensureImage(SPEC).catch((e: unknown) => e);
      // A plain ContainerRuntimeError, never an ImageBuildFailed: the build itself passed.
      expect(whole(error)).toEqual(
        runtimeError(
          `the build lock ${LOCK_A}'s colima ssh session exited 255: Connection to 127.0.0.1 closed by remote host.`,
        ),
      );
      // The build's own log, and nothing else: the release's failure is the error, never also logged.
      expect(recorded(parts)).toEqual({ calls: BUILT_A, entries: [BUILDING_A], launched: [], attached: [] });
    });

    it('a lock session that fails once released fails the ensure naming the lock, with the failure as its cause', async () => {
      const broken = new Error('signal: broken pipe');
      const runner = releasing(broken);
      const parts = await readyRuntime(runner);
      const error = await parts.runtime.ensureImage(SPEC).catch((e: unknown) => e);
      expect(whole(error)).toEqual({
        ...runtimeError(`the build lock ${LOCK_A}'s colima ssh session failed: signal: broken pipe`),
        cause: broken,
      });
      // The very failure the session had, never another of the same kind.
      expect((error as Error).cause).toBe(broken);
      expect(recorded(parts)).toEqual({ calls: BUILT_A, entries: [BUILDING_A], launched: [], attached: [] });
    });

    it("a build that fails whose lock's release fails too: the build's failure is thrown, the release's logged image.lock_release_failed, never dropped", async () => {
      const runner = releasing(
        { code: 255, stderr: 'Connection to 127.0.0.1 closed by remote host.\n', stopped: false },
        { code: 1, stdout: 'Step 3/5', stderr: 'COPY failed: file not found' },
      );
      const parts = await readyRuntime(runner);
      const error = await parts.runtime.ensureImage(SPEC).catch((e: unknown) => e);
      expect(whole(error)).toEqual(buildFailedA('Step 3/5\nCOPY failed: file not found'));
      expect(recorded(parts)).toEqual({
        calls: [INSPECT_A, LOCK_SESSION_A, INSPECT_A, buildA()],
        entries: [
          BUILDING_A,
          {
            level: 'error',
            event: 'image.lock_release_failed',
            fields: { tag: TAG_A, lock: LOCK_A, error: expect.any(ContainerRuntimeError) as ContainerRuntimeError },
          },
        ],
        launched: [],
        attached: [],
      });
      expect(whole(entryAt(parts.logger, 1).fields['error'])).toEqual({
        type: ContainerRuntimeError,
        message: `the build lock ${LOCK_A}'s colima ssh session exited 255: Connection to 127.0.0.1 closed by remote host.`,
        cause: undefined,
        fields: { name: 'ContainerRuntimeError' },
      });
    });

    it('a lock session that has not ended 30 s after its release is killed, and the ensure fails naming the lock', async () => {
      const runner = releasing('hang');
      const parts = await readyRuntime(runner);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let settled = false;
        const failed = parts.runtime
          .ensureImage(SPEC)
          .catch((e: unknown) => e)
          .finally(() => {
            settled = true;
          });
        await vi.advanceTimersByTimeAsync(29_999);
        expect([settled, runner.calls]).toEqual([false, BUILT_A]);
        await vi.advanceTimersByTimeAsync(1);
        const error = await failed;
        expect(whole(error)).toEqual(
          runtimeError(
            `the build lock ${LOCK_A}'s colima ssh session did not end within 30000 ms of its release; killed`,
          ),
        );
        expect(recorded(parts)).toEqual({ calls: BUILT_A, entries: [BUILDING_A], launched: [], attached: [] });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('start', () => {
    let logDir: string;
    beforeEach(async () => {
      logDir = await mkdtemp(join(tmpdir(), 'asha-run-'));
    });

    const CREATE = `docker create --pull never --rm --name asha-x --network ${NETWORK} --dns 192.0.2.1 --add-host host.docker.internal:192.168.5.2 --label asha.home=${HOME_ID} -v asha-vol:/channel -e ASHA_URL -e ASHA_AGENT_TOKEN img`;
    const ENV = { ASHA_URL: 'https://h:1', ASHA_AGENT_TOKEN: 'secret' };
    const FILES = [
      { path: 'guidance.md', content: Buffer.from('1. Reply.\n') },
      { path: 'flows/steps.md', content: Buffer.from('ünïcode\n') },
    ];
    /** CREATE as the runner records it: its variables' values in its environment, beside colima's socket. */
    const CREATE_CALL = call('docker', CREATE.split(' ').slice(1), {
      timeoutMs: 60_000,
      env: { ...ENV, DOCKER_HOST: SOCKET },
    });
    /** The documents' copy into /workspace: FILES as one archive on its stdin, owned by uid and gid 1000, dated NOW. */
    const COPY_CALL = call('docker', ['cp', '-a', '-', 'asha-x:/workspace'], {
      timeoutMs: 60_000,
      env: { DOCKER_HOST: SOCKET },
      stdin: workspaceArchive(FILES, { uid: 1000, gid: 1000 }, NOW.getTime() / 1000),
    });
    /** `docker stop` of asha-x killing it at once (bounded at 60 s), or draining it 70 s (bounded at 130 s). */
    const STOP_KILL = dockerCall('stop', '--timeout', '0', 'asha-x');
    const STOP_DRAIN = call('docker', ['stop', '--timeout', '70', 'asha-x'], {
      timeoutMs: 130_000,
      env: { DOCKER_HOST: SOCKET },
    });
    const REMOVE = dockerCall('rm', '--force', 'asha-x');
    /** asha-x's ContainerStoppedBeforeStart, as whole() reads it. */
    const STOPPED_BEFORE_START = {
      type: ContainerStoppedBeforeStart,
      message: 'container asha-x was stopped before it started, and removed',
      cause: undefined,
      fields: { name: 'ContainerStoppedBeforeStart', container: 'asha-x' },
    };
    /** asha-x's create with no variables: only colima's socket in its environment. */
    const BARE_CREATE_CALL = dockerCall(
      ...['create', '--pull', 'never', '--rm', '--name', 'asha-x', '--network', NETWORK, '--dns', '192.0.2.1'],
      ...[
        '--add-host',
        'host.docker.internal:192.168.5.2',
        '--label',
        `asha.home=${HOME_ID}`,
        '-v',
        'asha-vol:/channel',
      ],
      'img',
    );
    /** asha-x's `docker start --attach`, as the launcher starts it: colima's socket, its output to its log file. */
    /** The start's docker start --attach client, and the signals it was sent (none, unless a test says). */
    const launchedX = (logFile: string, signals: NodeJS.Signals[] = []) => ({
      command: 'docker',
      args: ['start', '--attach', 'asha-x'],
      options: { env: { DOCKER_HOST: SOCKET }, logFile },
      signals,
    });

    it("creates the container on the home's network with nothing that widens its reach, env by name only, starts it attached, and settles with the exit code (A4)", async () => {
      const runner = new FakeRunner().on('docker create', ok('0123abcd\n'));
      const parts = await readyRuntime(runner);
      parts.launcher.onLaunch = (p) => {
        p.exit(3);
      };

      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: [],
        channelVolume: 'asha-vol',
      });

      await expect(exited).resolves.toBe(3);
      // No files: created, then started; nothing copied.
      expect(runner.lines()).toEqual([CREATE]);
      expect(callAt(runner, 0).options).toEqual({ timeoutMs: 60_000, env: { ...ENV, DOCKER_HOST: SOCKET } });
      for (const widening of ['--ip', '--cap-add', '--privileged', 'host', '--network=host'])
        expect(callAt(runner, 0).args).not.toContain(widening);
      expect(callAt(runner, 0).args.join(' ')).not.toContain('secret');
      // Started once, attached, with exactly colima's socket and its log file: nothing else it may launch with.
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL],
        entries: [],
        launched: [launchedX(join(logDir, 'agent.log'))],
        attached: [],
      });
    });

    // docs/plans/archive/model-training-team.md R29 (A32): a member of a team's spaces gets each space's volume at
    // /spaces/<name>, after the channel's, and nothing else changes.
    it("mounts each of a member's spaces at /spaces/<name> after the channel volume, in the order given (model-training R29)", async () => {
      const runner = new FakeRunner().on('docker create', ok('0123abcd\n'));
      const parts = await readyRuntime(runner);
      parts.launcher.onLaunch = (p) => {
        p.exit(0);
      };
      const exited = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: {},
        logFile: join(logDir, 'agent.log'),
        files: [],
        channelVolume: 'asha-vol',
        spaces: [
          { name: 'train', volume: 'asha-space-train' },
          { name: 'measure', volume: 'asha-space-measure' },
        ],
      }).exited;
      await expect(exited).resolves.toBe(0);
      const args = callAt(runner, 0).args;
      expect(args.slice(args.indexOf('asha-vol:/channel') - 1)).toEqual([
        '-v',
        'asha-vol:/channel',
        '-v',
        'asha-space-train:/spaces/train',
        '-v',
        'asha-space-measure:/spaces/measure',
        'img',
      ]);
    });

    // docs/plans/archive/coding-team.md R8, R9 (A8): a member of a team that declares a workspace gets the launch's workspace
    // volume at /repo beside the channel's, read-only (`:ro`) for a read-only member; a spec without one mounts only
    // the channel's, as ever.
    it.each([
      { mode: 'read-write', readOnly: false, mount: 'asha-ws-run1:/repo' },
      { mode: 'read-only', readOnly: true, mount: 'asha-ws-run1:/repo:ro' },
    ])(
      "mounts the team's workspace volume at /repo after the channel volume for a $mode member (coding-team R8, workspace)",
      async ({ readOnly, mount }) => {
        const runner = new FakeRunner().on('docker create', ok('0123abcd\n'));
        const parts = await readyRuntime(runner);
        parts.launcher.onLaunch = (p) => {
          p.exit(0);
        };
        const exited = parts.runtime.start({
          name: 'asha-x',
          image: 'img',
          env: {},
          logFile: join(logDir, 'agent.log'),
          files: [],
          channelVolume: 'asha-vol',
          workspace: { volume: 'asha-ws-run1', path: '/repo', readOnly },
        }).exited;
        await expect(exited).resolves.toBe(0);
        const args = callAt(runner, 0).args;
        expect(args.slice(args.indexOf('asha-vol:/channel') - 1)).toEqual([
          '-v',
          'asha-vol:/channel',
          '-v',
          mount,
          'img',
        ]);
        expect(args.filter((a) => a === '-v' || a === '--mount')).toEqual(['-v', '-v']);
      },
    );

    // docs/plans/archive/coding-agent.md R9, R13, A9: the single coding agent's container, given its recipe's folderTask, runs
    // with three capabilities, no new privileges, an init, 256 processes and the task's memory, swap and CPUs, its one
    // mount the channel volume and the agents' network; any other agent's arguments are unchanged.
    it("creates a folder agent's container with R9's capabilities and R13's limits, and nothing else changed (coding-agent A9)", async () => {
      const runner = new FakeRunner().on('docker create', ok('0123abcd\n'));
      const parts = await readyRuntime(runner);
      parts.launcher.onLaunch = (p) => {
        p.exit(0);
      };
      const exited = await parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: [],
        channelVolume: 'asha-vol',
        folder: { memoryGiB: 2, cpus: 1.5 },
      }).exited;
      expect(exited).toBe(0);
      const limits = [
        ...['--cap-drop', 'ALL', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'DAC_OVERRIDE'],
        ...['--security-opt', 'no-new-privileges', '--init', '--pids-limit', '256'],
        ...['--memory', '2g', '--memory-swap', '2g', '--cpus', '1.5'],
      ];
      const plain = CREATE.split(' ').slice(1);
      const at = plain.indexOf('-v');
      expect(recorded(parts).calls).toEqual([
        call('docker', [...plain.slice(0, at), ...limits, ...plain.slice(at)], {
          timeoutMs: 60_000,
          env: { ...ENV, DOCKER_HOST: SOCKET },
        }),
      ]);
      expect(callAt(runner, 0).args.filter((a) => a === '-v' || a === '--mount')).toEqual(['-v']);
    });

    // docs/plans/archive/coding-team.md R4 (A4): a workspace team's director, its one folder member, runs as uid 0 with R9's three
    // capabilities and CHOWN, no new privileges, an init, 1,024 processes, two CPUs and 4 GiB with swap equal to it, and
    // mounts the channel volume and the workspace read-write, nothing else.
    it("creates a workspace team's director as root with R4's five capability flags and its limits, mounting the channel and the workspace alone (coding-team A4)", async () => {
      const runner = new FakeRunner().on('docker create', ok('0123abcd\n'));
      const parts = await readyRuntime(runner);
      parts.launcher.onLaunch = (p) => {
        p.exit(0);
      };
      const exited = await parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: [],
        channelVolume: 'asha-vol',
        workspace: { volume: 'asha-ws-run1', path: '/repo', readOnly: false },
        director: true,
      }).exited;
      expect(exited).toBe(0);
      const limits = [
        ...['--user', '0:0'],
        ...['--cap-drop', 'ALL', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'DAC_OVERRIDE'],
        ...['--cap-add', 'CHOWN', '--security-opt', 'no-new-privileges', '--init', '--pids-limit', '1024'],
        ...['--memory', '4g', '--memory-swap', '4g', '--cpus', '2'],
      ];
      const plain = CREATE.split(' ').slice(1);
      const at = plain.indexOf('-v');
      expect(recorded(parts).calls).toEqual([
        call(
          'docker',
          [
            ...plain.slice(0, at),
            ...limits,
            ...plain.slice(at, at + 2),
            '-v',
            'asha-ws-run1:/repo',
            ...plain.slice(at + 2),
          ],
          { timeoutMs: 60_000, env: { ...ENV, DOCKER_HOST: SOCKET } },
        ),
      ]);
      expect(callAt(runner, 0).args.filter((a) => a === '-v' || a === '--mount')).toEqual(['-v', '-v']);
    });

    it('refuses a director spec with no workspace, or with folder limits beside it, creating nothing (coding-team R4)', async () => {
      const runner = new FakeRunner().on('docker create', ok('0123abcd\n'));
      const parts = await readyRuntime(runner);
      const base = {
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: [],
        channelVolume: 'asha-vol',
        director: true,
      } as const;
      expect(() => parts.runtime.start(base)).toThrow(
        "asha-x: a director's container needs its team's workspace, read-write (docs/plans/archive/coding-team.md R4)",
      );
      expect(() =>
        parts.runtime.start({
          ...base,
          workspace: { volume: 'asha-ws-run1', path: '/repo', readOnly: true },
        }),
      ).toThrow(
        "asha-x: a director's container needs its team's workspace, read-write (docs/plans/archive/coding-team.md R4)",
      );
      expect(() =>
        parts.runtime.start({
          ...base,
          workspace: { volume: 'asha-ws-run1', path: '/repo', readOnly: false },
          folder: { memoryGiB: 2, cpus: 1 },
        }),
      ).toThrow(
        "asha-x: a director's container takes R4's limits, never a task's (docs/plans/archive/coding-team.md R4)",
      );
      expect(() =>
        parts.runtime.start({
          ...base,
          workspace: { volume: 'asha-ws-run1', path: '/repo', readOnly: false },
          spaces: [{ name: 'data', volume: 'asha-space-data' }],
        }),
      ).toThrow(
        "asha-x: a director's container mounts the channel and the workspace and nothing else, never a space (docs/plans/archive/coding-team.md R4)",
      );
      expect(recorded(parts).calls).toEqual([]);
    });

    it('creates an agent container with --dns 192.0.2.1 and --add-host host.docker.internal:192.168.5.2, so it resolves no outside name (debt-paydown R1, A1; D18)', async () => {
      const runner = new FakeRunner().on('docker create', ok('0123abcd\n'));
      const parts = await readyRuntime(runner);
      parts.launcher.onLaunch = (p) => {
        p.exit(0);
      };
      const exited = await parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: {},
        logFile: join(logDir, 'agent.log'),
        files: [],
        channelVolume: 'asha-vol',
      }).exited;
      expect(exited).toBe(0);
      expect(AGENT_DNS_SERVER).toBe('192.0.2.1');
      expect(HOST_GATEWAY).toBe('192.168.5.2');
      // The agent create, whole: --dns 192.0.2.1 and --add-host host.docker.internal:192.168.5.2, and nothing else run.
      expect(recorded(parts)).toEqual({
        calls: [
          dockerCall(
            ...['create', '--pull', 'never', '--rm', '--name', 'asha-x', '--network', NETWORK],
            ...['--dns', '192.0.2.1', '--add-host', 'host.docker.internal:192.168.5.2'],
            ...['--label', `asha.home=${HOME_ID}`, '-v', 'asha-vol:/channel', 'img'],
          ),
        ],
        entries: [],
        launched: [launchedX(join(logDir, 'agent.log'))],
        attached: [],
      });
    });

    it("places the recipe's documents in /workspace between create and start, owned by the agent's user (collaborating-agents R2)", async () => {
      const runner = new FakeRunner().on('docker create', ok('0123abcd\n')).on('docker cp', ok(''));
      const parts = await readyRuntime(runner);
      parts.launcher.onLaunch = (p) => {
        p.exit(0);
      };

      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: FILES,
        channelVolume: 'asha-vol',
      });

      await expect(exited).resolves.toBe(0);
      expect(runner.lines()).toEqual([CREATE, 'docker cp -a - asha-x:/workspace']);
      // The archive on standard input, byte for byte: uid and gid 1000 (the images' `node`), dated by the clock.
      expect(callAt(runner, 1).options).toEqual({
        timeoutMs: 60_000,
        env: { DOCKER_HOST: SOCKET },
        stdin: workspaceArchive(FILES, { uid: 1000, gid: 1000 }, NOW.getTime() / 1000),
      });
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL, COPY_CALL],
        entries: [],
        launched: [launchedX(join(logDir, 'agent.log'))],
        attached: [],
      });
    });

    it('a failed copy removes the created container, starts nothing, and rejects naming the copy', async () => {
      const runner = new FakeRunner()
        .on('docker create', ok('0123abcd\n'))
        .on('docker cp', fail(1, 'Error: no space left on device'))
        .on('docker rm', ok('asha-x\n'));
      const parts = await readyRuntime(runner);

      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: FILES,
        channelVolume: 'asha-vol',
      });

      await expect(exited).rejects.toThrow(
        new ContainerRuntimeError(
          'docker cp of 2 file(s) into asha-x:/workspace failed:\n\nError: no space left on device',
        ),
      );
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL, COPY_CALL, REMOVE],
        entries: [],
        launched: [],
        attached: [],
      });
    });

    it("a documents copy that throws — its bound passed — removes the created container, so it holds no channel's volume, and fails naming the copy (R1-RELIABILITY-001)", async () => {
      const timedOut = new CommandTimedOut('docker', ['cp', '-a', '-', 'asha-x:/workspace'], 60_000);
      const runner = new FakeRunner()
        .on('docker create', ok('0123abcd\n'))
        .on('docker cp', timedOut)
        .on('docker rm', new CommandTimedOut('docker', ['rm', '--force', 'asha-x'], 60_000));
      const parts = await readyRuntime(runner);
      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: FILES,
        channelVolume: 'asha-vol',
      });
      const error = await exited.catch((e: unknown) => e);
      // Each bound passing is DockerTimedOut, naming the command and the container (R1-DOCS-001); the copy's its cause.
      expect({ ...whole(error), cause: wholeUnexported((error as Error).cause) }).toEqual({
        type: ContainerRuntimeError,
        message:
          'docker cp of 2 file(s) into asha-x:/workspace failed:\ndocker cp asha-x did not finish within 60000 ms; and docker rm --force asha-x failed too: docker rm asha-x did not finish within 60000 ms',
        cause: dockerTimedOut('docker cp asha-x did not finish within 60000 ms'),
        fields: { name: 'ContainerRuntimeError' },
      });
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL, COPY_CALL, REMOVE],
        entries: [],
        launched: [],
        attached: [],
      });
    });

    it('a failed copy whose removal fails too names both', async () => {
      const runner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker cp', fail(1, 'cp broke'))
        .on('docker rm', fail(1, 'rm broke\n'));
      const parts = await readyRuntime(runner);
      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: FILES,
        channelVolume: 'asha-vol',
      });
      const error = await exited.catch((e: unknown) => e);
      expect(whole(error)).toEqual({
        type: ContainerRuntimeError,
        message:
          'docker cp of 2 file(s) into asha-x:/workspace failed:\n\ncp broke; and docker rm --force asha-x failed too: rm broke',
        cause: undefined,
        fields: { name: 'ContainerRuntimeError' },
      });
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL, COPY_CALL, REMOVE],
        entries: [],
        launched: [],
        attached: [],
      });
    });

    it('a failed create copies nothing, starts nothing, and rejects naming the container', async () => {
      const runner = new FakeRunner().on(
        'docker create',
        fail(125, 'Error response from daemon: Conflict. The container name "/asha-x" is already in use'),
      );
      const parts = await readyRuntime(runner);
      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: FILES,
        channelVolume: 'asha-vol',
      });
      const error = await exited.catch((e: unknown) => e);
      expect(whole(error)).toEqual({
        type: ContainerRuntimeError,
        message:
          'docker create asha-x failed:\n\nError response from daemon: Conflict. The container name "/asha-x" is already in use',
        cause: undefined,
        fields: { name: 'ContainerRuntimeError' },
      });
      expect(recorded(parts)).toEqual({ calls: [CREATE_CALL], entries: [], launched: [], attached: [] });
    });

    it('refuses to start a container before ensureReady has confined containers', () => {
      const parts = setup(new FakeRunner());
      const error = thrownBy(() =>
        parts.runtime.start({
          name: 'n',
          image: 'i',
          env: {},
          logFile: join(logDir, 'a.log'),
          files: [],
          channelVolume: 'asha-vol',
        }),
      );
      expect(whole(error)).toEqual({
        type: Error,
        message: 'ColimaRuntime.start before ensureReady confined its containers',
        cause: undefined,
        fields: {},
      });
      expect(recorded(parts)).toEqual({ calls: [], entries: [], launched: [], attached: [] });
    });

    it('leaves no start in flight once it is refused, fails or ends; one still running is in flight until it exits', async () => {
      /** The names of the starts in flight: those a stop finds (ColimaRuntime's private `starting`). */
      const inFlight = (runtime: ColimaRuntime) =>
        [...(runtime as unknown as { starting: ReadonlySet<{ readonly name: string }> }).starting].map((s) => s.name);
      async function* archive(): AsyncIterable<Uint8Array> {
        await Promise.resolve();
        yield Buffer.from('tar');
      }
      const spec = {
        name: 'asha-x',
        image: 'img',
        env: {},
        logFile: join(logDir, 'a.log'),
        files: [],
        channelVolume: 'asha-vol',
      };
      // Refused before ensureReady confined its containers, running nothing.
      const unready = setup(new FakeRunner());
      expect(whole(thrownBy(() => unready.runtime.start(spec)))).toEqual({
        type: Error,
        message: 'ColimaRuntime.start before ensureReady confined its containers',
        cause: undefined,
        fields: {},
      });
      expect(inFlight(unready.runtime)).toEqual([]);
      expect(recorded(unready)).toEqual({ calls: [], entries: [], launched: [], attached: [] });
      // Refused: a restore archive beside files.
      const runner = new FakeRunner()
        .on('docker create', fail(125, 'Error response from daemon: Conflict'), ok(''))
        .on('docker cp', ok(''));
      const parts = await readyRuntime(runner);
      const refused = thrownBy(() =>
        parts.runtime.start({ ...spec, files: [{ path: 'a.md', content: Buffer.from('a') }], archive }),
      );
      expect(whole(refused)).toEqual({
        type: Error,
        message: 'start asha-x: a restore archive carries the documents itself; files must be []',
        cause: undefined,
        fields: {},
      });
      expect(inFlight(parts.runtime)).toEqual([]);
      // Failed: its docker create exits non-zero.
      expect(await rejection(parts.runtime.start(spec).exited)).toEqual(
        runtimeError('docker create asha-x failed:\n\nError response from daemon: Conflict'),
      );
      expect(inFlight(parts.runtime)).toEqual([]);
      // Running: in flight until its docker start --attach exits.
      const { exited } = parts.runtime.start(spec);
      await new Promise((resolve) => setImmediate(resolve));
      expect(inFlight(parts.runtime)).toEqual(['asha-x']);
      launchedAt(parts.launcher, 0).exit(0);
      await expect(exited).resolves.toBe(0);
      expect(inFlight(parts.runtime)).toEqual([]);
      // The refused start ran nothing; the failed one its create alone; the running one its create and one launch.
      expect(recorded(parts)).toEqual({
        calls: [BARE_CREATE_CALL, BARE_CREATE_CALL],
        entries: [],
        launched: [launchedX(join(logDir, 'a.log'))],
        attached: [],
      });
    });

    describe('each start in flight is its own entry, found by a stop of its name only: of two starts of one name at once, each clears only its own, so a stop still finds the one that runs', () => {
      const CONFLICT =
        'Error response from daemon: Conflict. The container name "/asha-x" is already in use by container "c0ffee". You have to remove (or rename) that container to be able to reuse that name.';
      const CONFLICTED = new ContainerRuntimeError(`docker create asha-x failed:\n\n${CONFLICT}`);
      const INSPECT_CALL = dockerCall('container', 'inspect', '--format', '{{.State.Status}}', 'asha-x');
      /** asha-x's `docker start --attach`, on colima's socket, its output to its log. */
      const attach = (signals: NodeJS.Signals[] = []) => ({
        command: 'docker',
        args: ['start', '--attach', 'asha-x'],
        options: { env: { DOCKER_HOST: SOCKET }, logFile: join(logDir, 'agent.log') },
        signals,
      });
      const spec = () => ({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: [],
        channelVolume: 'asha-vol',
      });
      /** `runner` with its first docker create held until the returned release is called. */
      function holdFirstCreate(runner: FakeRunner): () => void {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const run = runner.run.bind(runner);
        let creates = 0;
        runner.run = async (command, args, options) => {
          const result = run(command, args, options);
          if (args[0] === 'create' && ++creates === 1) await held;
          return result;
        };
        return release;
      }

      it("a second start refused by Docker's Conflict while the first runs: a stop still checks the first's container and removes it while still created", async () => {
        const runner = new FakeRunner()
          .on('docker create', ok(''), fail(125, CONFLICT))
          .on('docker stop', ok(''))
          .on('docker container inspect', ok('created\n'))
          .on('docker container rm', ok('asha-x\n'));
        const parts = await readyRuntime(runner);
        const first = parts.runtime.start(spec());
        await new Promise((resolve) => setImmediate(resolve));
        await expect(parts.runtime.start(spec()).exited).rejects.toThrow(CONFLICTED);
        await parts.runtime.stop('asha-x', 'kill');
        // The client's start found its container removed.
        launchedAt(parts.launcher, 0).exit(1);
        await expect(first.exited).rejects.toThrow(new ContainerStoppedBeforeStart('asha-x'));
        expect(recorded(parts)).toEqual({
          calls: [CREATE_CALL, CREATE_CALL, STOP_KILL, INSPECT_CALL, dockerCall('container', 'rm', 'asha-x')],
          entries: [],
          launched: [attach()],
          attached: [],
        });
      });

      it("a second start refused by Docker's Conflict while the first is still being created: a stop then still marks the first, which removes its container and never starts it", async () => {
        const runner = new FakeRunner()
          .on('docker create', ok(''), fail(125, CONFLICT))
          .on('docker stop', ok(''))
          .on('docker rm', ok('asha-x\n'));
        const release = holdFirstCreate(runner);
        const parts = await readyRuntime(runner);
        const first = parts.runtime.start(spec());
        await expect(parts.runtime.start(spec()).exited).rejects.toThrow(CONFLICTED);
        await parts.runtime.stop('asha-x', 'kill');
        release();
        await new Promise((resolve) => setImmediate(resolve));
        expect(recorded(parts)).toEqual({
          calls: [CREATE_CALL, CREATE_CALL, STOP_KILL, REMOVE],
          entries: [],
          launched: [],
          attached: [],
        });
        await expect(first.exited).rejects.toThrow(new ContainerStoppedBeforeStart('asha-x'));
      });

      it('a stop of another name leaves a start alone: not marked while it is created, not checked once it is launched', async () => {
        const runner = new FakeRunner().on('docker create', ok('')).on('docker stop', ok(''));
        const release = holdFirstCreate(runner);
        const parts = await readyRuntime(runner);
        const { exited } = parts.runtime.start(spec());
        await parts.runtime.stop('asha-y', 'kill');
        release();
        await new Promise((resolve) => setImmediate(resolve));
        await parts.runtime.stop('asha-y', 'kill');
        launchedAt(parts.launcher, 0).exit(0);
        await expect(exited).resolves.toBe(0);
        const stopY = dockerCall('stop', '--timeout', '0', 'asha-y');
        expect(recorded(parts)).toEqual({
          calls: [CREATE_CALL, stopY, stopY],
          entries: [],
          launched: [attach()],
          attached: [],
        });
      });

      it("a first start refused by Docker's Conflict once a second has created the container: a stop still checks the second's", async () => {
        const runner = new FakeRunner()
          .on('docker create', fail(125, CONFLICT), ok(''))
          .on('docker stop', ok(''))
          .on('docker container inspect', ok('created\n'))
          .on('docker container rm', ok('asha-x\n'));
        const release = holdFirstCreate(runner);
        const parts = await readyRuntime(runner);
        const first = parts.runtime.start(spec());
        const second = parts.runtime.start(spec());
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await expect(first.exited).rejects.toThrow(CONFLICTED);
        await parts.runtime.stop('asha-x', 'kill');
        launchedAt(parts.launcher, 0).exit(1);
        await expect(second.exited).rejects.toThrow(new ContainerStoppedBeforeStart('asha-x'));
        expect(recorded(parts)).toEqual({
          calls: [CREATE_CALL, CREATE_CALL, STOP_KILL, INSPECT_CALL, dockerCall('container', 'rm', 'asha-x')],
          entries: [],
          launched: [attach()],
          attached: [],
        });
      });
    });

    it('rejects when docker start itself is killed by a signal', async () => {
      const parts = await readyRuntime(new FakeRunner().on('docker create', ok('')));
      parts.launcher.onLaunch = (p) => {
        p.exit(null, 'SIGKILL');
      };
      const { exited } = parts.runtime.start({
        name: 'n',
        image: 'i',
        env: {},
        logFile: join(logDir, 'a.log'),
        files: [],
        channelVolume: 'asha-vol',
      });
      const error = await exited.catch((e: unknown) => e);
      expect(whole(error)).toEqual({
        type: ContainerRuntimeError,
        message: 'docker start n was killed by SIGKILL',
        cause: undefined,
        fields: { name: 'ContainerRuntimeError' },
      });
      expect(recorded(parts)).toEqual({
        calls: [
          dockerCall(
            ...`create --pull never --rm --name n --network ${NETWORK} --dns 192.0.2.1 --add-host host.docker.internal:192.168.5.2 --label asha.home=${HOME_ID} -v asha-vol:/channel i`.split(
              ' ',
            ),
          ),
        ],
        entries: [],
        launched: [
          {
            command: 'docker',
            args: ['start', '--attach', 'n'],
            options: { env: { DOCKER_HOST: SOCKET }, logFile: join(logDir, 'a.log') },
            signals: [],
          },
        ],
        attached: [],
      });
    });

    it('a stop that arrives while the container is being created removes it, and it never starts (review finding 1)', async () => {
      const runner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker stop', ok(''))
        .on('docker rm', ok('asha-x\n'));
      const parts = await readyRuntime(runner);
      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: FILES,
        channelVolume: 'asha-vol',
      });
      await parts.runtime.stop('asha-x', 'kill');
      const error = await exited.catch((e: unknown) => e);
      expect(whole(error)).toEqual(STOPPED_BEFORE_START);
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL, STOP_KILL, REMOVE],
        entries: [],
        launched: [],
        attached: [],
      });
    });

    it('a stop that arrives while the container is being created, whose removal then fails, rejects naming the failed docker rm, and it never starts', async () => {
      const runner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker stop', ok(''))
        .on('docker rm', fail(1, 'Error response from daemon: removal of container asha-x is already in progress\n'));
      const parts = await readyRuntime(runner);
      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: FILES,
        channelVolume: 'asha-vol',
      });
      await parts.runtime.stop('asha-x', 'kill');
      const error = await exited.catch((e: unknown) => e);
      // A plain ContainerRuntimeError, never a ContainerStoppedBeforeStart: the container may still be there.
      expect(whole(error)).toEqual(
        runtimeError(
          'asha-x was stopped before it started, and docker rm --force failed: Error response from daemon: removal of container asha-x is already in progress',
        ),
      );
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL, STOP_KILL, REMOVE],
        entries: [],
        launched: [],
        attached: [],
      });
    });

    it('a stop that arrives while its documents are being copied removes it after the copy, and it never starts', async () => {
      let copied!: () => void;
      const copying = new Promise<void>((resolve) => (copied = resolve));
      const inner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker cp', ok(''))
        .on('docker stop', ok(''))
        .on('docker rm', ok(''));
      const parts = await readyRuntime(inner);
      // The copy completes only when the test says so: the stop arrives while it is in flight.
      const run = inner.run.bind(inner);
      inner.run = async (command, args, options) => {
        const result = await run(command, args, options);
        if (args[0] === 'cp') await copying;
        return result;
      };
      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: FILES,
        channelVolume: 'asha-vol',
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(inner.lines()).toEqual([CREATE, 'docker cp -a - asha-x:/workspace']);
      await parts.runtime.stop('asha-x', 'drain', 70);
      copied();
      const error = await exited.catch((e: unknown) => e);
      expect(whole(error)).toEqual({
        type: ContainerStoppedBeforeStart,
        message: 'container asha-x was stopped before it started, and removed',
        cause: undefined,
        fields: { name: 'ContainerStoppedBeforeStart', container: 'asha-x' },
      });
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL, COPY_CALL, STOP_DRAIN, REMOVE],
        entries: [],
        launched: [],
        attached: [],
      });
    });

    // A stop after `docker start --attach` is launched, before the container has started: the client starts it only
    // once its own requests reach Docker, and `docker stop` does nothing to a container not yet started (R1-DESIGN-006).
    const INSPECT = 'docker container inspect --format {{.State.Status}} asha-x';
    /** The inspect of asha-x's state, and the removal of it while still created, each bounded at 60 s. */
    const INSPECTED = dockerCall('container', 'inspect', '--format', '{{.State.Status}}', 'asha-x');
    const REMOVE_CREATED = dockerCall('container', 'rm', 'asha-x');
    /** A start of asha-x with no files, its `docker start --attach` launched and still running. */
    async function launchedStart(runner: FakeRunner) {
      const parts = await readyRuntime(runner);
      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: [],
        channelVolume: 'asha-vol',
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL],
        entries: [],
        launched: [launchedX(join(logDir, 'agent.log'))],
        attached: [],
      });
      return { ...parts, exited, client: launchedAt(parts.launcher, 0) };
    }
    /** What a launched start's doubles recorded once it settled: these calls, its one launch, nothing logged. */
    const afterLaunch = (calls: readonly RecordedCommand[]) => ({
      calls,
      entries: [],
      launched: [launchedX(join(logDir, 'agent.log'))],
      attached: [],
    });

    it('a stop after the container started is an ordinary stop, then finds it gone: nothing is removed, and the start settles with its exit code', async () => {
      const runner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker stop', ok(''))
        .on('docker container inspect', fail(1, 'Error: No such container: asha-x\n'));
      const parts = await readyRuntime(runner);
      const { exited } = parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'agent.log'),
        files: [],
        channelVolume: 'asha-vol',
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(parts.launcher.launched).toHaveLength(1);
      await parts.runtime.stop('asha-x', 'kill');
      launchedAt(parts.launcher, 0).exit(137);
      await expect(exited).resolves.toBe(137);
      expect(runner.lines()).toEqual([CREATE, 'docker stop --timeout 0 asha-x', INSPECT]);
      expect(recorded(parts)).toEqual({
        calls: [CREATE_CALL, STOP_KILL, dockerCall('container', 'inspect', '--format', '{{.State.Status}}', 'asha-x')],
        entries: [],
        launched: [launchedX(join(logDir, 'agent.log'))],
        attached: [],
      });
    });

    it("a stop that lands after docker start --attach is launched but before Docker started the container removes it while it is still created, so it never runs, and the start rejects ContainerStoppedBeforeStart however the client's exit and the removal's answer interleave (R1-DESIGN-006)", async () => {
      for (const order of ['client exits first', 'removal answers first'] as const) {
        const runner = new FakeRunner()
          .on('docker create', ok(''))
          .on('docker stop', ok(''))
          .on('docker container inspect', ok('created\n'))
          .on('docker container rm', ok('asha-x\n'));
        const started = await launchedStart(runner);
        const { runtime, exited, client } = started;
        // The removal's answer is held until the test releases it.
        let answer!: () => void;
        const held = new Promise<void>((resolve) => (answer = resolve));
        const run = runner.run.bind(runner);
        runner.run = async (command, args, options) => {
          const result = await run(command, args, options);
          if (args.slice(0, 2).join(' ') === 'container rm') await held;
          return result;
        };
        const stopped = runtime.stop('asha-x', 'drain', 70);
        await new Promise((resolve) => setImmediate(resolve));
        expect(runner.lines(), order).toEqual([
          CREATE,
          'docker stop --timeout 70 asha-x',
          INSPECT,
          'docker container rm asha-x',
        ]);
        // Docker removed it, so the client's own start of it failed: it exits 1.
        let settled = false;
        void exited.then(
          () => (settled = true),
          () => (settled = true),
        );
        if (order === 'client exits first') {
          client.exit(1);
          await new Promise((resolve) => setImmediate(resolve));
          // The start waits for the removal's answer before it says how it ended.
          expect(settled, order).toBe(false);
          answer();
        } else {
          answer();
          await stopped;
          client.exit(1);
        }
        await expect(stopped, order).resolves.toBeUndefined();
        const error = await exited.catch((e: unknown) => e);
        expect(whole(error), order).toEqual(STOPPED_BEFORE_START);
        expect([recorded(started), client.signals], order).toEqual([
          afterLaunch([CREATE_CALL, STOP_DRAIN, INSPECTED, REMOVE_CREATED]),
          [],
        ]);
      }
    });

    it('a stop whose container Docker started only after that docker stop reached it stops it once more, and the start settles with its exit code (R1-DESIGN-006)', async () => {
      const runner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker stop', ok(''))
        .on('docker container inspect', ok('running\n'));
      const started = await launchedStart(runner);
      await started.runtime.stop('asha-x', 'drain', 70);
      started.client.exit(143);
      await expect(started.exited).resolves.toBe(143);
      expect([recorded(started), started.client.signals]).toEqual([
        afterLaunch([CREATE_CALL, STOP_DRAIN, INSPECTED, STOP_DRAIN]),
        [],
      ]);
    });

    it('a stop that finds the container created but whose removal Docker refuses, since it started in between, stops it once more, and the start settles with its exit code (R1-DESIGN-006)', async () => {
      const runner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker stop', ok(''))
        .on('docker container inspect', ok('created\n'))
        .on(
          'docker container rm',
          fail(
            1,
            'Error response from daemon: cannot remove container "/asha-x": container is running: stop the container before removing or force remove\n',
          ),
        );
      const started = await launchedStart(runner);
      await started.runtime.stop('asha-x', 'kill');
      started.client.exit(137);
      await expect(started.exited).resolves.toBe(137);
      expect([recorded(started), started.client.signals]).toEqual([
        afterLaunch([CREATE_CALL, STOP_KILL, INSPECTED, REMOVE_CREATED, STOP_KILL]),
        [],
      ]);
    });

    it('a stop that finds the container exited, being removed, dead or gone after its docker stop runs nothing more (R1-DESIGN-006)', async () => {
      for (const found of [
        ok('exited\n'),
        ok('removing\n'),
        ok('dead\n'),
        fail(1, 'Error: No such container: asha-x\n'),
      ]) {
        const runner = new FakeRunner()
          .on('docker create', ok(''))
          .on('docker stop', ok(''))
          .on('docker container inspect', found);
        const started = await launchedStart(runner);
        await expect(started.runtime.stop('asha-x', 'drain', 70)).resolves.toBeUndefined();
        started.client.exit(143);
        await expect(started.exited).resolves.toBe(143);
        expect([recorded(started), started.client.signals], found.stdout).toEqual([
          afterLaunch([CREATE_CALL, STOP_DRAIN, INSPECTED]),
          [],
        ]);
      }
    });

    it('a stop whose inspect fails, or prints a state a launched container is never left in, throws naming it and runs nothing more (R1-DESIGN-006)', async () => {
      const cases = [
        [fail(1, 'permission denied\n'), 'docker container inspect asha-x failed: permission denied'],
        [
          ok('paused\n'),
          'docker container inspect asha-x printed "paused": not a state a launched start\'s container is left in',
        ],
        [ok(''), 'docker container inspect asha-x printed "": not a state a launched start\'s container is left in'],
      ] as const;
      for (const [found, message] of cases) {
        const runner = new FakeRunner()
          .on('docker create', ok(''))
          .on('docker stop', ok(''))
          .on('docker container inspect', found);
        const started = await launchedStart(runner);
        const error = await started.runtime.stop('asha-x', 'kill').catch((e: unknown) => e);
        expect(whole(error), message).toEqual(runtimeError(message));
        started.client.exit(0);
        await expect(started.exited).resolves.toBe(0);
        expect([recorded(started), started.client.signals], message).toEqual([
          afterLaunch([CREATE_CALL, STOP_KILL, INSPECTED]),
          [],
        ]);
      }
    });

    it('two stops at once in that window: one removes the container, the other finds it gone, and the start rejects ContainerStoppedBeforeStart (R1-DESIGN-006)', async () => {
      const runner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker stop', ok(''), ok(''), fail(1, 'Error response from daemon: No such container: asha-x\n'))
        .on('docker container inspect', ok('created\n'))
        .on('docker container rm', ok('asha-x\n'), fail(1, 'Error response from daemon: No such container: asha-x\n'));
      const started = await launchedStart(runner);
      await Promise.all([started.runtime.stop('asha-x', 'drain', 70), started.runtime.stop('asha-x', 'kill')]);
      started.client.exit(1);
      expect(whole(await started.exited.catch((e: unknown) => e))).toEqual(STOPPED_BEFORE_START);
      // The drain bounded at 130 s and the kill at 60 s; the kill, finding it gone, stops it once more at its own.
      expect([recorded(started), started.client.signals]).toEqual([
        afterLaunch([
          CREATE_CALL,
          STOP_DRAIN,
          STOP_KILL,
          INSPECTED,
          INSPECTED,
          REMOVE_CREATED,
          REMOVE_CREATED,
          STOP_KILL,
        ]),
        [],
      ]);
    });
  });

  it('stop drains with SIGTERM and a 70 s grace before SIGKILL, or kills at once, each bounded past its grace, and tolerates only an absent container', async () => {
    const runner = new FakeRunner().on('docker stop', ok(''));
    const parts = await readyRuntime(runner);
    await expect(parts.runtime.stop('asha-x', 'drain', 70)).resolves.toBeUndefined();
    await expect(parts.runtime.stop('asha-y', 'kill')).resolves.toBeUndefined();
    // The command's own bound outlasts the grace docker waits out: the grace given plus 60 s. The daemon gives an
    // agent AGENT_STOP_GRACE_MS, 2,230 s since film-crew decision 86; this case gives 70 s.
    expect(AGENT_STOP_GRACE_MS).toBe(2_230_000);
    const drainX = call('docker', ['stop', '--timeout', '70', 'asha-x'], {
      timeoutMs: 130_000,
      env: { DOCKER_HOST: SOCKET },
    });
    expect(recorded(parts)).toEqual({
      calls: [drainX, dockerCall('stop', '--timeout', '0', 'asha-y')],
      entries: [],
      launched: [],
      attached: [],
    });

    // docker run --rm removed the container as it exited, racing this call: its one stop, and nothing more.
    const gone = new FakeRunner().on('docker stop', fail(1, 'Error response from daemon: No such container: asha-x'));
    const goneParts = await readyRuntime(gone);
    await expect(goneParts.runtime.stop('asha-x', 'drain', 70)).resolves.toBeUndefined();
    expect(recorded(goneParts)).toEqual({ calls: [drainX], entries: [], launched: [], attached: [] });

    const denied = new FakeRunner().on('docker stop', fail(1, 'permission denied'));
    const deniedParts = await readyRuntime(denied);
    const error = await deniedParts.runtime.stop('asha-x', 'drain', 70).catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerRuntimeError,
      message: 'docker stop --timeout 70 asha-x failed: permission denied',
      cause: undefined,
      fields: { name: 'ContainerRuntimeError' },
    });
    expect(recorded(deniedParts)).toEqual({ calls: [drainX], entries: [], launched: [], attached: [] });
  });
});

describe('ColimaRuntime confinement (R10, R12–R14)', () => {
  freezeDate();

  /** A runtime whose first ensureReady has run; its commands are cleared. */
  async function warm() {
    return readyRuntime(new FakeRunner());
  }
  /** A warm launch's commands: the probes, colima's status, the network's inspect, and the rule install. */
  const WARM_CALLS = [...STATUS_CALLS, NETWORK_INSPECT, RULE_INSTALL];

  it('a warm launch inspects the network and makes exactly one colima ssh, bounded by 30 s, with its script on stdin (A14)', async () => {
    const parts = await warm();

    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('ready');

    expect(parts.runner.lines()).toEqual([
      'colima version --profile default',
      'docker --version',
      'colima status --profile default --json',
      `docker network inspect --format {{json .}} ${NETWORK}`,
      SSH,
    ]);
    const ssh = parts.runner.calls.filter((c) => c.command === 'colima' && c.args[0] === 'ssh');
    expect(ssh).toHaveLength(1);
    expect(present(ssh[0], 'ssh[0]').options).toEqual({ timeoutMs: 30_000, stdin: installScript(HOME_ID, PORT) });
    expect(recorded(parts)).toEqual({
      calls: WARM_CALLS,
      entries: [colimaReady(false), isolationReady(0)],
      launched: [],
      attached: [],
    });
  });

  it.each([
    ['driver', { Driver: 'macvlan' }, 'driver "macvlan", expected "bridge"'],
    [
      'bridge name',
      // Only the name differs: inter-container traffic stays off, so the message names this one mismatch.
      { Options: { 'com.docker.network.bridge.name': 'docker0', 'com.docker.network.bridge.enable_icc': 'false' } },
      'bridge name "docker0", expected "ashaabcd1234"',
    ],
    ['subnet', { IPAM: { Config: [{ Subnet: '10.9.0.0/16' }] } }, 'subnet ["10.9.0.0/16"], expected ["172.18.0.0/16"]'],
    ['IPv6', { EnableIPv6: true }, 'EnableIPv6 true, expected false'],
    [
      'inter-container traffic (review finding 5)',
      { Options: { 'com.docker.network.bridge.name': `asha${HOME_ID}` } },
      'com.docker.network.bridge.enable_icc undefined, expected "false"',
    ],
    [
      'driver, bridge name, subnet, IPv6 and inter-container traffic, each of them, when all five differ at once',
      {
        Driver: 'macvlan',
        EnableIPv6: true,
        IPAM: { Config: [{ Subnet: '10.9.0.0/16' }] },
        Options: { 'com.docker.network.bridge.name': 'docker0' },
      },
      'driver "macvlan", expected "bridge"; bridge name "docker0", expected "ashaabcd1234"; subnet ["10.9.0.0/16"], expected ["172.18.0.0/16"]; EnableIPv6 true, expected false; com.docker.network.bridge.enable_icc undefined, expected "false"',
    ],
  ])(
    'fails with ContainerIsolationFailed naming the %s when the network no longer matches, and runs no rule change (A13)',
    async (_, over, named) => {
      const runner = new FakeRunner().on('docker network inspect', ok(inspected()), ok(inspected(over)));
      const parts = await readyRuntime(runner);

      const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);

      // The mismatch, and how to recover from it (R13).
      expect(whole(error)).toEqual({
        type: ContainerIsolationFailed,
        message: `container isolation failed: network ${NETWORK}: no longer what this daemon created: ${named}; asha --stop, then asha --start, starts a daemon that recreates it`,
        cause: undefined,
        fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
      });
      expect(recorded(parts)).toEqual({
        calls: [...STATUS_CALLS, NETWORK_INSPECT],
        entries: [colimaReady(false)],
        launched: [],
        attached: [],
      });
    },
  );

  it('fails naming the host check when host.lima.internal is another address in the VM (A13)', async () => {
    const hostCheck =
      'asha-isolation: host check: host.lima.internal is "192.168.5.9" in the VM\'s /etc/hosts, not 192.168.5.2';
    const runner = new FakeRunner().on('colima ssh', INSTALLED, { code: 3, stdout: '', stderr: `${hostCheck}\n` });
    const parts = await readyRuntime(runner);

    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);

    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: rule install: host check: host.lima.internal is "192.168.5.9" in the VM's /etc/hosts, not 192.168.5.2\n${hostCheck}`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'rule install' },
    });
    expect(recorded(parts)).toEqual({
      calls: WARM_CALLS,
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
  });

  it('fails with the command output when the rule script exits non-zero (A13)', async () => {
    const runner = new FakeRunner().on('colima ssh', INSTALLED, {
      code: 1,
      stdout: '',
      stderr: 'iptables-restore: line 3 failed\n',
    });
    const parts = await readyRuntime(runner);

    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);

    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message: 'container isolation failed: rule install: exit 1\niptables-restore: line 3 failed',
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'rule install' },
    });
    expect(recorded(parts)).toEqual({
      calls: WARM_CALLS,
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
  });

  it('fails when the rule script does not report its result', async () => {
    const runner = new FakeRunner().on('colima ssh', INSTALLED, ok(`${BOOT_LINE}something else\n`));
    const parts = await readyRuntime(runner);
    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: rule install: the script did not report its result:\n${BOOT_LINE}something else`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'rule install' },
    });
    expect(recorded(parts)).toEqual({
      calls: WARM_CALLS,
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
  });

  it('removes a network a dead daemon of this home left, with its containers, before creating its own', async () => {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', ok(STATUS))
      .on('docker network ls', ok(`${NETWORK}\n`))
      .on('docker ps --all --quiet --filter label=', ok('c0\n'))
      .on('docker ps', ok('c1\nc2\n'))
      .on('docker rm', ok())
      .on('docker network rm', ok());
    const parts = setup(confines(runner));

    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('ready');

    expect(recorded(parts)).toEqual({
      calls: [
        ...READY_CALLS,
        // A container of this home on no network — a one-shot a killed daemon left (agent-persistence R10) — by its label.
        dockerCall('ps', '--all', '--quiet', '--filter', `label=asha.home=${HOME_ID}`),
        dockerCall('rm', '--force', 'c0'),
        dockerCall('volume', 'ls', '--quiet', '--filter', `label=asha.home=${HOME_ID}`),
        dockerCall('network', 'ls', '--filter', `name=^${NETWORK}$`, '--format', '{{.Name}}'),
        dockerCall('ps', '--all', '--quiet', '--filter', `network=${NETWORK}`),
        dockerCall('rm', '--force', 'c1', 'c2'),
        dockerCall('network', 'rm', NETWORK),
        ...FIRST_CONFINE_CALLS.slice(3),
      ],
      entries: [
        colimaReady(false),
        {
          level: 'warn',
          event: 'isolation.stale_containers_removed',
          fields: { homeId: HOME_ID, containers: 1 },
        },
        { level: 'warn', event: 'isolation.stale_network_removed', fields: { network: NETWORK, containers: 2 } },
        NETWORK_CREATED,
        isolationReady(0),
      ],
      launched: [],
      attached: [],
    });
  });

  it('fails when the network cannot be created, or is not created as asked: IPv6 on, no subnet, or both, naming each', async () => {
    const base = () =>
      new FakeRunner()
        .on('colima version', ok())
        .on('docker --version', ok())
        .on('colima status', ok(STATUS))
        .on('docker ps', ok(''))
        .on('docker volume ls', ok(''))
        .on('docker network ls', ok(''));
    const refused = setup(
      base().on(
        'docker network create',
        fail(1, 'Error response from daemon: all predefined address pools have been fully subnetted'),
      ),
    );
    expect(whole(await refused.runtime.ensureReady(PORT).catch((e: unknown) => e))).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: network ${NETWORK}: docker network create failed:\n\nError response from daemon: all predefined address pools have been fully subnetted`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
    });
    expect(recorded(refused)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS.slice(0, 4)],
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
    const ipv6 = setup(
      base()
        .on('docker network create', ok())
        .on('docker network inspect', ok(inspected({ EnableIPv6: true }))),
    );
    expect(whole(await ipv6.runtime.ensureReady(PORT).catch((e: unknown) => e))).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: network ${NETWORK}: not created as asked: EnableIPv6 true, expected false`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
    });
    expect(recorded(ipv6)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS.slice(0, 5)],
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
    // Docker reports no subnet for it (IPAM.Config null): R13 has none to record and check.
    const unaddressed = setup(
      base()
        .on('docker network create', ok())
        .on('docker network inspect', ok(inspected({ IPAM: { Driver: 'default', Config: null } }))),
    );
    expect(whole(await unaddressed.runtime.ensureReady(PORT).catch((e: unknown) => e))).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: network ${NETWORK}: not created as asked: no subnet`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
    });
    expect(recorded(unaddressed)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS.slice(0, 5)],
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
    // Both at once: each named, the mismatch then the missing subnet (R13).
    const both = setup(
      base()
        .on('docker network create', ok())
        .on('docker network inspect', ok(inspected({ EnableIPv6: true, IPAM: { Driver: 'default', Config: null } }))),
    );
    expect(whole(await both.runtime.ensureReady(PORT).catch((e: unknown) => e))).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: network ${NETWORK}: not created as asked: EnableIPv6 true, expected false; no subnet`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
    });
    expect(recorded(both)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS.slice(0, 5)],
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
    // Nothing was recorded, so nothing may start.
    expect(
      whole(
        thrownBy(() =>
          ipv6.runtime.start({
            name: 'n',
            image: 'i',
            env: {},
            logFile: '/dev/null',
            files: [],
            channelVolume: 'asha-vol',
          }),
        ),
      ),
    ).toEqual({
      type: Error,
      message: 'ColimaRuntime.start before ensureReady confined its containers',
      cause: undefined,
      fields: {},
    });
  });

  const LABELLED = dockerCall('ps', '--all', '--quiet', '--filter', `label=asha.home=${HOME_ID}`);
  const VOLUMES = dockerCall('volume', 'ls', '--quiet', '--filter', `label=asha.home=${HOME_ID}`);
  const LISTED = dockerCall('network', 'ls', '--filter', `name=^${NETWORK}$`, '--format', '{{.Name}}');
  const ON_NETWORK = dockerCall('ps', '--all', '--quiet', '--filter', `network=${NETWORK}`);
  it.each([
    [
      "the listing of this home's containers",
      (r: FakeRunner) =>
        r.on('docker ps --all --quiet --filter label=', fail(1, 'Cannot connect to the Docker daemon')),
      "docker ps of this home's containers failed:\nCannot connect to the Docker daemon",
      [LABELLED],
    ],
    [
      "the removal of a dead daemon's containers found by their label",
      (r: FakeRunner) =>
        r
          .on('docker ps --all --quiet --filter label=', ok('c0\n'))
          .on('docker rm', fail(1, 'Error response from daemon: permission denied')),
      "docker rm of a dead daemon's containers failed:\nError response from daemon: permission denied",
      [LABELLED, dockerCall('rm', '--force', 'c0')],
    ],
    [
      "the listing of a dead daemon's network",
      (r: FakeRunner) => r.on('docker network ls', fail(1, 'Cannot connect to the Docker daemon')),
      'docker network ls failed:\n\nCannot connect to the Docker daemon',
      [LABELLED, VOLUMES, LISTED],
    ],
    [
      "the listing of the containers on a dead daemon's network",
      (r: FakeRunner) =>
        r
          .on('docker network ls', ok(`${NETWORK}\n`))
          .on('docker ps --all --quiet --filter network=', fail(1, 'Cannot connect to the Docker daemon')),
      'docker ps failed:\nCannot connect to the Docker daemon',
      [LABELLED, VOLUMES, LISTED, ON_NETWORK],
    ],
    [
      "the removal of the containers on a dead daemon's network",
      (r: FakeRunner) =>
        r
          .on('docker network ls', ok(`${NETWORK}\n`))
          .on('docker ps --all --quiet --filter network=', ok('c1\nc2\n'))
          .on('docker rm', fail(1, 'Error response from daemon: removal of container c1 is already in progress')),
      "docker rm of a dead daemon's containers failed:\nError response from daemon: removal of container c1 is already in progress",
      [LABELLED, VOLUMES, LISTED, ON_NETWORK, dockerCall('rm', '--force', 'c1', 'c2')],
    ],
    [
      "the removal of a dead daemon's network",
      (r: FakeRunner) =>
        r
          .on('docker network ls', ok(`${NETWORK}\n`))
          .on('docker ps --all --quiet --filter network=', ok(''))
          .on('docker network rm', fail(1, `Error response from daemon: network ${NETWORK} has active endpoints`)),
      `docker network rm of a dead daemon's network failed:\nError response from daemon: network ${NETWORK} has active endpoints`,
      [LABELLED, VOLUMES, LISTED, ON_NETWORK, dockerCall('network', 'rm', NETWORK)],
    ],
  ])(
    'a first confinement whose sweep of what a dead daemon left fails at %s fails naming the network, creating none and changing no rule (agent-persistence R10)',
    async (_step, script, detail, ran) => {
      const runner = confines(
        script(
          new FakeRunner().on('colima version', ok()).on('docker --version', ok()).on('colima status', ok(STATUS)),
        ),
      );
      const parts = setup(runner);

      const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);

      expect(whole(error)).toEqual({
        type: ContainerIsolationFailed,
        message: `container isolation failed: network ${NETWORK}: ${detail}`,
        cause: undefined,
        fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
      });
      // Nothing was recorded, so nothing may start.
      expect(
        whole(
          thrownBy(() =>
            parts.runtime.start({
              name: 'n',
              image: 'i',
              env: {},
              logFile: '/dev/null',
              files: [],
              channelVolume: 'asha-vol',
            }),
          ),
        ),
      ).toEqual({
        type: Error,
        message: 'ColimaRuntime.start before ensureReady confined its containers',
        cause: undefined,
        fields: {},
      });
      expect(recorded(parts)).toEqual({
        calls: [...READY_CALLS, ...ran],
        entries: [colimaReady(false)],
        launched: [],
        attached: [],
      });
    },
  );

  it('a warm launch whose network inspect fails names the network and how to recover, and changes no rule (completion review F5)', async () => {
    const runner = new FakeRunner().on(
      'docker network inspect',
      ok(inspected()),
      fail(1, `Error response from daemon: network ${NETWORK} not found`),
    );
    const parts = await readyRuntime(runner);

    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);

    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: network ${NETWORK}: docker network inspect failed (asha --stop, then asha --start, starts a daemon that recreates it):\n\nError response from daemon: network ${NETWORK} not found`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
    });
    expect(recorded(parts)).toEqual({
      calls: [...STATUS_CALLS, NETWORK_INSPECT],
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
  });

  it('a network inspect that prints no JSON fails naming the network, with the parse error as its cause, and changes no rule', async () => {
    const runner = confines(
      new FakeRunner()
        .on('colima version', ok())
        .on('docker --version', ok())
        .on('colima status', ok(STATUS))
        .on('docker network inspect', ok('Error: template parsing error')),
    );
    const parts = setup(runner);
    const error = await parts.runtime.ensureReady(PORT).catch((e: unknown) => e);
    // Its cause is JSON.parse's own error for what was printed, whatever this Node's wording of it.
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message: `container isolation failed: network ${NETWORK}: docker network inspect printed invalid JSON: Error: template parsing error`,
      cause: thrownBy(() => JSON.parse('Error: template parsing error')),
      fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
    });
    // The sweep, the create and the inspect, and no rule install.
    expect(recorded(parts)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS.slice(0, 5)],
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
  });

  it('runs concurrent ensureReady calls one at a time: rule changes within a daemon are serialized', async () => {
    const parts = await warm();

    await expect(Promise.all([parts.runtime.ensureReady(PORT), parts.runtime.ensureReady(PORT)])).resolves.toEqual([
      'ready',
      'ready',
    ]);

    const one = [
      'colima version --profile default',
      'docker --version',
      'colima status --profile default --json',
      `docker network inspect --format {{json .}} ${NETWORK}`,
      SSH,
    ];
    expect(parts.runner.lines()).toEqual([...one, ...one]);
    expect(recorded(parts)).toEqual({
      calls: [...WARM_CALLS, ...WARM_CALLS],
      entries: [colimaReady(false), isolationReady(0), colimaReady(false), isolationReady(0)],
      launched: [],
      attached: [],
    });
  });

  it('a failed ensureReady does not stop the next one from running', async () => {
    const runner = new FakeRunner().on('colima ssh', INSTALLED, fail(1, 'boom'), INSTALLED);
    const parts = await readyRuntime(runner);
    const [first, second] = await Promise.allSettled([
      parts.runtime.ensureReady(PORT),
      parts.runtime.ensureReady(PORT),
    ]);
    expect(first.status).toBe('rejected');
    expect(whole((first as PromiseRejectedResult).reason)).toEqual({
      type: ContainerIsolationFailed,
      message: 'container isolation failed: rule install: exit 1\nboom',
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'rule install' },
    });
    expect(second).toEqual({ status: 'fulfilled', value: 'ready' });
    expect(recorded(parts)).toEqual({
      calls: [...WARM_CALLS, ...WARM_CALLS],
      entries: [colimaReady(false), colimaReady(false), isolationReady(0)],
      launched: [],
      attached: [],
    });
  });

  it("accepts a TCP port's bounds, 1 and 65 535, installing the rule for each", async () => {
    const parts = await readyRuntime(new FakeRunner());
    await expect(parts.runtime.ensureReady(1)).resolves.toBe('ready');
    await expect(parts.runtime.ensureReady(65_535)).resolves.toBe('ready');
    const install = (port: number) =>
      call('colima', ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-s'], {
        timeoutMs: 30_000,
        stdin: installScript(HOME_ID, port),
      });
    const ready = (port: number): LogEntry => ({
      level: 'info',
      event: 'agent.isolation_ready',
      fields: {
        homeId: HOME_ID,
        network: NETWORK,
        hostPort: port,
        jumpFixed: false,
        inputJumpFixed: false,
        homeRulesReplaced: true,
        durationMs: 0,
      },
    });
    expect(recorded(parts)).toEqual({
      calls: [...STATUS_CALLS, NETWORK_INSPECT, install(1), ...STATUS_CALLS, NETWORK_INSPECT, install(65_535)],
      entries: [colimaReady(false), ready(1), colimaReady(false), ready(65_535)],
      launched: [],
      attached: [],
    });
  });

  it('refuses a port that is not a TCP port (0, 1.5 or 65 536), and a home id that is not exactly 8 lower-case hex characters', () => {
    const parts = setup(new FakeRunner());
    const refused = (message: string) => ({ type: Error, message, cause: undefined, fields: {} });
    expect(whole(thrownBy(() => parts.runtime.ensureReady(0)))).toEqual(refused('hostPort must be a TCP port, not 0'));
    expect(whole(thrownBy(() => parts.runtime.ensureReady(1.5)))).toEqual(
      refused('hostPort must be a TCP port, not 1.5'),
    );
    expect(whole(thrownBy(() => parts.runtime.ensureReady(65_536)))).toEqual(
      refused('hostPort must be a TCP port, not 65536'),
    );
    // The home id goes unescaped into the VM's root scripts: only exactly 8 lower-case hex characters, so neither a
    // valid id with more around it, nor 7 or 9 characters, nor upper case.
    const constructed = (homeId: string) =>
      thrownBy(
        () =>
          new ColimaRuntime({
            runner: new FakeRunner(),
            launcher: new FakeLauncher(),
            interactive: new FakeInteractive(),
            logger: new RecordingLogger(),
            profile: 'default',
            homeId,
            clock: () => NOW,
            machine: () => MACHINE,
          }),
      );
    for (const [homeId, message] of [
      ['x; rm -rf /', 'homeId must be 8 hex characters, not "x; rm -rf /"'],
      ['abcd1234; rm -rf /', 'homeId must be 8 hex characters, not "abcd1234; rm -rf /"'],
      [' abcd1234', 'homeId must be 8 hex characters, not " abcd1234"'],
      ['abcd123', 'homeId must be 8 hex characters, not "abcd123"'],
      ['abcd12345', 'homeId must be 8 hex characters, not "abcd12345"'],
      ['ABCD1234', 'homeId must be 8 hex characters, not "ABCD1234"'],
    ] as const) {
      const error = constructed(homeId);
      // One accepted reads as 'accepted', so it fails the comparison as a difference rather than as a TypeError.
      expect(error === undefined ? 'accepted' : whole(error), homeId).toEqual(refused(message));
    }
    // Exactly 8 lower-case hex characters is accepted.
    expect(constructed(HOME_ID)).toBeUndefined();
    expect(recorded(parts)).toEqual({ calls: [], entries: [], launched: [], attached: [] });
  });
});

describe('ColimaRuntime and saved state (docs/plans/archive/agent-persistence.md R10, R11, R16; A16)', () => {
  let logDir: string;
  beforeEach(async () => {
    logDir = await mkdtemp(join(tmpdir(), 'asha-persist-rt-'));
  });
  const ENV = { ASHA_URL: 'https://h:1', ASHA_AGENT_TOKEN: 'secret' };
  async function* archive(): AsyncIterable<Uint8Array> {
    // No real I/O to await: one resolved tick, so this is genuinely async (require-await) without changing timing —
    // an async generator's `.next()` already resolves in a microtask regardless.
    await Promise.resolve();
    yield Buffer.from('restore-');
    yield Buffer.from('tar');
  }
  /** asha-x's create with ENV, as the runner records it; its restore into / (streamed: no stdin among its options). */
  const CREATE_X = call(
    'docker',
    `create --pull never --rm --name asha-x --network ${NETWORK} --dns 192.0.2.1 --add-host host.docker.internal:192.168.5.2 --label asha.home=${HOME_ID} -v asha-vol:/channel -e ASHA_URL -e ASHA_AGENT_TOKEN img`.split(
      ' ',
    ),
    { timeoutMs: 60_000, env: { ...ENV, DOCKER_HOST: SOCKET } },
  );
  const RESTORE_X = dockerCall('cp', '-a', '-', 'asha-x:/');
  /** A one-shot `o` of image `i` with no arguments: its create, its restore, its attached start bounded at `ms`, its removal. */
  const ONE_SHOT_O = [
    dockerCall(...`create --pull never --name o --network none --label asha.home=${HOME_ID} i`.split(' ')),
    dockerCall('cp', '-a', '-', 'o:/'),
  ];
  const startO = (ms: number) =>
    call('docker', ['start', '--attach', 'o'], { timeoutMs: ms, env: { DOCKER_HOST: SOCKET } });
  const REMOVE_O = dockerCall('rm', '--force', 'o');
  /** streams()' record of a restore at `index`: the stored archive whole on its stdin, and no other option. */
  const restoreStream = (index: number) => ({
    index,
    stdin: 'restore-tar',
    onStdout: 'undefined',
    stderrFile: undefined,
    onStderr: 'undefined',
    signal: undefined,
  });
  /** streams()' record of a one-shot's attached start at `index`: its reader, and its stderr only in `logFile` (R16). */
  const attachedStream = (index: number, logFile: string) => ({
    index,
    stdin: undefined,
    onStdout: 'function',
    stderrFile: logFile,
    onStderr: 'undefined',
    signal: undefined,
  });
  /** streams()' record of a copy out at `index`: its reader, and no other option. */
  const copyOutStream = (index: number) => ({
    index,
    stdin: undefined,
    onStdout: 'function',
    stderrFile: undefined,
    onStderr: 'undefined',
    signal: undefined,
  });

  it("streams a persisted agent's restore into / between create and start, owned as the archive says (-a), in place of the documents' copy", async () => {
    const runner = new FakeRunner().on('docker create', ok('')).on('docker cp', ok(''));
    const parts = await readyRuntime(runner);
    parts.launcher.onLaunch = (p) => {
      p.exit(0);
    };
    const { exited } = parts.runtime.start({
      name: 'asha-x',
      image: 'img',
      env: ENV,
      logFile: join(logDir, 'a.log'),
      files: [],
      archive,
      channelVolume: 'asha-vol',
    });
    await expect(exited).resolves.toBe(0);
    expect(runner.lines()).toEqual([
      `docker create --pull never --rm --name asha-x --network ${NETWORK} --dns 192.0.2.1 --add-host host.docker.internal:192.168.5.2 --label asha.home=${HOME_ID} -v asha-vol:/channel -e ASHA_URL -e ASHA_AGENT_TOKEN img`,
      'docker cp -a - asha-x:/',
    ]);
    expect(present(runner.stdins.get(1), 'runner.stdins.get(1)').toString()).toBe('restore-tar');
    expect(callAt(runner, 1).options).toEqual({ timeoutMs: 60_000, env: { DOCKER_HOST: SOCKET } });
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [CREATE_X, RESTORE_X],
        entries: [],
        launched: [
          {
            command: 'docker',
            args: ['start', '--attach', 'asha-x'],
            options: { env: { DOCKER_HOST: SOCKET }, logFile: join(logDir, 'a.log') },
            signals: [],
          },
        ],
        attached: [],
      },
      [restoreStream(1)],
    ]);
  });

  it('a failed restore removes the created container and starts nothing', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp', fail(1, 'no space left'))
      .on('docker rm', ok(''));
    const parts = await readyRuntime(runner);
    const { exited } = parts.runtime.start({
      name: 'asha-x',
      image: 'img',
      env: ENV,
      logFile: join(logDir, 'a.log'),
      files: [],
      archive,
      channelVolume: 'asha-vol',
    });
    await expect(exited).rejects.toThrow(
      new ContainerRuntimeError('docker cp of the saved state into asha-x:/ failed:\nno space left'),
    );
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [CREATE_X, RESTORE_X, dockerCall('rm', '--force', 'asha-x')],
        entries: [],
        launched: [],
        attached: [],
      },
      [restoreStream(1)],
    ]);
    expect(present(runner.stdins.get(1), 'runner.stdins.get(1)').toString()).toBe('restore-tar');
  });

  it('a restore whose stored archive cannot be read (the copy throws) removes the created container and fails naming the copy (R1-RELIABILITY-001)', async () => {
    const runner = new FakeRunner().on('docker create', ok('')).on('docker cp', ok('')).on('docker rm', ok(''));
    const parts = await readyRuntime(runner);
    const unreadable = new Error("EACCES: permission denied, open '/s/gen-1/memory.tar'");
    const { exited } = parts.runtime.start({
      name: 'asha-x',
      image: 'img',
      env: ENV,
      logFile: join(logDir, 'a.log'),
      files: [],
      // The stored file fails to read at the first chunk.
      archive: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(unreadable) }) }),
      channelVolume: 'asha-vol',
    });
    const error = await exited.catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      ...runtimeError(`docker cp of the saved state into asha-x:/ failed:\n${unreadable.message}`),
      cause: unreadable,
    });
    // The very failure the read had, never another of the same kind.
    expect((error as Error).cause).toBe(unreadable);
    // The restore alone streamed, given the archive and nothing else (no reader, no log file, no signal); the archive
    // failed at its first chunk, so no input was read whole.
    const restoreOptions = present(runner.streamOptions.get(1), 'runner.streamOptions.get(1)');
    expect([
      recorded(parts),
      [...runner.streamOptions.keys()],
      { ...restoreOptions, stdin: typeof restoreOptions.stdin?.[Symbol.asyncIterator] },
      [...runner.stdins.keys()],
    ]).toEqual([
      {
        calls: [CREATE_X, RESTORE_X, dockerCall('rm', '--force', 'asha-x')],
        entries: [],
        launched: [],
        attached: [],
      },
      [1],
      { timeoutMs: 60_000, env: { DOCKER_HOST: SOCKET }, stdin: 'function' },
      [],
    ]);
  });

  it('refuses a restore archive beside files: the archive carries the documents', async () => {
    const parts = await readyRuntime(new FakeRunner());
    const error = thrownBy(() =>
      parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: ENV,
        logFile: join(logDir, 'a.log'),
        files: [{ path: 'a.md', content: Buffer.from('a') }],
        archive,
        channelVolume: 'asha-vol',
      }),
    );
    expect(whole(error)).toEqual({
      type: Error,
      message: 'start asha-x: a restore archive carries the documents itself; files must be []',
      cause: undefined,
      fields: {},
    });
    expect(recorded(parts)).toEqual({ calls: [], entries: [], launched: [], attached: [] });
  });

  it('drains with the grace it is given, whole seconds from 0, bounded at that grace plus 60 s; a drain with no grace, a fraction or a negative one is a defect, and runs nothing', async () => {
    const runner = new FakeRunner().on('docker stop', ok(''));
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    await runtime.stop('asha-x', 'drain', 15);
    await runtime.stop('asha-y', 'drain', 3);
    await runtime.stop('asha-w', 'drain', 0);
    for (const [grace, shown] of [
      [undefined, 'undefined'],
      [1.5, '1.5'],
      [-1, '-1'],
    ] as const)
      expect(
        await rejection(
          (runtime.stop as (n: string, m: string, g?: number) => Promise<void>)('asha-z', 'drain', grace),
        ),
        shown,
      ).toEqual({
        type: Error,
        message: `stop asha-z drain needs its grace in whole seconds, not ${shown}`,
        cause: undefined,
        fields: {},
      });
    const stopped = (name: string, seconds: string, timeoutMs: number) =>
      call('docker', ['stop', '--timeout', seconds, name], { timeoutMs, env: { DOCKER_HOST: SOCKET } });
    expect(recorded(parts)).toEqual({
      calls: [stopped('asha-x', '15', 75_000), stopped('asha-y', '3', 63_000), stopped('asha-w', '0', 60_000)],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it('copies a directory out as a tar stream, chunk by chunk; a failed or timed-out copy is data, and a reader that stops ends it, a success (its reader holds the reason), never the exit 137 of the killed copy', async () => {
    const runner = new FakeRunner().on(
      'docker cp',
      { code: 0, stdout: Buffer.from('0123456789'), stderr: '' },
      fail(1, 'Error: No such container: asha-x'),
      new CommandTimedOut('docker', ['cp'], 60_000),
      { code: 0, stdout: Buffer.from('0123456789'), stderr: '' },
    );
    runner.streamChunk = 4;
    const parts = await readyRuntime(runner);
    const seen: string[] = [];
    expect(
      await parts.runtime.copyOut('asha-x', '/memory', (c) => {
        seen.push(c.toString());
        return Promise.resolve('more');
      }),
    ).toEqual({
      ok: true,
    });
    expect(seen).toEqual(['0123', '4567', '89']);
    expect(await parts.runtime.copyOut('asha-x', '/memory', () => Promise.resolve('more'))).toEqual({
      ok: false,
      detail: 'docker cp asha-x:/memory - exited 1: Error: No such container: asha-x',
    });
    expect(await parts.runtime.copyOut('asha-x', '/memory', () => Promise.resolve('more'))).toEqual({
      ok: false,
      detail: 'docker cp did not finish within 60000 ms',
    });
    const read: string[] = [];
    expect(
      await parts.runtime.copyOut('asha-x', '/memory', (c) => {
        read.push(c.toString());
        return Promise.resolve('stop');
      }),
    ).toEqual({ ok: true });
    expect(read).toEqual(['0123']);
    // Each copy once, on colima's socket within 60 s, and nothing else.
    const copy = dockerCall('cp', 'asha-x:/memory', '-');
    expect([recorded(parts), streams(runner)]).toEqual([
      { calls: [copy, copy, copy, copy], entries: [], launched: [], attached: [] },
      [0, 1, 2, 3].map(copyOutStream),
    ]);
  });

  it("bounds a copy out by the caller's own bound when it gives one (a download's, by the file's size: A12, 2026-11-30), else by docker's minute", async () => {
    const runner = new FakeRunner().on(
      'docker cp',
      { code: 0, stdout: Buffer.from('x'), stderr: '' },
      { code: 0, stdout: Buffer.from('x'), stderr: '' },
    );
    const parts = await readyRuntime(runner);
    const more = (): Promise<'more'> => Promise.resolve('more');
    expect(await parts.runtime.copyOut('asha-x', '/channel/f', more, undefined, 360_000)).toEqual({ ok: true });
    expect(await parts.runtime.copyOut('asha-x', '/channel/f', more)).toEqual({ ok: true });
    expect(recorded(parts).calls).toEqual([
      call('docker', ['cp', 'asha-x:/channel/f', '-'], { ...DOCKER_CALL, timeoutMs: 360_000 }),
      dockerCall('cp', 'asha-x:/channel/f', '-'),
    ]);
  });

  // The short code review of c4cbbe21, R1-DESIGN-001: "the source file is not there" is decided here, where docker's
  // stderr is still alone and the path and the container are known — never from a text that also holds the path.
  it("a copy out says its source is missing only for docker's own sentence naming that path in that container: never for a daemon it cannot reach, nor for a container that is gone — each for a path that holds the words", async () => {
    const gone = (path: string): string =>
      `Error response from daemon: Could not find the file ${path} in container asha-x`;
    // What docker said on the studio with colima not running (tests/unit/boot-host-colima.test.ts), as `docker cp` says it.
    const unreachable =
      'failed to connect to the docker API at unix://~/.colima/default/docker.sock; check if the path is correct and if the daemon is running: dial unix ~/.colima/default/docker.sock: connect: no such file or directory';
    const noContainer = 'Error response from daemon: No such container: asha-x';
    const worded = '/channel/Could not find the file x in container asha-x no such file or directory';
    const runner = new FakeRunner().on(
      'docker cp',
      fail(1, `${gone('/channel/a.txt')}\n`),
      fail(1, `${unreachable}\n`),
      fail(1, `${noContainer}\n`),
      fail(1, `${unreachable}\n`),
      // docker's sentence for another path than the one asked for is not this copy's source.
      fail(1, `${gone('/channel/b.txt')}\n`),
      fail(1, `${gone(worded)}\n`),
    );
    const parts = await readyRuntime(runner);
    const copy = (path: string) => parts.runtime.copyOut('asha-x', path, () => Promise.resolve('more'));
    const failed = (path: string, stderr: string) => ({
      ok: false,
      detail: `docker cp asha-x:${path} - exited 1: ${stderr}`,
    });
    expect([
      await copy('/channel/a.txt'),
      await copy('/channel/a.txt'),
      await copy(worded),
      await copy(worded),
      await copy('/channel/a.txt'),
      await copy(worded),
    ]).toEqual([
      { ...failed('/channel/a.txt', gone('/channel/a.txt')), missing: true },
      failed('/channel/a.txt', unreachable),
      failed(worded, noContainer),
      failed(worded, unreachable),
      failed('/channel/a.txt', gone('/channel/b.txt')),
      { ...failed(worded, gone(worded)), missing: true },
    ]);
  });

  it('runs a one-shot: created with no network, the home label, no --rm and no environment, exactly its arguments; restored; attached with its stderr only in its log; removed', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp -a', ok(''))
      .on('docker start', {
        code: 0,
        stdout: Buffer.from('{"erased":{"files":2,"bytes":40}}\n'),
        stderr: 'zora was here\n',
      })
      .on('docker cp asha-erase', { code: 0, stdout: Buffer.from('TAR'), stderr: '' })
      .on('docker rm', ok(''));
    const parts = await readyRuntime(runner);
    const logFile = join(logDir, 'one-shot.log');
    const oneShot = parts.runtime.oneShot({
      name: 'asha-erase-1',
      image: 'asha-image-memory:abc',
      args: ['erase-user', '--channel', 'lab', '--user', 'ivy'],
      logFile,
      archive,
      timeoutMs: 60_000,
      maxStdoutBytes: 4096,
    });
    expect(await oneShot.run()).toEqual({
      kind: 'exited',
      code: 0,
      stdout: '{"erased":{"files":2,"bytes":40}}\n',
      overflow: false,
    });
    const copied: Buffer[] = [];
    expect(
      await oneShot.copyOut('/memory', (c) => {
        copied.push(c);
        return Promise.resolve('more');
      }),
    ).toEqual({ ok: true });
    await oneShot.remove();
    expect(runner.lines()).toEqual([
      `docker create --pull never --name asha-erase-1 --network none --label asha.home=${HOME_ID} asha-image-memory:abc erase-user --channel lab --user ivy`,
      'docker cp -a - asha-erase-1:/',
      'docker start --attach asha-erase-1',
      'docker cp asha-erase-1:/memory -',
      'docker rm --force asha-erase-1',
    ]);
    expect(callAt(runner, 0).args).not.toContain('--rm');
    expect(callAt(runner, 0).args.filter((a) => a === '-e')).toEqual([]);
    // Every call on colima's socket, bounded (the attached start by the one-shot's own 60 s), and nothing else.
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [
          dockerCall(
            ...`create --pull never --name asha-erase-1 --network none --label asha.home=${HOME_ID} asha-image-memory:abc erase-user --channel lab --user ivy`.split(
              ' ',
            ),
          ),
          dockerCall('cp', '-a', '-', 'asha-erase-1:/'),
          dockerCall('start', '--attach', 'asha-erase-1'),
          dockerCall('cp', 'asha-erase-1:/memory', '-'),
          dockerCall('rm', '--force', 'asha-erase-1'),
        ],
        entries: [],
        launched: [],
        attached: [],
      },
      [restoreStream(1), attachedStream(2, logFile), copyOutStream(3)],
    ]);
    // The restore's stdin is the archive, whole.
    expect(present(runner.stdins.get(1), 'runner.stdins.get(1)').toString()).toBe('restore-tar');
    expect(present(runner.streamOptions.get(2), 'runner.streamOptions.get(2)').stderrFile).toBe(logFile);
    expect(await readFile(logFile, 'utf8')).toBe('zora was here\n');
    expect(Buffer.concat(copied).toString()).toBe('TAR');
  });

  it("returns a one-shot's own non-zero exit, with the output it printed, its stderr in its log, nothing removed by the run", async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp -a', ok(''))
      .on('docker start', { code: 3, stdout: Buffer.from('partial'), stderr: 'boom\n' });
    const parts = await readyRuntime(runner);
    const logFile = join(logDir, 'one-shot-exit-3.log');
    const oneShot = parts.runtime.oneShot({
      name: 'asha-erase-1',
      image: 'asha-image-memory:abc',
      args: ['erase-user', '--channel', 'lab', '--user', 'ivy'],
      logFile,
      archive,
      timeoutMs: 60_000,
      maxStdoutBytes: 4096,
    });
    // The erase reads this code for its exit_nonzero (src/daemon/agents/index.ts): it is the container's own.
    expect(await oneShot.run()).toEqual({ kind: 'exited', code: 3, stdout: 'partial', overflow: false });
    // Created, restored and attached; its removal is the caller's (remove()), not the run's.
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [
          dockerCall(
            ...`create --pull never --name asha-erase-1 --network none --label asha.home=${HOME_ID} asha-image-memory:abc erase-user --channel lab --user ivy`.split(
              ' ',
            ),
          ),
          dockerCall('cp', '-a', '-', 'asha-erase-1:/'),
          dockerCall('start', '--attach', 'asha-erase-1'),
        ],
        entries: [],
        launched: [],
        attached: [],
      },
      [restoreStream(1), attachedStream(2, logFile)],
    ]);
    expect(await readFile(logFile, 'utf8')).toBe('boom\n');
  });

  it('a one-shot whose docker create times out fails naming the container, never its arguments, which can name a user (R15)', async () => {
    const runner = new FakeRunner().on(
      'docker create',
      new CommandTimedOut('docker', ['create', '--name', 'asha-erase-1', 'img', 'erase-user', '--user', 'ivy'], 60_000),
    );
    const parts = await readyRuntime(runner);
    const oneShot = parts.runtime.oneShot({
      name: 'asha-erase-1',
      image: 'img',
      args: ['erase-user', '--channel', 'lab', '--user', 'ivy'],
      logFile: join(logDir, 'x.log'),
      archive,
      timeoutMs: 60_000,
      maxStdoutBytes: 4096,
    });
    const error = await oneShot.run().catch((e: unknown) => e);
    // DockerTimedOut, with no cause: the runner's CommandTimedOut, whose message is the whole command line, is dropped.
    expect(wholeUnexported(error)).toEqual(dockerTimedOut('docker create asha-erase-1 did not finish within 60000 ms'));
    expect(JSON.stringify(serializeError(error))).not.toContain('ivy');
    // Created once, never retried, nothing after it.
    expect(recorded(parts)).toEqual({
      calls: [
        dockerCall(
          ...`create --pull never --name asha-erase-1 --network none --label asha.home=${HOME_ID} img erase-user --channel lab --user ivy`.split(
            ' ',
          ),
        ),
      ],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it("a one-shot's copy out, chunk by chunk, that its reader stops ends it, a success (its reader holds the reason), never the exit 137 of the killed copy", async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp -a', ok(''))
      .on('docker start', ok(''))
      .on('docker cp o:', { code: 0, stdout: Buffer.from('0123456789'), stderr: '' });
    runner.streamChunk = 4;
    const parts = await readyRuntime(runner);
    const oneShot = parts.runtime.oneShot({ ...ONE_SHOT, logFile: join(logDir, 'o.log') });
    expect(await oneShot.run()).toEqual({ kind: 'exited', code: 0, stdout: '', overflow: false });
    const read: string[] = [];
    expect(
      await oneShot.copyOut('/memory', (c) => {
        read.push(c.toString());
        return Promise.resolve('stop');
      }),
    ).toEqual({ ok: true });
    expect(read).toEqual(['0123']);
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [...ONE_SHOT_O, startO(1_000), dockerCall('cp', 'o:/memory', '-')],
        entries: [],
        launched: [],
        attached: [],
      },
      [restoreStream(1), attachedStream(2, join(logDir, 'o.log')), copyOutStream(3)],
    ]);
  });

  it("keeps a one-shot's output of exactly maxStdoutBytes whole, with no overflow, in one chunk or many; one byte more, in chunks across the cap, keeps the first maxStdoutBytes and overflows", async () => {
    const spec = {
      name: 'o',
      image: 'i',
      args: [],
      logFile: join(logDir, 'o.log'),
      archive,
      timeoutMs: 60_000,
      maxStdoutBytes: 4096,
    };
    // Each output ends in a byte of its own, so whether its end was kept shows.
    const exact = `${'x'.repeat(4095)}y`;
    const over = `${'x'.repeat(4096)}y`;
    for (const [label, output, chunk, kept, overflow] of [
      ['4096 bytes in one chunk', exact, 64 * 1024, exact, false],
      ['4096 bytes in chunks of 1000', exact, 1000, exact, false],
      ['4097 bytes in chunks of 1000', over, 1000, 'x'.repeat(4096), true],
    ] as const) {
      const runner = new FakeRunner()
        .on('docker create', ok(''))
        .on('docker cp', ok(''))
        .on('docker start', { code: 0, stdout: Buffer.from(output), stderr: '' });
      runner.streamChunk = chunk;
      const parts = await readyRuntime(runner);
      expect(await parts.runtime.oneShot(spec).run(), label).toEqual({
        kind: 'exited',
        code: 0,
        stdout: kept,
        overflow,
      });
      expect([recorded(parts), streams(runner)], label).toEqual([
        {
          calls: [...ONE_SHOT_O, startO(60_000)],
          entries: [],
          launched: [],
          attached: [],
        },
        [restoreStream(1), attachedStream(2, spec.logFile)],
      ]);
    }
  });

  it("keeps at most maxStdoutBytes of a one-shot's output, saying it overflowed; kills and removes it at its bound", async () => {
    const big = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp', ok(''))
      .on('docker start', { code: 0, stdout: Buffer.alloc(4097, 'x'), stderr: '' });
    const bigParts = await readyRuntime(big);
    const spec = {
      name: 'o',
      image: 'i',
      args: [],
      logFile: join(logDir, 'o.log'),
      archive,
      timeoutMs: 60_000,
      maxStdoutBytes: 4096,
    };
    expect(await bigParts.runtime.oneShot(spec).run()).toEqual({
      kind: 'exited',
      code: 0,
      stdout: 'x'.repeat(4096),
      overflow: true,
    });
    expect([recorded(bigParts), streams(big)]).toEqual([
      {
        calls: [...ONE_SHOT_O, startO(60_000)],
        entries: [],
        launched: [],
        attached: [],
      },
      [restoreStream(1), attachedStream(2, spec.logFile)],
    ]);
    const slow = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp', ok(''))
      .on('docker start', new CommandTimedOut('docker', ['start'], 60_000))
      .on('docker rm', ok('o\n'));
    const slowParts = await readyRuntime(slow);
    expect(await slowParts.runtime.oneShot(spec).run()).toEqual({ kind: 'timeout' });
    // Removed, never only stopped: `docker stop` does nothing to a container its killed client's start has not yet
    // reached, and Docker refuses to start a container being removed or gone (R1-DESIGN-006).
    expect(slow.lines()).toEqual([
      `docker create --pull never --name o --network none --label asha.home=${HOME_ID} i`,
      'docker cp -a - o:/',
      'docker start --attach o',
      'docker rm --force o',
    ]);
    expect([recorded(slowParts), streams(slow)]).toEqual([
      {
        calls: [...ONE_SHOT_O, startO(60_000), REMOVE_O],
        entries: [],
        launched: [],
        attached: [],
      },
      [restoreStream(1), attachedStream(2, spec.logFile)],
    ]);
  });

  it("a copy out aborted by its caller's signal rejects with the signal's reason, reading nothing: the caller's own bound, never data", async () => {
    const runner = new FakeRunner().on('docker cp', { code: 0, stdout: Buffer.from('TAR'), stderr: '' });
    const parts = await readyRuntime(runner);
    const reason = new Error('the checkpoint passed its bound');
    const signal = abortedWith(reason);
    const seen: Buffer[] = [];
    const error = await parts.runtime
      .copyOut(
        'asha-x',
        '/memory',
        (chunk) => {
          seen.push(chunk);
          return Promise.resolve('more');
        },
        signal,
      )
      .catch((e: unknown) => e);
    expect(error).toBe(reason);
    expect(seen).toEqual([]);
    // The one copy, within the usual 60 s on colima's socket, its reader and the caller's signal its only other options.
    expect([recorded(parts), streams(runner)]).toEqual([
      { calls: [dockerCall('cp', 'asha-x:/memory', '-')], entries: [], launched: [], attached: [] },
      [{ index: 0, stdin: undefined, onStdout: 'function', stderrFile: undefined, onStderr: 'undefined', signal }],
    ]);
    expect(present(runner.streamOptions.get(0), 'runner.streamOptions.get(0)').signal).toBe(signal);
  });

  const ONE_SHOT = { name: 'o', image: 'i', args: [], archive, timeoutMs: 1_000, maxStdoutBytes: 64 };

  it('a one-shot whose restore fails throws naming the copy, and starts nothing', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp -a', fail(1, 'Error: no space left on device\n'));
    const parts = await readyRuntime(runner);
    const error = await parts.runtime
      .oneShot({ ...ONE_SHOT, logFile: join(logDir, 'o.log') })
      .run()
      .catch((e: unknown) => e);
    expect(whole(error)).toEqual(
      runtimeError('docker cp of the saved state into o:/ failed:\nError: no space left on device'),
    );
    expect([recorded(parts), streams(runner)]).toEqual([
      { calls: ONE_SHOT_O, entries: [], launched: [], attached: [] },
      [restoreStream(1)],
    ]);
  });

  it("a one-shot whose docker create fails for another reason than a removed tag throws ContainerRuntimeError naming the container and Docker's output, and runs nothing more", async () => {
    const runner = new FakeRunner().on('docker create', fail(125, 'Conflict'));
    const parts = await readyRuntime(runner);
    expect(await rejection(parts.runtime.oneShot({ ...ONE_SHOT, logFile: join(logDir, 'o.log') }).run())).toEqual(
      runtimeError('docker create o failed:\n\nConflict'),
    );
    expect(recorded(parts)).toEqual({ calls: ONE_SHOT_O.slice(0, 1), entries: [], launched: [], attached: [] });
  });

  it('a one-shot killed at its bound whose docker rm --force fails throws naming the removal; one already gone is the timeout', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp', ok(''))
      .on('docker start', new CommandTimedOut('docker', ['start', '--attach', 'o'], 1_000))
      .on(
        'docker rm',
        fail(1, 'Error response from daemon: permission denied\n'),
        fail(1, 'Error response from daemon: No such container: o\n'),
      );
    const parts = await readyRuntime(runner);
    const spec = { ...ONE_SHOT, logFile: join(logDir, 'o.log') };
    const error = await parts.runtime
      .oneShot(spec)
      .run()
      .catch((e: unknown) => e);
    expect(whole(error)).toEqual(
      runtimeError('docker rm --force o failed: Error response from daemon: permission denied'),
    );
    expect(await parts.runtime.oneShot(spec).run()).toEqual({ kind: 'timeout' });
    // Each run created, restored, attached for its own bound, and killed within the usual command bound.
    expect(recorded(parts)).toEqual({
      calls: [...ONE_SHOT_O, startO(1_000), REMOVE_O, ...ONE_SHOT_O, startO(1_000), REMOVE_O],
      entries: [],
      launched: [],
      attached: [],
    });
    // Each restore streams the whole archive; each attached run's standard error goes only to its log file.
    expect(streams(runner)).toEqual([
      restoreStream(1),
      attachedStream(2, spec.logFile),
      restoreStream(5),
      attachedStream(6, spec.logFile),
    ]);
  });

  it('a one-shot past its bound whose log file also failed is the timeout all the same, removed, its log failure logged container.log_failed; one that exited with its log failed throws it (R2-DESIGN-039)', async () => {
    const logFile = join(logDir, 'o.log');
    const disk = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    const timedOut = new LogWriteFailed(
      logFile,
      new CommandTimedOut('docker', ['start', '--attach', 'o'], 1_000),
      disk,
    );
    const exited = new LogWriteFailed(logFile, 'docker exited with code 3', disk);
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker cp', ok(''))
      .on('docker start', timedOut, exited)
      .on('docker rm', ok('o\n'));
    const parts = await readyRuntime(runner);
    const spec = { ...ONE_SHOT, logFile };
    expect(await parts.runtime.oneShot(spec).run()).toEqual({ kind: 'timeout' });
    expect(
      await parts.runtime
        .oneShot(spec)
        .run()
        .catch((e: unknown) => e),
    ).toBe(exited);
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [...ONE_SHOT_O, startO(1_000), REMOVE_O, ...ONE_SHOT_O, startO(1_000)],
        entries: [
          { level: 'error', event: 'container.log_failed', fields: { container: 'o', logFile, error: timedOut } },
        ],
        launched: [],
        attached: [],
      },
      [restoreStream(1), attachedStream(2, logFile), restoreStream(5), attachedStream(6, logFile)],
    ]);
  });

  it("a one-shot's removal tolerates only a container already gone", async () => {
    const runner = new FakeRunner().on(
      'docker rm',
      fail(1, 'Error response from daemon: No such container: o\n'),
      fail(1, 'Error response from daemon: permission denied\n'),
    );
    const parts = await readyRuntime(runner);
    const oneShot = parts.runtime.oneShot({ ...ONE_SHOT, logFile: join(logDir, 'o.log') });
    await expect(oneShot.remove()).resolves.toBeUndefined();
    const error = await oneShot.remove().catch((e: unknown) => e);
    expect(whole(error)).toEqual(
      runtimeError('docker rm --force o failed: Error response from daemon: permission denied'),
    );
    expect(recorded(parts)).toEqual({ calls: [REMOVE_O, REMOVE_O], entries: [], launched: [], attached: [] });
  });

  it("the reclaim script lists the home's containers by its network and by its label, a failed listing failing it", () => {
    expect(reclaimScript(HOME_ID)).toContain(
      `  by_net=$(docker ps --all --quiet --filter network=asha-${HOME_ID}) || return 1\n  by_label=$(docker ps --all --quiet --filter label=asha.home=${HOME_ID}) || return 1\n  printf '%s\\n' $by_net $by_label | sort -u\n}\ncontainers=$(home_containers)\n`,
    );
  });
});

describe('ColimaRuntime.reclaim', () => {
  freezeDate();
  const RECLAIM_SSH = call('colima', SSH.split(' ').slice(1), { timeoutMs: 30_000, stdin: reclaimScript(HOME_ID) });

  it('does nothing when colima is not installed, or its profile is not running', async () => {
    const missing = new FakeRunner().on('colima status', 'not-found');
    const a = setup(missing);
    await expect(a.runtime.reclaim()).resolves.toEqual({
      rules: 0,
      containers: 0,
      network: false,
      volumes: 0,
      networks: 0,
    });
    expect(recorded(a)).toEqual({
      calls: [COLIMA_STATUS],
      entries: [
        {
          level: 'info',
          event: 'isolation.reclaim_skipped',
          fields: { homeId: HOME_ID, reason: 'colima is not installed' },
        },
      ],
      launched: [],
      attached: [],
    });

    const stopped = new FakeRunner().on('colima status', fail(1, 'colima is not running'));
    const b = setup(stopped);
    await expect(b.runtime.reclaim()).resolves.toEqual({
      rules: 0,
      containers: 0,
      network: false,
      volumes: 0,
      networks: 0,
    });
    expect(recorded(b)).toEqual({
      calls: [COLIMA_STATUS],
      entries: [
        {
          level: 'info',
          event: 'isolation.reclaim_skipped',
          fields: { homeId: HOME_ID, reason: 'colima profile default is not running' },
        },
      ],
      launched: [],
      attached: [],
    });
  });

  it("removes the home's rules, containers and network in one colima ssh, and the next launch recreates the network", async () => {
    const runner = new FakeRunner().on(
      'colima ssh',
      INSTALLED,
      ok('asha-isolation: reclaimed rules=2 containers=1 network=1 volumes=0 networks=0\n'),
      INSTALLED,
    );
    const parts = await readyRuntime(runner);

    expect(await parts.runtime.reclaim()).toEqual({ rules: 2, containers: 1, network: true, volumes: 0, networks: 0 });

    expect(recorded(parts)).toEqual({
      calls: [COLIMA_STATUS, RECLAIM_SSH],
      entries: [
        {
          level: 'info',
          event: 'isolation.reclaimed',
          fields: { homeId: HOME_ID, rules: 2, containers: 1, network: true, volumes: 0, networks: 0 },
        },
      ],
      launched: [],
      attached: [],
    });
    runner.calls.length = 0;
    parts.logger.entries.length = 0;
    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('ready');
    // A first confinement again: the sweep, the network created anew, and the rules installed.
    expect(recorded(parts)).toEqual({
      calls: [...STATUS_CALLS, ...FIRST_CONFINE_CALLS],
      entries: [colimaReady(false), NETWORK_CREATED, isolationReady(0)],
      launched: [],
      attached: [],
    });
  });

  it('fails with ContainerIsolationFailed when the reclaim script fails', async () => {
    const runner = new FakeRunner()
      .on('colima status', ok(STATUS))
      .on('colima ssh', fail(4, 'asha-isolation: lock: /run/asha-iptables.lock not free within 20 s\n'));
    const parts = setup(runner);
    const error = await parts.runtime.reclaim().catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message:
        'container isolation failed: reclaim: lock: /run/asha-iptables.lock not free within 20 s\nasha-isolation: lock: /run/asha-iptables.lock not free within 20 s',
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'reclaim' },
    });
    expect(recorded(parts)).toEqual({ calls: [COLIMA_STATUS, RECLAIM_SSH], entries: [], launched: [], attached: [] });
  });

  it('fails with ContainerIsolationFailed when the reclaim script exits 0 without reporting its result, logging no reclaim', async () => {
    const runner = new FakeRunner().on('colima status', ok(STATUS)).on('colima ssh', ok('something else\n'));
    const parts = setup(runner);
    const error = await parts.runtime.reclaim().catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message: 'container isolation failed: reclaim: the script did not report its result:\nsomething else',
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'reclaim' },
    });
    // Its status, then the one reclaim script on stdin bounded at 30 s; no reclaim logged.
    expect(recorded(parts)).toEqual({ calls: [COLIMA_STATUS, RECLAIM_SSH], entries: [], launched: [], attached: [] });
  });
});

describe("ColimaRuntime.reclaimIfRunning: the shared VM's one sweep, only of a VM listed Running (asha-vm R11; A17)", () => {
  freezeDate();
  // The shared VM's reclaim removes the containers carrying the home's label alone, never others on its network.
  const RECLAIM_SSH = call('colima', SSH.split(' ').slice(1), {
    timeoutMs: 30_000,
    stdin: reclaimScript(HOME_ID, 'label'),
  });

  it("the shared VM's reclaim script lists containers by the home's label alone, never by the home network", () => {
    const shared = reclaimScript(HOME_ID, 'label');
    expect(shared).toContain(removeHomeContainers(HOME_ID, 20, 'label'));
    expect(shared).toContain(`  by_label=$(docker ps --all --quiet --filter label=asha.home=${HOME_ID}) || return 1\n`);
    expect(shared).not.toContain('--filter network=');
    expect(reclaimScript(HOME_ID)).toContain(`docker ps --all --quiet --filter network=asha-${HOME_ID}`);
  });

  it('a listing that fails rejects with its error, and nothing else is run', async () => {
    const runner = new FakeRunner().on('colima list', fail(1, 'error retrieving instances: exit status 1'));
    const parts = setup(runner);
    expect(await rejection(parts.runtime.reclaimIfRunning())).toEqual(
      runtimeError('colima list --json failed:\n\nerror retrieving instances: exit status 1'),
    );
    expect(recorded(parts)).toEqual({ calls: [COLIMA_LIST], entries: [], launched: [], attached: [] });
  });

  it.each([
    ['Stopped', listedAs('Stopped')],
    ['not listed', listedAs('Running', 'asha')],
  ])('a VM %s: undefined, and only the listing is run', async (_, listing) => {
    const runner = new FakeRunner().on('colima list', ok(listing));
    const parts = setup(runner);
    await expect(parts.runtime.reclaimIfRunning()).resolves.toBeUndefined();
    expect(recorded(parts)).toEqual({ calls: [COLIMA_LIST], entries: [], launched: [], attached: [] });
  });

  it('listed Running but its status then fails: rejects ContainerIsolationFailed, never a reclaim of nothing, and runs no ssh', async () => {
    const runner = new FakeRunner()
      .on('colima list', ok(listedAs('Running')))
      .on('colima status', fail(1, 'FATA[0000] user: unknown userid 501'));
    const parts = setup(runner);
    expect(await rejection(parts.runtime.reclaimIfRunning())).toEqual({
      type: ContainerIsolationFailed,
      message:
        'container isolation failed: reclaim: colima listed profile default Running, but its status failed:\n\nFATA[0000] user: unknown userid 501',
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'reclaim' },
    });
    expect(recorded(parts)).toEqual({ calls: [COLIMA_LIST, COLIMA_STATUS], entries: [], launched: [], attached: [] });
  });

  it("listed Running and its status read: the home's reclaim, its five counts", async () => {
    const runner = new FakeRunner()
      .on('colima list', ok(listedAs('Running')))
      .on('colima status', ok(STATUS))
      .on('colima ssh', ok('asha-isolation: reclaimed rules=2 containers=1 network=1 volumes=3 networks=0\n'));
    const parts = setup(runner);
    const counts = { rules: 2, containers: 1, network: true, volumes: 3, networks: 0 };
    await expect(parts.runtime.reclaimIfRunning()).resolves.toEqual(counts);
    expect(recorded(parts)).toEqual({
      calls: [COLIMA_LIST, COLIMA_STATUS, RECLAIM_SSH],
      entries: [{ level: 'info', event: 'isolation.reclaimed', fields: { homeId: HOME_ID, ...counts } }],
      launched: [],
      attached: [],
    });
  });
});

describe("the reclaim's removal of a dead daemon's containers, run in bash against a scripted docker", () => {
  /**
   * The fake `docker`: a shell function the script calls in place of docker(1), as its clock's date and sleep are, so a
   * call costs no new bash process (R2-LAT-001: one per call made the bound's test, of some 24 calls, take 375–559 ms); it lists with the read builtin,
   * not cat(1), for the same reason.
   * Each run gives it its own state folder, FAKE_DOCKER_STATE, and its answers through the environment: `ps` lists the
   * ids in its `present` file (each network listing counted; after FAKE_VANISH_AFTER of them the list empties, as a
   * removal Docker had in progress finishes; from network listing FAKE_PS_FAILS_FROM on, when above 0, every `ps`
   * fails 1), and `rm --force` answers as FAKE_RM_MODE says. Any other command fails 2. Every docker call the script
   * makes is in a command substitution, a subshell, so the function's `return` ends that call alone, as an exit would.
   */
  const FAKE_DOCKER = `docker() {
  local n c mode code
  echo "docker $*" >> $S/calls
  if [ "$1" = ps ]; then
    read -r n < $S/polls
    case "$*" in *network=*) n=$(( n + 1 )); echo $n > $S/polls ;; esac
    if [ $n -ge $FAKE_PS_FAILS_FROM ] && [ $FAKE_PS_FAILS_FROM -gt 0 ]; then
      echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' >&2; return 1
    fi
    case "$*" in *network=*)
      if [ $n -gt $FAKE_VANISH_AFTER ]; then : > $S/present; fi
      while IFS= read -r c || [ -n "$c" ]; do echo "$c"; done < $S/present; echo ;; esac
    return 0
  fi
  if [ "$1" = rm ]; then
    shift 2
    code=0
    for c in "$@"; do
      mode="$FAKE_RM_MODE"
      if [ "$mode" = mixed ]; then if [ "$c" = aaa ]; then mode=ok; else mode=progress; fi; fi
      if [ "$mode" = mixedbad ]; then if [ "$c" = aaa ]; then mode=other; else mode=progress; fi; fi
      case "$mode" in
        ok) grep -v "^$c$" $S/present > $S/p2 || true; mv $S/p2 $S/present; echo "$c" ;;
        progress) echo "Error response from daemon: removal of container $c is already in progress" >&2; code=1 ;;
        gone) echo "Error response from daemon: No such container: $c" >&2; code=1 ;;
        other) echo "Error response from daemon: permission denied for $c" >&2; code=1 ;;
      esac
    done
    return $code
  fi
  return 2
}
`;

  /**
   * Runs removeHomeContainers in bash against the fake `docker` function, in a state folder of its own. Its clock is
   * the test's: `date +%s` reads 1000 s plus the tenths the fake `sleep 0.2` has added, so the deadline is decided by
   * the count of polls, never by the host's clock (R1-REL-001). Returns the run's exit status and output, and every
   * docker, date and sleep call it made, in order.
   */
  async function run(props: {
    present: string[];
    rmMode: 'ok' | 'progress' | 'gone' | 'other' | 'mixed' | 'mixedbad';
    vanishAfter: number;
    waitS?: number;
    /** From this network-filter `ps` call on (1 = the first), every `ps` exits 1: Docker no longer answers. */
    psFailsFrom?: number;
  }) {
    const dir = await mkdtemp(join(tmpdir(), 'asha-fake-docker-state-'));
    await writeFile(join(dir, 'present'), props.present.join('\n'));
    // A line each, as the read builtin reads them.
    await writeFile(join(dir, 'polls'), '0\n');
    await writeFile(join(dir, 'tenths'), '0\n');
    await writeFile(join(dir, 'calls'), '');
    // The script's clock, as shell functions it calls in place of date(1) and sleep(1): each answers only the call
    // removeHomeContainers makes, and fails loudly on any other. Each reads the clock with the read builtin: no process.
    const clock = `S=$FAKE_DOCKER_STATE
date() {
  if [ "$*" != +%s ]; then echo "fake date: not scripted: $*" >&2; return 99; fi
  echo "date $*" >> $S/calls
  local tenths
  read -r tenths < $S/tenths
  echo $(( 1000 + tenths / 10 ))
}
sleep() {
  if [ "$*" != 0.2 ]; then echo "fake sleep: not scripted: $*" >&2; return 99; fi
  echo "sleep $*" >> $S/calls
  local tenths
  read -r tenths < $S/tenths
  echo $(( tenths + 2 )) > $S/tenths
}
${FAKE_DOCKER}`;
    const script = `${clock}set -eu\n${removeHomeContainers(HOME_ID, props.waitS ?? 3)}echo "containers=$containers"\n`;
    // --norc: Node gives bash a socket for stdin, which bash takes for a remote shell's and so runs ~/.bashrc even
    // for -c; on GitHub's runner that file runs brew, which wrote to stderr without $HOME (2026-10-18).
    const r = spawnSync('bash', ['--norc', '-c', script], {
      env: {
        PATH: '/usr/bin:/bin',
        FAKE_DOCKER_STATE: dir,
        FAKE_RM_MODE: props.rmMode,
        FAKE_VANISH_AFTER: String(props.vanishAfter),
        FAKE_PS_FAILS_FROM: String(props.psFailsFrom ?? 0),
      },
      encoding: 'utf8',
      timeout: 20_000,
    });
    const calls = (await readFile(join(dir, 'calls'), 'utf8')).split('\n').filter((line) => line !== '');
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, calls };
  }
  /** One listing of this home's containers: those on its network, then those carrying its label. */
  const PS = [
    `docker ps --all --quiet --filter network=asha-${HOME_ID}`,
    `docker ps --all --quiet --filter label=asha.home=${HOME_ID}`,
  ];
  /** One turn of the wait: a listing that still finds a container, the clock read, and 0.2 s slept. */
  const WAITED = [...PS, 'date +%s', 'sleep 0.2'];

  it('removes every listed container in one docker rm naming them all (extension-modules P7: one call per container cost 16 × ~40 ms)', async () => {
    expect(await run({ present: ['aaa', 'bbb'], rmMode: 'ok', vanishAfter: 99 })).toEqual({
      code: 0,
      stdout: 'containers=aaa\nbbb\n',
      stderr: '',
      calls: [...PS, 'docker rm --force aaa bbb', 'date +%s', ...PS],
    });
  });

  it('tolerates one container already being removed beside one removed now, and fails on any other answer among them', async () => {
    expect(await run({ present: ['aaa', 'bbb'], rmMode: 'mixed', vanishAfter: 2 })).toEqual({
      code: 0,
      stdout: 'containers=aaa\nbbb\n',
      stderr: '',
      // bbb is still listed once after the removal, then gone.
      calls: [...PS, 'docker rm --force aaa bbb', 'date +%s', ...WAITED, ...PS],
    });
    // A failure beside a tolerated answer still fails the reclaim, naming only the failure, and waits for nothing.
    expect(await run({ present: ['aaa', 'bbb'], rmMode: 'mixedbad', vanishAfter: 99 })).toEqual({
      code: 1,
      stdout: '',
      stderr: 'Error response from daemon: permission denied for aaa\n',
      calls: [...PS, 'docker rm --force aaa bbb'],
    });
  });

  it('tolerates a removal already in progress, and waits until it is done', async () => {
    expect(await run({ present: ['aaa'], rmMode: 'progress', vanishAfter: 2 })).toEqual({
      code: 0,
      stdout: 'containers=aaa\n',
      stderr: '',
      calls: [...PS, 'docker rm --force aaa', 'date +%s', ...WAITED, ...PS],
    });
  });

  it('tolerates a container already gone', async () => {
    expect(await run({ present: ['aaa'], rmMode: 'gone', vanishAfter: 1 })).toEqual({
      code: 0,
      stdout: 'containers=aaa\n',
      stderr: '',
      calls: [...PS, 'docker rm --force aaa', 'date +%s', ...PS],
    });
  });

  it('fails on any other docker rm failure, naming it', async () => {
    expect(await run({ present: ['aaa'], rmMode: 'other', vanishAfter: 99 })).toEqual({
      code: 1,
      stdout: '',
      stderr: 'Error response from daemon: permission denied for aaa\n',
      calls: [...PS, 'docker rm --force aaa'],
    });
  });

  it('fails when a removal in progress does not finish within its bound', async () => {
    // A 2 s bound is ten turns of 0.2 s: the eleventh reads the deadline's second and fails.
    expect(await run({ present: ['aaa'], rmMode: 'progress', vanishAfter: 99, waitS: 2 })).toEqual({
      code: 1,
      stdout: '',
      stderr: "reclaim: this home's containers still present 2 s after their removal\n",
      calls: [
        ...PS,
        'docker rm --force aaa',
        'date +%s',
        ...Array.from({ length: 10 }, () => WAITED).flat(),
        ...PS,
        'date +%s',
      ],
    });
  });

  it('a container listing that fails fails the removal, never read as none: removing nothing (PRINCIPLES §11; R1-DESIGN-002)', async () => {
    // set -e takes the failed assignment's status, 1.
    expect(await run({ present: ['aaa'], rmMode: 'ok', vanishAfter: 99, psFailsFrom: 1 })).toEqual({
      code: 1,
      stdout: '',
      stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n',
      calls: [PS[0]],
    });
  });

  it('a listing that fails while waiting for the containers to go fails the removal, not read as gone (R1-DESIGN-002)', async () => {
    expect(await run({ present: ['aaa'], rmMode: 'progress', vanishAfter: 99, psFailsFrom: 2 })).toEqual({
      code: 1,
      stdout: '',
      stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n',
      calls: [...PS, 'docker rm --force aaa', 'date +%s', PS[0]],
    });
  });

  it("the reclaim script runs exactly this removal, waiting up to 20 s, inside the reclaim's own 30 s bound", () => {
    expect(reclaimScript(HOME_ID)).toContain(removeHomeContainers(HOME_ID, 20));
    expect(reclaimScript(HOME_ID)).toContain('deadline=$(( $(date +%s) + 20 ))\n');
    expect(reclaimScript(HOME_ID)).toContain(
      `if [ "$(date +%s)" -ge "$deadline" ]; then echo "reclaim: this home's containers still present 20 s after their removal" >&2; exit 1; fi`,
    );
  });
});

describe('the rule scripts', () => {
  const install = installScript(HOME_ID, PORT);
  const reclaim = reclaimScript(HOME_ID);
  /** Every interface an iptables rule in the script matches. */
  const interfaces = (script: string) => [...script.matchAll(/-i (\S+)/g)].map((m) => m[1]);
  /** How every rule script begins: strict, then the lock that serializes the daemons of every home, waited 20 s. */
  const LOCKED = `set -eu
exec 9>/run/asha-iptables.lock
flock -w 20 9 || { echo "asha-isolation: lock: /run/asha-iptables.lock not free within 20 s" >&2; exit 4; }
`;

  it.each([
    ['the reclaim', reclaim],
    ["the egress bridge's install", egressRulesScript(HOME_ID, `ashae${HOME_ID}`, 'install')],
    ["the egress bridge's verify", egressRulesScript(HOME_ID, `ashae${HOME_ID}`, 'verify')],
  ])(
    '%s takes the iptables lock before anything else it runs, so daemons of different homes never interleave',
    (_, script) => {
      expect(script.slice(0, LOCKED.length)).toBe(LOCKED);
      // Taken once, and never let go before the script ends.
      expect(script.split('exec 9>')).toHaveLength(2);
    },
  );

  it("installs exactly this home's allow, tagged, above the shared rejects, in one iptables-restore under the lock", () => {
    // The lock before the restore and every other command but the mount check.
    expect(install.indexOf('exec 9>/run/asha-iptables.lock')).toBeLessThan(install.indexOf('iptables-restore'));
    expect(install.indexOf('exec 9>/run/asha-iptables.lock')).toBeLessThan(install.indexOf('hosts_addr='));
    expect(install).toContain(
      `echo '-I ASHA-AGENTS 1 -i asha${HOME_ID} -d 192.168.5.2/32 -p tcp --dport ${String(PORT)} -m comment --comment asha:${HOME_ID} -j RETURN'`,
    );
    expect(install).toContain(
      'iptables -w -A ASHA-AGENTS -i asha+ -d 192.168.5.2/32 -p tcp -j REJECT --reject-with tcp-reset',
    );
    expect(install).toContain('iptables -w -A ASHA-AGENTS -i asha+ -d 192.168.5.2/32 -j REJECT');
    expect(install).toContain("echo '-I DOCKER-USER 1 -i asha+ -j ASHA-AGENTS'");
    expect(install).toContain("echo '-I INPUT 1 -i asha+ -j ASHA-AGENTS'");
    expect(install).toContain(
      `echo '-I ASHA-AGENTS 1 -i asha${HOME_ID} -m comment --comment asha:${HOME_ID} -j REJECT'`,
    );
    expect(install.match(/iptables-restore/g)).toEqual(['iptables-restore']);
    expect(install).toContain('iptables-restore --noflush');
    expect(install).toContain('if [ "$hosts_addr" != "192.168.5.2" ]');
  });

  it('matches no interface outside asha+, and never flushes, deletes or re-polices a chain', () => {
    for (const script of [install, reclaim]) {
      expect(new Set(interfaces(script))).toEqual(new Set(script === install ? ['asha+', `asha${HOME_ID}`] : []));
      expect(script).not.toMatch(/ -[FXPZ] /);
      expect(script).not.toMatch(/iptables(-restore)? [^|\n]*--flush/);
    }
  });

  it("deletes only rules tagged with this home's id", () => {
    for (const script of [install, reclaim]) {
      // The install touches only the agent rules (on asha<homeId>); the reclaim removes every rule of the home, the
      // egress bridge's (ashae<homeId>, extension-modules R6 (d)) among them.
      expect(script).toContain(
        script === install
          ? `awk -v t='--comment "asha:${HOME_ID}"' 'index($0, "-A ASHA-AGENTS ") == 1 && index($0, t) > 0 && index($0, " -i asha${HOME_ID} ") > 0'`
          : `awk -v t='--comment "asha:${HOME_ID}"' 'index($0, "-A ASHA-AGENTS ") == 1 && index($0, t) > 0'`,
      );
      // The only deletions: this home's tagged lines, and (install only) extra copies of the jumps.
      const deletions = script.split('\n').filter((line) => line.includes('-D '));
      expect(
        deletions.every(
          (line) =>
            line.includes(`sed 's/^-A /-D /'`) ||
            line.includes("echo '-D DOCKER-USER -i asha+ -j ASHA-AGENTS'") ||
            line.includes("echo '-D INPUT -i asha+ -j ASHA-AGENTS'"),
        ),
      ).toBe(true);
    }
    expect(reclaim).not.toContain('DOCKER-USER');
    expect(reclaim).not.toMatch(/-N |-I |-A ASHA-AGENTS -i/);
    expect(reclaim).toContain(`docker network rm asha-${HOME_ID}`);
    expect(reclaim).toContain(`docker ps --all --quiet --filter network=asha-${HOME_ID}`);
  });
});

describe('installScript, run against a fake iptables (agent-tools R14, A11)', () => {
  // The fakes' first runs, macOS's assessment of each new executable, here rather than in a test's 5 s.
  beforeAll(warmFakeCommands, 60_000);

  const ALLOW = `-i asha${HOME_ID} -d 192.168.5.2/32 -p tcp --dport ${String(PORT)} -m comment --comment asha:${HOME_ID} -j RETURN`;
  const REJECT = `-i asha${HOME_ID} -m comment --comment asha:${HOME_ID} -j REJECT`;
  const SHARED = [
    '-i asha+ -d 192.168.5.2/32 -p tcp -j REJECT --reject-with tcp-reset',
    '-i asha+ -d 192.168.5.2/32 -j REJECT',
  ];
  const OTHER = '-i asha99999999 -d 192.168.5.2/32 -p tcp --dport 40000 -m comment --comment asha:99999999 -j RETURN';
  const JUMP = '-i asha+ -j ASHA-AGENTS';
  /** The VM's whole filter table: every chain it has, each with its rules in order. */
  async function wholeTable(vm: FakeVm): Promise<Record<string, string[]>> {
    const table = await vm.table();
    return Object.fromEntries(
      table.chains.map((chain) => [chain, table.rules.filter((rule) => rule.chain === chain).map((rule) => rule.spec)]),
    );
  }
  /** Docker's own chains as DOCKER_TABLE holds them, untouched, beside the jumps and ASHA-AGENTS as given. */
  const confinedTable = (input: string[], ashaAgents: string[], dockerUser: string[] = [JUMP]) => ({
    INPUT: input,
    FORWARD: ['-j DOCKER-USER', '-j DOCKER-FORWARD'],
    OUTPUT: [],
    DOCKER: [],
    'DOCKER-USER': dockerUser,
    'DOCKER-FORWARD': [],
    'ASHA-AGENTS': ashaAgents,
  });
  /** A VM confined before, its INPUT and DOCKER-USER chains as given: DOCKER_TABLE's chains, ASHA-AGENTS whole. */
  const confinedBefore = (input: string[], dockerUser: string[]) => ({
    chains: [...DOCKER_TABLE.chains, 'ASHA-AGENTS'],
    rules: [
      ...input.map((spec) => ({ chain: 'INPUT', spec })),
      ...DOCKER_TABLE.rules,
      ...dockerUser.map((spec) => ({ chain: 'DOCKER-USER', spec })),
      ...[ALLOW, REJECT, ...SHARED].map((spec) => ({ chain: 'ASHA-AGENTS', spec })),
    ],
  });
  /** Another rule of the chain, an operator's own, that the script must keep in place. */
  const OPERATOR = '-i eth9 -j DROP';

  it('on a fresh VM installs the jumps as rule 1 of DOCKER-USER and INPUT, and the allow then the reject of everything else from the bridge', async () => {
    const vm = await FakeVm.create(DOCKER_TABLE);

    const first = await vm.run(installScript(HOME_ID, PORT));

    expect([first.code, first.stdout]).toEqual([
      0,
      `${BOOT_LINE}asha-isolation: ready jump_fixed=1 input_jump_fixed=1 home_rules_replaced=1\n`,
    ]);
    // Its stderr holds only the answers of `iptables -C` for rules not yet there, as the real iptables prints them.
    expect(first.stderr.split('\n').filter((l) => l !== '' && !l.startsWith('iptables: Bad rule'))).toEqual([]);
    // The whole table: the jumps, the chain and its rules, and every other chain as Docker left it.
    expect(await wholeTable(vm)).toEqual(confinedTable([JUMP], [ALLOW, REJECT, ...SHARED]));

    // A second launch finds everything in place and changes nothing.
    const table = await vm.table();
    const second = await vm.run(installScript(HOME_ID, PORT));
    expect(second).toEqual({
      code: 0,
      stdout: `${BOOT_LINE}asha-isolation: ready jump_fixed=0 input_jump_fixed=0 home_rules_replaced=0\n`,
      stderr: '',
    });
    expect(await vm.table()).toEqual(table);
  });

  it("replaces a home's rules from before R14 (the allow alone) or out of order, and leaves another home's allow alone", async () => {
    for (const before of [[ALLOW], [REJECT, ALLOW]]) {
      const vm = await FakeVm.create({
        chains: [...DOCKER_TABLE.chains, 'ASHA-AGENTS'],
        rules: [
          { chain: 'INPUT', spec: '-i asha+ -j ASHA-AGENTS' },
          ...DOCKER_TABLE.rules,
          { chain: 'DOCKER-USER', spec: '-i asha+ -j ASHA-AGENTS' },
          { chain: 'ASHA-AGENTS', spec: OTHER },
          ...before.map((spec) => ({ chain: 'ASHA-AGENTS', spec })),
          ...SHARED.map((spec) => ({ chain: 'ASHA-AGENTS', spec })),
        ],
      });

      const run = await vm.run(installScript(HOME_ID, PORT));

      expect(run, before.join(' / ')).toEqual({
        code: 0,
        stdout: `${BOOT_LINE}asha-isolation: ready jump_fixed=0 input_jump_fixed=0 home_rules_replaced=1\n`,
        stderr: '',
      });
      expect(await wholeTable(vm), before.join(' / ')).toEqual(
        confinedTable([JUMP], [ALLOW, REJECT, OTHER, ...SHARED]),
      );
    }
  });

  // Each jump present but not rule 1, or present more than once: moved, so exactly one is left, at rule 1; every
  // other rule kept in its order; the home's rules, already right, left alone.
  it.each([
    [
      'an INPUT jump below another rule',
      confinedBefore([OPERATOR, JUMP], [JUMP]),
      'jump_fixed=0 input_jump_fixed=1',
      confinedTable([JUMP, OPERATOR], [ALLOW, REJECT, ...SHARED]),
    ],
    [
      'a DOCKER-USER jump below another rule',
      confinedBefore([JUMP], [OPERATOR, JUMP]),
      'jump_fixed=1 input_jump_fixed=0',
      confinedTable([JUMP], [ALLOW, REJECT, ...SHARED], [JUMP, OPERATOR]),
    ],
    [
      'each jump twice, one of them at rule 1',
      confinedBefore([JUMP, OPERATOR, JUMP], [JUMP, JUMP, OPERATOR]),
      'jump_fixed=1 input_jump_fixed=1',
      confinedTable([JUMP, OPERATOR], [ALLOW, REJECT, ...SHARED], [JUMP, OPERATOR]),
    ],
  ])('moves %s to rule 1, leaving exactly one', async (_case, before, fixed, table) => {
    const vm = await FakeVm.create(before);

    const run = await vm.run(installScript(HOME_ID, PORT));

    expect({ run, table: await wholeTable(vm) }).toEqual({
      run: { code: 0, stdout: `${BOOT_LINE}asha-isolation: ready ${fixed} home_rules_replaced=0\n`, stderr: '' },
      table,
    });
  });

  it('inserts the INPUT jump above an INPUT rule already there, on a VM with no jump yet', async () => {
    const vm = await FakeVm.create({
      ...DOCKER_TABLE,
      rules: [{ chain: 'INPUT', spec: '-i eth0 -j ACCEPT' }, ...DOCKER_TABLE.rules],
    });
    // The rest is put in place as on a fresh VM; its stderr holds only `iptables -C`'s answers for the two shared
    // rejects not yet there, as the real iptables prints them.
    const bad = 'iptables: Bad rule (does a matching rule exist in that chain?).\n';
    expect(await vm.run(installScript(HOME_ID, PORT))).toEqual({
      code: 0,
      stdout: `${BOOT_LINE}asha-isolation: ready jump_fixed=1 input_jump_fixed=1 home_rules_replaced=1\n`,
      stderr: bad + bad,
    });
    expect(await wholeTable(vm)).toEqual(confinedTable([JUMP, '-i eth0 -j ACCEPT'], [ALLOW, REJECT, ...SHARED]));
  });

  // R13: the confinement fails, changing nothing, unless host.lima.internal in the VM's /etc/hosts is 192.168.5.2.
  it.each([
    ['another address', '192.168.5.9', '"192.168.5.9"'],
    ['no address', '', '""'],
  ])(
    'fails its host check, exit 3, changing nothing, when /etc/hosts gives host.lima.internal %s (R13, A13)',
    async (_case, address, shown) => {
      const vm = await FakeVm.create(DOCKER_TABLE, address);

      const run = await vm.run(installScript(HOME_ID, PORT));

      expect({ run, table: await vm.table() }).toEqual({
        run: {
          code: 3,
          stdout: BOOT_LINE,
          // The script's own line, whole; the one part not literal is /etc/hosts as FakeVm redirects it (to the VM's
          // own hosts file, in a folder of its own).
          stderr: expect.stringMatching(
            new RegExp(
              `^asha-isolation: host check: host\\.lima\\.internal is ${shown.replaceAll('.', '\\.')} in the VM's /\\S+/asha-fake-vm-[^/]+/hosts, not 192\\.168\\.5\\.2\\n$`,
            ),
          ) as string,
        },
        table: DOCKER_TABLE,
      });
    },
  );

  /** `iptables -C`'s answer for a rule that is not there, as the real iptables prints it. */
  const BAD = 'iptables: Bad rule (does a matching rule exist in that chain?).\n';
  // Each run's stderr, whole (the runtime puts all of it in ContainerIsolationFailed's message): the two shared
  // rejects' `-C` answers on a fresh VM; then, for a rule the verify checks with `-C`, that check's own answer; then the
  // verify's one line. The INPUT jump is read off `iptables -S`, with no `-C`. The table is left as the change landed.
  it.each([
    [
      `-I ASHA-AGENTS 1 ${REJECT}`,
      `${BAD}${BAD}${BAD}asha-isolation: verify: the reject of everything else from asha${HOME_ID} is missing\n`,
      confinedTable([JUMP], [ALLOW, ...SHARED]),
    ],
    [
      '-I INPUT 1',
      `${BAD}${BAD}asha-isolation: verify: the jump is not rule 1 of INPUT (rule 1 is: )\n`,
      confinedTable([], [ALLOW, REJECT, ...SHARED]),
    ],
    [
      `-I ASHA-AGENTS 1 ${ALLOW}`,
      `${BAD}${BAD}${BAD}asha-isolation: verify: the allow for port ${String(PORT)} is missing\n`,
      confinedTable([JUMP], [REJECT, ...SHARED]),
    ],
    [
      '-I DOCKER-USER 1',
      `${BAD}${BAD}asha-isolation: verify: the jump is not rule 1 of DOCKER-USER (rule 1 is: )\n`,
      confinedTable([JUMP], [ALLOW, REJECT, ...SHARED], []),
    ],
  ])(
    'fails its verify step, exit 5, naming the rule, when the change %s does not land',
    async (drop, stderr, table) => {
      const vm = await FakeVm.create(DOCKER_TABLE);

      const run = await vm.run(installScript(HOME_ID, PORT), { drop });

      expect({ run, table: await wholeTable(vm) }).toEqual({ run: { code: 5, stdout: BOOT_LINE, stderr }, table });
    },
  );

  it("fails its verify step, exit 5, naming the order, when the out-of-order home rules' removal does not land", async () => {
    const vm = await FakeVm.create({
      chains: [...DOCKER_TABLE.chains, 'ASHA-AGENTS'],
      rules: [
        { chain: 'INPUT', spec: JUMP },
        ...DOCKER_TABLE.rules,
        { chain: 'DOCKER-USER', spec: JUMP },
        ...[REJECT, ALLOW, ...SHARED].map((spec) => ({ chain: 'ASHA-AGENTS', spec })),
      ],
    });

    const run = await vm.run(installScript(HOME_ID, PORT), { drop: '-D ASHA-AGENTS' });

    expect({ run, table: await wholeTable(vm) }).toEqual({
      run: {
        code: 5,
        stdout: BOOT_LINE,
        stderr:
          "asha-isolation: verify: this home's rules are not exactly the allow then the reject (they are: allow reject reject allow )\n",
      },
      // The new pair inserted above the old, which stayed.
      table: confinedTable([JUMP], [ALLOW, REJECT, REJECT, ALLOW, ...SHARED]),
    });
  });

  it('fails its verify step, exit 5, when a shared reject does not land', async () => {
    const vm = await FakeVm.create(DOCKER_TABLE);
    // The fake takes the second shared reject's append and adds nothing; every other call it applies.
    const run = await vm.run(installScript(HOME_ID, PORT), {
      ignore: `-A ASHA-AGENTS ${present(SHARED[1], 'the second shared reject')}`,
    });

    expect({ run, table: await wholeTable(vm) }).toEqual({
      run: {
        code: 5,
        stdout: BOOT_LINE,
        stderr: `${BAD}${BAD}${BAD}asha-isolation: verify: a shared reject is missing\n`,
      },
      table: confinedTable([JUMP], [ALLOW, REJECT, present(SHARED[0], 'the first shared reject')]),
    });
  });
});

describe('ColimaRuntime and the channel file spaces (docs/plans/archive/agent-files.md R3a, R10, R10a, R12; A4, A11)', () => {
  const VOLUME = `asha-${HOME_ID}-0123abcd-lab`;
  const HOLDER = `${VOLUME}-files`;
  const IMAGE = TAG_A;
  const LABELS = { 'asha.home': HOME_ID, 'asha.space': 'f'.repeat(32) };
  /** The root one-shot on VOLUME, up to its entrypoint, as R3a's rollback and R15's emptying run it. */
  const SPACE_ONE_SHOT = [
    'run',
    '--rm',
    '--pull',
    'never',
    '--network',
    'none',
    '--user',
    '0:0',
    '--label',
    `asha.home=${HOME_ID}`,
    '-v',
    `${VOLUME}:/channel`,
    '--entrypoint',
  ];

  it('creates the volume with its labels, reads one label back exactly as R10 names it, and creates the holder never started, with no network, no pull and the volume at /channel', async () => {
    const runner = new FakeRunner()
      .on('docker volume create', ok(`${VOLUME}\n`))
      .on('docker volume inspect', ok(`${'f'.repeat(32)}\n`))
      .on('docker create', ok('h0\n'));
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    await runtime.createVolume(VOLUME, LABELS);
    expect(await runtime.volumeLabel(VOLUME, 'asha.space')).toBe('f'.repeat(32));
    await runtime.createHolder({ name: HOLDER, image: IMAGE, volume: VOLUME, labels: LABELS });
    // Each within the usual 60 s on colima's socket; nothing logged, nothing launched.
    expect(recorded(parts)).toEqual({
      calls: [
        dockerCall(
          'volume',
          'create',
          '--label',
          `asha.home=${HOME_ID}`,
          '--label',
          `asha.space=${'f'.repeat(32)}`,
          VOLUME,
        ),
        dockerCall('volume', 'inspect', '--format', '{{index .Labels "asha.space"}}', VOLUME),
        dockerCall(
          ...['create', '--pull', 'never', '--name', HOLDER, '--network', 'none', '--entrypoint', 'true'],
          ...['--label', `asha.home=${HOME_ID}`, '--label', `asha.space=${'f'.repeat(32)}`, '-v', `${VOLUME}:/channel`],
          IMAGE,
        ),
      ],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it("reads a label the volume does not carry — Docker's <no value> — as '', and a label of that very text never", async () => {
    const runner = new FakeRunner().on('docker volume inspect', ok('<no value>\n'), ok('<no value>x\n'));
    const parts = await readyRuntime(runner);
    expect([
      await parts.runtime.volumeLabel(VOLUME, 'asha.space'),
      await parts.runtime.volumeLabel(VOLUME, 'asha.space'),
    ]).toEqual(['', '<no value>x']);
    const inspect = dockerCall('volume', 'inspect', '--format', '{{index .Labels "asha.space"}}', VOLUME);
    expect(recorded(parts)).toEqual({ calls: [inspect, inspect], entries: [], launched: [], attached: [] });
  });

  it('a failed volume create, label read-back, holder create or removal throws naming the command and its output; a removal of what is already gone is not a failure', async () => {
    const runner = new FakeRunner()
      .on('docker volume create', fail(1, 'Error: disk full'))
      .on('docker volume inspect', fail(1, 'Error response from daemon: get x: no such volume'))
      .on('docker create', fail(125, 'Unable to find image'))
      .on('docker rm --force gone', fail(1, 'Error response from daemon: No such container: gone'))
      .on('docker rm --force stuck', fail(1, 'Error response from daemon: permission denied'))
      .on('docker volume rm gone', fail(1, 'Error response from daemon: get gone: no such volume'))
      .on('docker volume rm busy', fail(1, 'Error response from daemon: remove busy: volume is in use - [c1]'));
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    expect(await rejection(runtime.createVolume(VOLUME, LABELS))).toEqual(
      runtimeError(`docker volume create ${VOLUME} failed:\nError: disk full`),
    );
    expect(await rejection(runtime.volumeLabel(VOLUME, 'asha.space'))).toEqual(
      runtimeError(`docker volume inspect ${VOLUME} failed:\nError response from daemon: get x: no such volume`),
    );
    expect(
      await rejection(runtime.createHolder({ name: HOLDER, image: IMAGE, volume: VOLUME, labels: LABELS })),
    ).toEqual(runtimeError(`docker create ${HOLDER} failed:\nUnable to find image`));
    await expect(runtime.removeContainer('gone')).resolves.toBeUndefined();
    expect(await rejection(runtime.removeContainer('stuck'))).toEqual(
      runtimeError('docker rm --force stuck failed: Error response from daemon: permission denied'),
    );
    await expect(runtime.removeVolume('gone')).resolves.toBeUndefined();
    expect(await rejection(runtime.removeVolume('busy'))).toEqual(
      runtimeError('docker volume rm busy failed: Error response from daemon: remove busy: volume is in use - [c1]'),
    );
    // Each command once, on colima's socket within 60 s, and nothing else: no retry, no removal of its own.
    const space = `asha.space=${'f'.repeat(32)}`;
    expect(recorded(parts)).toEqual({
      calls: [
        dockerCall('volume', 'create', '--label', `asha.home=${HOME_ID}`, '--label', space, VOLUME),
        dockerCall('volume', 'inspect', '--format', '{{index .Labels "asha.space"}}', VOLUME),
        dockerCall(
          ...['create', '--pull', 'never', '--name', HOLDER, '--network', 'none', '--entrypoint', 'true'],
          ...['--label', `asha.home=${HOME_ID}`, '--label', space, '-v', `${VOLUME}:/channel`, IMAGE],
        ),
        dockerCall('rm', '--force', 'gone'),
        dockerCall('rm', '--force', 'stuck'),
        dockerCall('volume', 'rm', 'gone'),
        dockerCall('volume', 'rm', 'busy'),
      ],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it("copies a tar into the holder at / (docker cp - <holder>:/), bounded by 60 s: its exit status is data, its bound a timeout, its abort the caller's", async () => {
    const runner = new FakeRunner().on(
      'docker cp -',
      ok(''),
      fail(1, 'Error: cannot overwrite non-directory'),
      new CommandTimedOut('docker', ['cp'], 60_000),
      ok(''),
    );
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    async function* archive() {
      await Promise.resolve();
      yield Buffer.from('ab');
      yield Buffer.from('cd');
    }
    expect(await runtime.copyIn(HOLDER, archive())).toEqual({ kind: 'exited', code: 0, stderr: '' });
    expect(runner.lines()[0]).toBe(`docker cp - ${HOLDER}:/`);
    expect(callAt(runner, 0).options).toEqual({ timeoutMs: 60_000, env: { DOCKER_HOST: SOCKET } });
    expect(present(runner.stdins.get(0), 'runner.stdins.get(0)').toString()).toBe('abcd');
    expect(await runtime.copyIn(HOLDER, archive())).toEqual({
      kind: 'exited',
      code: 1,
      stderr: 'Error: cannot overwrite non-directory',
    });
    expect(await runtime.copyIn(HOLDER, archive())).toEqual({ kind: 'timeout' });
    // Aborted: the signal's own reason, never wrapped, and never an outcome.
    const reason = new Error('the daemon is stopping');
    const signal = abortedWith(reason);
    expect(await runtime.copyIn(HOLDER, archive(), signal).catch((e: unknown) => e)).toBe(reason);
    expect(present(runner.streamOptions.get(3), 'runner.streamOptions.get(3)').signal).toBe(signal);
    // Four copies, each once, each streaming the whole archive, and nothing else.
    const copy = dockerCall('cp', '-', `${HOLDER}:/`);
    expect([recorded(parts), streams(runner)]).toEqual([
      { calls: [copy, copy, copy, copy], entries: [], launched: [], attached: [] },
      [0, 1, 2, 3].map((index) => ({
        index,
        stdin: 'abcd',
        onStdout: 'undefined',
        stderrFile: undefined,
        onStderr: 'undefined',
        signal: index === 3 ? signal : undefined,
      })),
    ]);
    expect([...runner.stdins].map(([index, stdin]) => [index, stdin.toString()])).toEqual([
      [0, 'abcd'],
      [1, 'abcd'],
      [2, 'abcd'],
      [3, 'abcd'],
    ]);
  });

  it("evicts files at a space's root by the rollback's one-shot, rm -f -- /channel/<name>… (image-generation R40); a name that is not one entry of the root is refused before anything runs", async () => {
    const runner = new FakeRunner().on('docker run', ok(''));
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    expect(
      await runtime.removeFiles({ volume: VOLUME, image: IMAGE, names: ['b1-preview.png', 'b1.json', '-b1.png'] }),
    ).toEqual({ kind: 'exited', code: 0, stderr: '' });
    expect([callAt(runner, 0).command, ...callAt(runner, 0).args]).toEqual([
      'docker',
      ...SPACE_ONE_SHOT,
      'rm',
      IMAGE,
      '-f',
      '--',
      '/channel/b1-preview.png',
      '/channel/b1.json',
      '/channel/-b1.png',
    ]);
    for (const names of [[], [''], ['.'], ['..'], ['a/b'], ['ok', 'nul\0']])
      expect(
        whole(await runtime.removeFiles({ volume: VOLUME, image: IMAGE, names }).catch((e: unknown) => e)),
        JSON.stringify(names),
      ).toEqual({
        type: Error,
        message: `removeFiles of ${JSON.stringify(names)}: not names at the space's root or in an upload's folder`,
        cause: undefined,
        fields: {},
      });
    expect(runner.calls.filter((c) => c.args[0] === 'run')).toHaveLength(1);
  });

  it("removes a returned attachment in its upload's folder, rm -f -- /channel/upload-<16 hex>/<name>, and refuses every other shape before Docker runs (files-delete-rename R15, A9)", async () => {
    const runner = new FakeRunner().on('docker run', ok(''));
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    expect(
      await runtime.removeFiles({ volume: VOLUME, image: IMAGE, names: ['upload-0123456789abcdef/a.png', 'b1.png'] }),
    ).toEqual({ kind: 'exited', code: 0, stderr: '' });
    expect([callAt(runner, 0).command, ...callAt(runner, 0).args]).toEqual([
      'docker',
      ...SPACE_ONE_SHOT,
      'rm',
      IMAGE,
      '-f',
      '--',
      '/channel/upload-0123456789abcdef/a.png',
      '/channel/b1.png',
    ]);
    for (const names of [
      ['x/a.png'],
      ['upload-0123456789abcdef/../a'],
      ['upload-0123456789abcdef/b/c'],
      ['upload-0123456789abcdef/.'],
      ['upload-0123456789abcdef/'],
      ['upload-0123456789ABCDEF/a.png'],
      ['upload-0123456789abcde/a.png'],
      ['plugin-0123456789abcdef/a.png'],
      ['upload-0123456789abcdef/a\0'],
      ['/upload-0123456789abcdef/a.png'],
      ['..'],
      [''],
    ])
      expect(
        whole(await runtime.removeFiles({ volume: VOLUME, image: IMAGE, names }).catch((e: unknown) => e)),
        JSON.stringify(names),
      ).toEqual({
        type: Error,
        message: `removeFiles of ${JSON.stringify(names)}: not names at the space's root or in an upload's folder`,
        cause: undefined,
        fields: {},
      });
    expect(runner.calls.filter((c) => c.args[0] === 'run')).toHaveLength(1);
  });

  it("rolls an upload back by exactly R3a's one-shot: --rm --pull never --network none --user 0:0, the home label, the volume, rm -rf -- /channel/<folder> (A4)", async () => {
    const runner = new FakeRunner().on(
      'docker run',
      ok(''),
      fail(1, "rm: can't remove"),
      new CommandTimedOut('docker', ['run'], 60_000),
    );
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    const folder = 'upload-0123456789abcdef';
    expect(await runtime.rollback({ volume: VOLUME, image: IMAGE, folder })).toEqual({
      kind: 'exited',
      code: 0,
      stderr: '',
    });
    expect([callAt(runner, 0).command, ...callAt(runner, 0).args]).toEqual([
      'docker',
      'run',
      '--rm',
      '--pull',
      'never',
      '--network',
      'none',
      '--user',
      '0:0',
      '--label',
      `asha.home=${HOME_ID}`,
      '-v',
      `${VOLUME}:/channel`,
      '--entrypoint',
      'rm',
      IMAGE,
      '-rf',
      '--',
      `/channel/${folder}`,
    ]);
    expect(callAt(runner, 0).options).toEqual({ timeoutMs: 60_000, env: { DOCKER_HOST: SOCKET } });
    expect(await runtime.rollback({ volume: VOLUME, image: IMAGE, folder })).toEqual({
      kind: 'exited',
      code: 1,
      stderr: "rm: can't remove",
    });
    expect(await runtime.rollback({ volume: VOLUME, image: IMAGE, folder })).toEqual({ kind: 'timeout' });
    // A folder that is not an upload's or a plugin write-back's staging folder is never passed to rm: a defect,
    // refused before anything runs.
    for (const [other, quoted] of [
      ['../etc', '"../etc"'],
      ['plugin-0123', '"plugin-0123"'],
      ['upload-0123456789abcdef/..', '"upload-0123456789abcdef/.."'],
      ['other-0123456789abcdef', '"other-0123456789abcdef"'],
    ] as const)
      expect(
        whole(await runtime.rollback({ volume: VOLUME, image: IMAGE, folder: other }).catch((e: unknown) => e)),
        other,
      ).toEqual({
        type: Error,
        message: `rollback of ${quoted}: not an upload's or a plugin write-back's folder`,
        cause: undefined,
        fields: {},
      });
    // The three rollbacks run, each once; nothing for the refusals.
    const rollback = dockerCall(...SPACE_ONE_SHOT, 'rm', IMAGE, '-rf', '--', `/channel/${folder}`);
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [rollback, rollback, rollback],
        entries: [],
        launched: [],
        attached: [],
      },
      [0, 1, 2].map((index) => ({
        index,
        stdin: undefined,
        onStdout: 'undefined',
        stderrFile: undefined,
        onStderr: 'undefined',
        signal: undefined,
      })),
    ]);
  });

  it("removes a plugin write-back's staging folder by the same one-shot, rm -rf -- /channel/plugin-<16 hex> (the s2 review R1-DESIGN-003)", async () => {
    const runner = new FakeRunner().on('docker run', ok(''));
    const parts = await readyRuntime(runner);
    const folder = 'plugin-0123456789abcdef';
    expect(await parts.runtime.rollback({ volume: VOLUME, image: IMAGE, folder })).toEqual({
      kind: 'exited',
      code: 0,
      stderr: '',
    });
    // The one one-shot, within the usual 60 s on colima's socket, with no signal; nothing logged, nothing launched.
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [
          dockerCall(
            ...[
              'run',
              '--rm',
              '--pull',
              'never',
              '--network',
              'none',
              '--user',
              '0:0',
              '--label',
              `asha.home=${HOME_ID}`,
            ],
            ...['-v', `${VOLUME}:/channel`, '--entrypoint', 'rm', IMAGE, '-rf', '--', `/channel/${folder}`],
          ),
        ],
        entries: [],
        launched: [],
        attached: [],
      },
      [
        {
          index: 0,
          stdin: undefined,
          onStdout: 'undefined',
          stderrFile: undefined,
          onStderr: 'undefined',
          signal: undefined,
        },
      ],
    ]);
  });

  it('empties a space by a fixed root one-shot: --rm --pull never --network none --user 0:0, the home label, the volume, sh -c removing every entry under /channel (agent-files R15; R1-DESIGN-005)', async () => {
    const runner = new FakeRunner().on(
      'docker run',
      ok(''),
      fail(1, "rm: can't remove"),
      new CommandTimedOut('docker', ['run'], 60_000),
    );
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    expect(await runtime.emptySpace({ volume: VOLUME, image: IMAGE })).toEqual({ kind: 'exited', code: 0, stderr: '' });
    expect([callAt(runner, 0).command, ...callAt(runner, 0).args]).toEqual([
      'docker',
      'run',
      '--rm',
      '--pull',
      'never',
      '--network',
      'none',
      '--user',
      '0:0',
      '--label',
      `asha.home=${HOME_ID}`,
      '-v',
      `${VOLUME}:/channel`,
      '--entrypoint',
      'sh',
      IMAGE,
      '-c',
      'rm -rf -- /channel/* /channel/.[!.]* /channel/..?*',
    ]);
    expect(callAt(runner, 0).options).toEqual({ timeoutMs: 60_000, env: { DOCKER_HOST: SOCKET } });
    expect(await runtime.emptySpace({ volume: VOLUME, image: IMAGE })).toEqual({
      kind: 'exited',
      code: 1,
      stderr: "rm: can't remove",
    });
    expect(await runtime.emptySpace({ volume: VOLUME, image: IMAGE })).toEqual({ kind: 'timeout' });
    // The three emptyings run, each once, and nothing else.
    const emptying = dockerCall(
      ...SPACE_ONE_SHOT,
      'sh',
      IMAGE,
      '-c',
      'rm -rf -- /channel/* /channel/.[!.]* /channel/..?*',
    );
    expect([recorded(parts), streams(runner)]).toEqual([
      { calls: [emptying, emptying, emptying], entries: [], launched: [], attached: [] },
      [0, 1, 2].map((index) => ({
        index,
        stdin: undefined,
        onStdout: 'undefined',
        stderrFile: undefined,
        onStderr: 'undefined',
        signal: undefined,
      })),
    ]);
  });

  // docs/plans/archive/film-crew.md R32b, A18.
  it("lists a space by a fixed root one-shot whose arguments end -e <LIST_SPACE_SCRIPT> -- /channel <after> <page>, so a name an agent chose is never an option of node's own: -draft.txt, --require=/channel/x.cjs", async () => {
    const page = 'file 7 3 -draft.txt\0vanished 0\0unnamed 0 0\0free 1 2\0more\0';
    const runner = new FakeRunner().on(
      'docker run',
      ok(page),
      ok(page),
      fail(1, "node: EACCES: permission denied, lstat '/channel/x'"),
      new CommandTimedOut('docker', ['run'], 60_000),
    );
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    const listed = (after: string, pageSize = 10_000) =>
      runtime.listSpace({ volume: VOLUME, image: IMAGE, after, page: pageSize });
    expect(await listed('-draft.txt', 1)).toEqual({
      kind: 'exited',
      code: 0,
      stdout: page,
      overflow: false,
      stderr: '',
    });
    expect(await listed('--require=/channel/x.cjs')).toEqual({
      kind: 'exited',
      code: 0,
      stdout: page,
      overflow: false,
      stderr: '',
    });
    // The exact argument list, every one of the caller's after the `--`: nothing is interpolated into the script.
    const listing = (after: string, pageSize: string) =>
      dockerCall(...SPACE_ONE_SHOT, 'node', IMAGE, '-e', LIST_SPACE_SCRIPT, '--', '/channel', after, pageSize);
    expect([callAt(runner, 0).command, ...callAt(runner, 0).args].slice(-8)).toEqual([
      'node',
      IMAGE,
      '-e',
      LIST_SPACE_SCRIPT,
      '--',
      '/channel',
      '-draft.txt',
      '1',
    ]);
    expect(callAt(runner, 1).args.slice(-5)).toEqual([
      LIST_SPACE_SCRIPT,
      '--',
      '/channel',
      '--require=/channel/x.cjs',
      '10000',
    ]);
    expect(callAt(runner, 0).args.indexOf('--')).toBe(callAt(runner, 0).args.length - 4);
    // A script that ended on an error is its exit code and its standard error's end; a bound passed is a timeout.
    expect(await listed('')).toEqual({
      kind: 'exited',
      code: 1,
      stdout: '',
      overflow: false,
      stderr: "node: EACCES: permission denied, lstat '/channel/x'",
    });
    expect(await listed('')).toEqual({ kind: 'timeout' });
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [
          listing('-draft.txt', '1'),
          listing('--require=/channel/x.cjs', '10000'),
          listing('', '10000'),
          listing('', '10000'),
        ],
        entries: [],
        launched: [],
        attached: [],
      },
      // Each within the usual 60 s on colima's socket, its standard output read by the runtime, no input, no signal.
      [0, 1, 2, 3].map((index) => ({
        index,
        stdin: undefined,
        onStdout: 'function',
        stderrFile: undefined,
        onStderr: 'undefined',
        signal: undefined,
      })),
    ]);
  });

  it(`keeps at most ${String(LIST_CAPTURE_BYTES)} bytes of a page and says it overflowed, reading the rest so the one-shot never blocks; refuses a page that is no positive count; and rejects with its caller's signal's reason`, async () => {
    // Three chunks past the cap (the fake hands a page over in 64 KiB chunks): the capture is full when the last arrive.
    const big = Buffer.alloc(LIST_CAPTURE_BYTES + 3 * 64 * 1024 + 3, 'a');
    const runner = new FakeRunner().on(
      'docker run',
      { code: 0, stdout: big, stderr: '' },
      { code: 0, stdout: big.subarray(0, LIST_CAPTURE_BYTES), stderr: '' },
      ok(''),
    );
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    const over = await runtime.listSpace({ volume: VOLUME, image: IMAGE, after: '', page: 10_000 });
    expect(over.kind === 'exited' && [over.code, over.overflow, over.stdout.length]).toEqual([
      0,
      true,
      LIST_CAPTURE_BYTES,
    ]);
    const exact = await runtime.listSpace({ volume: VOLUME, image: IMAGE, after: '', page: 10_000 });
    expect(exact.kind === 'exited' && [exact.overflow, exact.stdout.length]).toEqual([false, LIST_CAPTURE_BYTES]);
    for (const page of [0, -1, 1.5, Number.NaN])
      await expect(runtime.listSpace({ volume: VOLUME, image: IMAGE, after: '', page })).rejects.toThrow(
        `listSpace: a page is a positive count of entries, not ${String(page)}`,
      );
    const reason = new Error('the daemon is stopping');
    expect(
      await runtime
        .listSpace({ volume: VOLUME, image: IMAGE, after: '', page: 10_000 }, abortedWith(reason))
        .catch((e: unknown) => e),
    ).toBe(reason);
    // Three one-shots ran: the refused pages started none.
    expect(runner.calls).toHaveLength(3);
  });

  it("a rollback or an emptying aborted by its caller's signal rejects with the signal's reason: the stop's to handle, never an outcome", async () => {
    const runner = new FakeRunner().on('docker run', ok(''));
    const parts = await readyRuntime(runner);
    const reason = new Error('the daemon is stopping');
    const rollbackSignal = abortedWith(reason);
    const emptySignal = abortedWith(reason);
    const rolledBack = await parts.runtime
      .rollback({ volume: VOLUME, image: IMAGE, folder: 'upload-0123456789abcdef' }, rollbackSignal)
      .catch((e: unknown) => e);
    const emptied = await parts.runtime
      .emptySpace({ volume: VOLUME, image: IMAGE }, emptySignal)
      .catch((e: unknown) => e);
    expect(rolledBack).toBe(reason);
    expect(emptied).toBe(reason);
    // Each one-shot once, within the usual 60 s on colima's socket, given its caller's signal; nothing logged.
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [
          dockerCall(...SPACE_ONE_SHOT, 'rm', IMAGE, '-rf', '--', '/channel/upload-0123456789abcdef'),
          dockerCall(...SPACE_ONE_SHOT, 'sh', IMAGE, '-c', 'rm -rf -- /channel/* /channel/.[!.]* /channel/..?*'),
        ],
        entries: [],
        launched: [],
        attached: [],
      },
      [
        {
          index: 0,
          stdin: undefined,
          onStdout: 'undefined',
          stderrFile: undefined,
          onStderr: 'undefined',
          signal: rollbackSignal,
        },
        {
          index: 1,
          stdin: undefined,
          onStdout: 'undefined',
          stderrFile: undefined,
          onStderr: 'undefined',
          signal: emptySignal,
        },
      ],
    ]);
    // The very signals each caller gave.
    expect(runner.streamOptions.get(0)?.signal).toBe(rollbackSignal);
    expect(runner.streamOptions.get(1)?.signal).toBe(emptySignal);
  });

  it("mounts the channel's volume at /channel on every agent container: the only mount it adds (R10)", async () => {
    const runner = new FakeRunner().on('docker create', ok('0123abcd\n'));
    const parts = await readyRuntime(runner);
    parts.launcher.onLaunch = (p) => {
      p.exit(0);
    };
    const logDir = await mkdtemp(join(tmpdir(), 'asha-run-'));
    await expect(
      parts.runtime.start({
        name: 'asha-x',
        image: 'img',
        env: {},
        logFile: join(logDir, 'a.log'),
        files: [],
        channelVolume: VOLUME,
      }).exited,
    ).resolves.toBe(0);
    // The create whole — its one -v the volume at /channel, no --mount — then the one launch, and nothing else.
    expect(recorded(parts)).toEqual({
      calls: [
        dockerCall(
          ...['create', '--pull', 'never', '--rm', '--name', 'asha-x', '--network', NETWORK, '--dns', '192.0.2.1'],
          ...['--add-host', 'host.docker.internal:192.168.5.2', '--label', `asha.home=${HOME_ID}`],
          ...['-v', `${VOLUME}:/channel`, 'img'],
        ),
      ],
      entries: [],
      launched: [
        {
          command: 'docker',
          args: ['start', '--attach', 'asha-x'],
          options: { env: { DOCKER_HOST: SOCKET }, logFile: join(logDir, 'a.log') },
          signals: [],
        },
      ],
      attached: [],
    });
  });
});

describe("the sweeps of a home's volumes (agent-files R10a, A11)", () => {
  freezeDate();
  /**
   * The fake `docker` of the volume sweeps, written once for the describe and first run in its beforeAll, as the
   * reclaim's above is (R1-LAT-003): `volume ls` lists its state folder's `present`, or fails when FAKE_LS_FAILS is 1;
   * `volume rm` answers as FAKE_RM_MODE says.
   */
  const FAKE_VOLUME_DOCKER = `#!/bin/bash
S=$FAKE_DOCKER_STATE
echo "$*" >> $S/log
if [ "$1 $2" = "volume ls" ]; then
  if [ "$FAKE_LS_FAILS" = 1 ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi
  cat $S/present; echo; exit 0
fi
if [ "$1 $2" = "volume rm" ]; then
  case "$FAKE_RM_MODE" in
    ok) echo "$3"; exit 0 ;;
    busy) echo "Error response from daemon: remove $3: volume is in use - [c1]" >&2; exit 1 ;;
  esac
fi
exit 2
`;
  let volumeBin: string;
  beforeAll(async () => {
    volumeBin = await mkdtemp(join(tmpdir(), 'asha-fake-docker-'));
    await writeFile(join(volumeBin, 'docker'), FAKE_VOLUME_DOCKER);
    await chmod(join(volumeBin, 'docker'), 0o755);
    // Its first run, here and not in a test: an unscripted command, which it answers with exit 2.
    await writeFile(join(volumeBin, 'log'), '');
    const warm = spawnSync(join(volumeBin, 'docker'), ['version'], {
      env: { PATH: '/usr/bin:/bin', FAKE_DOCKER_STATE: volumeBin },
      timeout: 20_000,
    });
    if (warm.status !== 2) throw new Error(`the fake docker's first run exited ${String(warm.status)}, not 2`);
  }, 60_000);

  /** Runs the reclaim's volume part in bash against the fake docker, in a state folder of its own: `volume ls` lists `present`, `volume rm` answers as rmMode says. */
  async function sweep(props: { present: string[]; rmMode: 'ok' | 'busy'; lsFails?: boolean }) {
    const dir = await mkdtemp(join(tmpdir(), 'asha-fake-docker-state-'));
    await writeFile(join(dir, 'present'), props.present.join('\n'));
    await writeFile(join(dir, 'log'), '');
    // --norc, as the reclaim's run above says: no ~/.bashrc in the run.
    const r = spawnSync(
      'bash',
      ['--norc', '-c', `set -eu\n${removeHomeVolumes(HOME_ID)}echo "volumes=$removed_volumes"\n`],
      {
        env: {
          PATH: `${volumeBin}:/usr/bin:/bin`,
          FAKE_DOCKER_STATE: dir,
          FAKE_RM_MODE: props.rmMode,
          FAKE_LS_FAILS: props.lsFails === true ? '1' : '0',
        },
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    return {
      code: r.status,
      stdout: r.stdout,
      stderr: r.stderr,
      docker: (await readFile(join(dir, 'log'), 'utf8')).trim().split('\n'),
    };
  }

  it("the reclaim script removes the home's containers, then every volume labelled with its home, and reports their count", () => {
    const script = reclaimScript(HOME_ID);
    const containers = script.indexOf(removeHomeContainers(HOME_ID));
    const volumes = script.indexOf(`volumes=$(docker volume ls --quiet --filter label=asha.home=${HOME_ID})`);
    expect(containers).toBeGreaterThan(0);
    expect(volumes).toBeGreaterThan(containers);
    expect(script).toContain('network=$network volumes=$removed_volumes networks=$removed_networks"');
  });

  it('removes each labelled volume and reports volumes=2', async () => {
    const r = await sweep({ present: ['asha-v1', 'asha-v2'], rmMode: 'ok' });
    expect([r.code, r.stdout, r.stderr]).toEqual([0, 'volumes=2\n', '']);
    expect(r.docker).toEqual([
      `volume ls --quiet --filter label=asha.home=${HOME_ID}`,
      'volume rm asha-v1',
      'volume rm asha-v2',
    ]);
  });

  it('reports volumes=0 when there is none', async () => {
    // The listing alone: no volume rm.
    expect(await sweep({ present: [], rmMode: 'ok' })).toEqual({
      code: 0,
      stdout: 'volumes=0\n',
      stderr: '',
      docker: [`volume ls --quiet --filter label=asha.home=${HOME_ID}`],
    });
  });

  it('a volume that cannot be removed fails the sweep, naming it', async () => {
    expect(await sweep({ present: ['asha-v1'], rmMode: 'busy' })).toEqual({
      code: 6,
      stdout: '',
      stderr:
        'asha-isolation: reclaim: volume asha-v1 could not be removed: Error response from daemon: remove asha-v1: volume is in use - [c1]\n',
      docker: [`volume ls --quiet --filter label=asha.home=${HOME_ID}`, 'volume rm asha-v1'],
    });
  });

  it('a listing that fails fails the sweep: never read as "no volumes"', async () => {
    // set -e takes the failed assignment's status, 1; nothing is removed.
    expect(await sweep({ present: ['asha-v1'], rmMode: 'ok', lsFails: true })).toEqual({
      code: 1,
      stdout: '',
      stderr: 'Cannot connect to the Docker daemon\n',
      docker: [`volume ls --quiet --filter label=asha.home=${HOME_ID}`],
    });
  });

  /** The reclaim's one colima ssh: its script on stdin, bounded by 30 s. */
  const RECLAIM_SSH = call('colima', SSH.split(' ').slice(1), { timeoutMs: 30_000, stdin: reclaimScript(HOME_ID) });

  it('the reclaim reports the volumes it removed (and isolation.reclaimed carries them)', async () => {
    const runner = new FakeRunner().on(
      'colima ssh',
      INSTALLED,
      ok('asha-isolation: reclaimed rules=2 containers=1 network=1 volumes=2 networks=0\n'),
    );
    const parts = await readyRuntime(runner);
    expect(await parts.runtime.reclaim()).toEqual({ rules: 2, containers: 1, network: true, volumes: 2, networks: 0 });
    expect(recorded(parts)).toEqual({
      calls: [COLIMA_STATUS, RECLAIM_SSH],
      entries: [
        {
          level: 'info',
          event: 'isolation.reclaimed',
          fields: { homeId: HOME_ID, rules: 2, containers: 1, network: true, volumes: 2, networks: 0 },
        },
      ],
      launched: [],
      attached: [],
    });
  });

  it('a reclaim whose volume removal failed throws naming the volume (the script exits 6)', async () => {
    const runner = new FakeRunner().on(
      'colima ssh',
      INSTALLED,
      fail(
        6,
        'asha-isolation: reclaim: volume asha-abcd1234-0123abcd-lab could not be removed: Error response from daemon: remove asha-abcd1234-0123abcd-lab: volume is in use - [c1]',
      ),
    );
    const parts = await readyRuntime(runner);
    const error = await parts.runtime.reclaim().catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message:
        'container isolation failed: reclaim: reclaim: volume asha-abcd1234-0123abcd-lab could not be removed: Error response from daemon: remove asha-abcd1234-0123abcd-lab: volume is in use - [c1]\nasha-isolation: reclaim: volume asha-abcd1234-0123abcd-lab could not be removed: Error response from daemon: remove asha-abcd1234-0123abcd-lab: volume is in use - [c1]',
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'reclaim' },
    });
    expect(recorded(parts)).toEqual({ calls: [COLIMA_STATUS, RECLAIM_SSH], entries: [], launched: [], attached: [] });
  });

  it("createNetwork's sweep removes the home's labelled volumes after its containers, logging files.stale_space_removed; with none it logs nothing more", async () => {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', ok(STATUS))
      .on('docker ps --all --quiet --filter label=', ok('c0\n'))
      .on('docker rm', ok())
      .on('docker volume ls', ok('asha-v1\nasha-v2\n'))
      .on('docker volume rm', ok());
    const parts = setup(confines(runner));
    await expect(parts.runtime.ensureReady(PORT)).resolves.toBe('ready');
    // The containers' sweep, then the volumes' — listed, removed in one docker volume rm — then the network and rules.
    expect(recorded(parts)).toEqual({
      calls: [
        ...READY_CALLS,
        FIRST_CONFINE_CALLS[0],
        dockerCall('rm', '--force', 'c0'),
        FIRST_CONFINE_CALLS[1],
        dockerCall('volume', 'rm', 'asha-v1', 'asha-v2'),
        ...FIRST_CONFINE_CALLS.slice(2),
      ],
      entries: [
        colimaReady(false),
        { level: 'warn', event: 'isolation.stale_containers_removed', fields: { homeId: HOME_ID, containers: 1 } },
        { level: 'warn', event: 'files.stale_space_removed', fields: { volumes: 2 } },
        NETWORK_CREATED,
        isolationReady(0),
      ],
      launched: [],
      attached: [],
    });

    const none = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', ok(STATUS))
      .on('docker volume ls', ok(''));
    const quiet = setup(confines(none));
    await expect(quiet.runtime.ensureReady(PORT)).resolves.toBe('ready');
    // Nothing to sweep: the listings alone, and nothing more logged than a first confinement's own.
    expect(recorded(quiet)).toEqual({
      calls: [...READY_CALLS, ...FIRST_CONFINE_CALLS],
      entries: [colimaReady(false), NETWORK_CREATED, isolationReady(0)],
      launched: [],
      attached: [],
    });
  });

  it("createNetwork's sweep fails the start when a volume cannot be removed, or cannot be listed", async () => {
    const base = () =>
      new FakeRunner()
        .on('colima version', ok())
        .on('docker --version', ok())
        .on('colima status', ok(STATUS))
        .on('docker ps --all --quiet --filter label=', ok(''));
    const busy = setup(
      confines(
        base()
          .on('docker volume ls', ok('asha-v1\n'))
          .on('docker volume rm', fail(1, 'Error response from daemon: remove asha-v1: volume is in use')),
      ),
    );
    const isolation = (detail: string) => ({
      type: ContainerIsolationFailed,
      message: `container isolation failed: network ${NETWORK}: ${detail}`,
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: `network ${NETWORK}` },
    });
    const LABELLED = dockerCall('ps', '--all', '--quiet', '--filter', `label=asha.home=${HOME_ID}`);
    const VOLUMES = dockerCall('volume', 'ls', '--quiet', '--filter', `label=asha.home=${HOME_ID}`);
    expect(whole(await busy.runtime.ensureReady(PORT).catch((e: unknown) => e))).toEqual(
      isolation(
        "docker volume rm of a dead daemon's volumes failed:\nError response from daemon: remove asha-v1: volume is in use",
      ),
    );
    // The start stops at the failed sweep: no network listed or created, no rule changed.
    expect(recorded(busy)).toEqual({
      calls: [...READY_CALLS, LABELLED, VOLUMES, dockerCall('volume', 'rm', 'asha-v1')],
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
    const unlisted = setup(confines(base().on('docker volume ls', fail(1, 'Cannot connect to the Docker daemon'))));
    expect(whole(await unlisted.runtime.ensureReady(PORT).catch((e: unknown) => e))).toEqual(
      isolation("docker volume ls of this home's volumes failed:\nCannot connect to the Docker daemon"),
    );
    expect(recorded(unlisted)).toEqual({
      calls: [...READY_CALLS, LABELLED, VOLUMES],
      entries: [colimaReady(false)],
      launched: [],
      attached: [],
    });
  });
});

describe('only agent containers carry the DNS flags (debt-paydown R1, A1; D18)', () => {
  it('the module, egress-proxy, plugin, one-shot, holder and rollback creates carry neither --dns nor --add-host', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker run', ok(''))
      .on('docker cp', ok(''))
      .on('docker start', ok(''))
      .on('docker rm', ok(''));
    const parts = await readyRuntime(runner);
    const { runtime, interactive } = parts;
    const created: Record<string, readonly string[]> = {};
    const mark = () => runner.calls.length;
    let at = mark();
    const quiet = () => undefined;
    runtime.runAttached({
      name: 'asha-mod-x',
      image: 'm:1',
      network: 'asha-m-1',
      env: {},
      labels: { 'asha.module': 'x' },
      onStdout: quiet,
      onStderrLine: quiet,
    });
    created.module = launchedAt(interactive, 0).args;
    runtime.runAttached({
      name: `asha-egress-${HOME_ID}`,
      image: 'e:1',
      network: `asha-egress-${HOME_ID}`,
      env: {},
      labels: {},
      onStdout: quiet,
      onStderrLine: quiet,
    });
    created['egress proxy'] = launchedAt(interactive, 1).args;
    const pluginSignal = new AbortController().signal;
    await runtime
      .pluginContainer({
        name: 'asha-plugin-1',
        image: 'p:1',
        network: 'asha-m-2',
        entrypoint: 'cli',
        args: [],
        env: {},
        labels: {},
      })
      .create(pluginSignal);
    created.plugin = callAt(runner, at).args;
    at = mark();
    const logDir = await mkdtemp(join(tmpdir(), 'asha-run-'));
    await runtime
      .oneShot({
        name: 'asha-erase-1',
        image: 'i:1',
        args: ['erase-user'],
        logFile: join(logDir, 'o.log'),
        archive: async function* () {
          await Promise.resolve();
          yield Buffer.from('t');
        },
        timeoutMs: 60_000,
        maxStdoutBytes: 64,
      })
      .run();
    created['one-shot'] = callAt(runner, at).args;
    at = mark();
    await runtime.createHolder({ name: 'asha-h', image: 'i:1', volume: 'v', labels: {} });
    created.holder = callAt(runner, at).args;
    at = mark();
    await runtime.rollback({ volume: 'v', image: 'i:1', folder: 'upload-0123456789abcdef' });
    created.rollback = callAt(runner, at).args;
    expect(Object.keys(created)).toEqual(['module', 'egress proxy', 'plugin', 'one-shot', 'holder', 'rollback']);
    for (const [kind, args] of Object.entries(created)) {
      expect(args.includes('create') || args.includes('run'), `${kind}: ${args.join(' ')}`).toBe(true);
      expect(
        args.filter(
          (a) => a === '--dns' || a === '--add-host' || a.startsWith('--dns=') || a.startsWith('--add-host='),
        ),
        `the ${kind} create`,
      ).toEqual([]);
    }
    // Every call whole, and nothing else run, launched or logged: no other create or run that could carry them. Each
    // attached run's stderr reader is the runtime's own closure: read as its type.
    const confined = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--cpus', '1'];
    expect({
      ...recorded(parts),
      attached: interactive.launched.map((p) => ({
        command: p.command,
        args: p.args,
        options: { ...p.options, onStderrLine: typeof p.options.onStderrLine },
      })),
    }).toEqual({
      calls: [
        dockerCall(
          ...['create', '--pull', 'never', '--name', 'asha-plugin-1', '--network', 'asha-m-2'],
          ...['--label', `asha.home=${HOME_ID}`, ...confined, '--memory', '1g'],
          ...['-e', 'HTTPS_PROXY=http://asha-egress:3128', '-e', 'HTTP_PROXY=http://asha-egress:3128'],
          ...['--entrypoint', 'cli', 'p:1'],
        ),
        dockerCall(
          ...['create', '--pull', 'never', '--name', 'asha-erase-1', '--network', 'none'],
          ...['--label', `asha.home=${HOME_ID}`, 'i:1', 'erase-user'],
        ),
        dockerCall('cp', '-a', '-', 'asha-erase-1:/'),
        dockerCall('start', '--attach', 'asha-erase-1'),
        dockerCall(
          'create',
          '--pull',
          'never',
          '--name',
          'asha-h',
          '--network',
          'none',
          '--entrypoint',
          'true',
          '-v',
          'v:/channel',
          'i:1',
        ),
        dockerCall(
          ...[
            'run',
            '--rm',
            '--pull',
            'never',
            '--network',
            'none',
            '--user',
            '0:0',
            '--label',
            `asha.home=${HOME_ID}`,
          ],
          ...['-v', 'v:/channel', '--entrypoint', 'rm', 'i:1', '-rf', '--', '/channel/upload-0123456789abcdef'],
        ),
      ],
      entries: [],
      launched: [],
      attached: [
        {
          command: 'docker',
          args: [
            ...['run', '--pull', 'never', '--interactive', '--rm', '--name', 'asha-mod-x', '--network', 'asha-m-1'],
            ...['--label', `asha.home=${HOME_ID}`, '--label', 'asha.module=x', ...confined, '--memory', '512m'],
            ...['--read-only', '--tmpfs', '/tmp:rw,size=64m', 'm:1'],
          ],
          options: { env: { DOCKER_HOST: SOCKET }, onStdout: quiet, onStderrLine: 'function' },
        },
        {
          command: 'docker',
          args: [
            ...['run', '--pull', 'never', '--interactive', '--rm', '--name', `asha-egress-${HOME_ID}`],
            ...[
              '--network',
              `asha-egress-${HOME_ID}`,
              '--label',
              `asha.home=${HOME_ID}`,
              ...confined,
              '--memory',
              '512m',
            ],
            ...['--read-only', '--tmpfs', '/tmp:rw,size=64m', 'e:1'],
          ],
          options: { env: { DOCKER_HOST: SOCKET }, onStdout: quiet, onStderrLine: 'function' },
        },
      ],
    });
    // The plugin create given its caller's signal; the one-shot's restore its archive, its run its log for stderr.
    expect(streams(runner)).toEqual([
      {
        index: 0,
        stdin: undefined,
        onStdout: 'undefined',
        stderrFile: undefined,
        onStderr: 'undefined',
        signal: pluginSignal,
      },
      { index: 2, stdin: 't', onStdout: 'undefined', stderrFile: undefined, onStderr: 'undefined', signal: undefined },
      {
        index: 3,
        stdin: undefined,
        onStdout: 'function',
        stderrFile: join(logDir, 'o.log'),
        onStderr: 'undefined',
        signal: undefined,
      },
      {
        index: 5,
        stdin: undefined,
        onStdout: 'undefined',
        stderrFile: undefined,
        onStderr: 'undefined',
        signal: undefined,
      },
    ]);
    expect(runner.streamOptions.get(0)?.signal).toBe(pluginSignal);
  });
});

describe("the module operations' answers, refusals and failures (docs/plans/archive/extension-modules.md R5, R6, R30, R34)", () => {
  const BRIDGE = `ashae${HOME_ID}`;
  const PLUGIN = {
    name: 'asha-plugin-1',
    image: 'p:1',
    network: 'asha-m-2',
    entrypoint: 'cli',
    args: [],
    env: {},
    labels: {},
  };
  const more = () => Promise.resolve('more' as const);
  /** The egress rule script's one colima ssh, bounded by 30 s, its script on stdin. */
  const egressSsh = (mode: 'install' | 'verify') =>
    call('colima', ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-s'], {
      timeoutMs: 30_000,
      stdin: egressRulesScript(HOME_ID, BRIDGE, mode),
    });
  /** The call's files, as one tar streamed in two chunks. */
  async function* tar(): AsyncIterable<Uint8Array> {
    await Promise.resolve();
    yield Buffer.from('plugin-');
    yield Buffer.from('tar');
  }

  it('a network create that fails names the network and its output; a removal tolerates only a network already gone', async () => {
    const runner = new FakeRunner()
      .on(
        'docker network create --driver bridge --internal',
        fail(1, 'Error response from daemon: network with name asha-m-1 already exists'),
      )
      .on('docker network rm gone', fail(1, 'Error response from daemon: network gone not found'))
      .on('docker network rm missing', fail(1, 'Error: No such network: missing'))
      .on(
        'docker network rm busy',
        fail(1, 'Error response from daemon: error while removing network: network busy has active endpoints\n'),
      );
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    const created = await runtime
      .createNetwork({ name: 'asha-m-1', internal: true, labels: {} })
      .catch((e: unknown) => e);
    expect(whole(created)).toEqual(
      runtimeError(
        'docker network create asha-m-1 failed:\n\nError response from daemon: network with name asha-m-1 already exists',
      ),
    );
    await expect(runtime.removeNetwork('gone')).resolves.toBeUndefined();
    await expect(runtime.removeNetwork('missing')).resolves.toBeUndefined();
    const busy = await runtime.removeNetwork('busy').catch((e: unknown) => e);
    expect(whole(busy)).toEqual(
      runtimeError(
        'docker network rm busy failed: Error response from daemon: error while removing network: network busy has active endpoints',
      ),
    );
    // Each once, within the usual 60 s on colima's socket; nothing logged.
    expect(recorded(parts)).toEqual({
      calls: [
        dockerCall(
          'network',
          'create',
          '--driver',
          'bridge',
          '--internal',
          '--ipv6=false',
          '--label',
          `asha.home=${HOME_ID}`,
          'asha-m-1',
        ),
        dockerCall('network', 'rm', 'gone'),
        dockerCall('network', 'rm', 'missing'),
        dockerCall('network', 'rm', 'busy'),
      ],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it("installs the egress bridge's rejects in one colima ssh bounded by 30 s, its script on stdin, logging egress.rules_ready with the count inserted; a script that reports no result fails naming the step (R6 (d))", async () => {
    const runner = new FakeRunner().on('colima ssh', ok('asha-egress: ready inserted=4\n'), ok('iptables: done\n'));
    const parts = setup(runner);
    const { runtime } = parts;
    await expect(runtime.installEgressRules(BRIDGE)).resolves.toBeUndefined();
    const ready = {
      level: 'info',
      event: 'egress.rules_ready',
      fields: { homeId: HOME_ID, bridge: BRIDGE, inserted: 4 },
    };
    expect(recorded(parts)).toEqual({ calls: [egressSsh('install')], entries: [ready], launched: [], attached: [] });
    const error = await runtime.installEgressRules(BRIDGE).catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message: 'container isolation failed: egress rule install: the script did not report its result:\niptables: done',
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'egress rule install' },
    });
    // The second install ran the same one script; it logged nothing more.
    expect(recorded(parts)).toEqual({
      calls: [egressSsh('install'), egressSsh('install')],
      entries: [ready],
      launched: [],
      attached: [],
    });
  });

  it('verifies the egress rejects with the verify script; a script that does not report them verified fails naming the step (R6 (d))', async () => {
    const runner = new FakeRunner().on(
      'colima ssh',
      ok('asha-egress: verified\n'),
      ok('asha-egress: ready inserted=0\n'),
    );
    const parts = setup(runner);
    const { runtime } = parts;
    await expect(runtime.verifyEgressRules(BRIDGE)).resolves.toBeUndefined();
    const error = await runtime.verifyEgressRules(BRIDGE).catch((e: unknown) => e);
    expect(whole(error)).toEqual({
      type: ContainerIsolationFailed,
      message:
        'container isolation failed: egress rule verify: the script did not report its result:\nasha-egress: ready inserted=0',
      cause: undefined,
      fields: { name: 'ContainerIsolationFailed', what: 'egress rule verify' },
    });
    expect(recorded(parts)).toEqual({
      calls: [egressSsh('verify'), egressSsh('verify')],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  /** A module's container, run attached, that writes nothing and whose lines are dropped. */
  const attachedFor = (runtime: ColimaRuntime, name: string) =>
    runtime.runAttached({
      name,
      image: 'm:1',
      network: 'asha-m-1',
      env: {},
      labels: {},
      onStdout: () => undefined,
      onStderrLine: () => undefined,
    });

  it("an attached container settles with its exit code, writes a line to its stdin, and is removed by docker rm --force then its stdin's end; a container already gone, its client exited, is no failure, any other is, its stdin left open (R5, R34)", async () => {
    const runner = new FakeRunner()
      .on('docker rm --force asha-mod-x', ok('asha-mod-x\n'))
      .on('docker rm --force asha-mod-y', fail(1, 'Error response from daemon: No such container: asha-mod-y\n'))
      .on('docker rm --force asha-mod-z', fail(1, 'Error response from daemon: permission denied\n'));
    const parts = await readyRuntime(runner);
    const { runtime, interactive } = parts;
    const attach = (name: string) => attachedFor(runtime, name);
    const x = attach('asha-mod-x');
    const child = launchedAt(interactive, 0);
    expect(x.write('{"id":1}\n')).toBe(true);
    expect(child.written).toEqual(['{"id":1}\n']);
    await x.remove();
    expect(child.ended).toBe(true);
    expect(x.write('{"id":2}\n')).toBe(false);
    child.exit(3);
    await expect(x.exited).resolves.toBe(3);

    const y = attach('asha-mod-y');
    launchedAt(interactive, 1).exit(0);
    await expect(y.exited).resolves.toBe(0);
    await expect(y.remove()).resolves.toBeUndefined();
    expect(launchedAt(interactive, 1).ended).toBe(true);
    expect(launchedAt(interactive, 1).signals).toEqual([]);

    const z = attach('asha-mod-z');
    const error = await z.remove().catch((e: unknown) => e);
    expect(whole(error)).toEqual(
      runtimeError('docker rm --force asha-mod-z failed: Error response from daemon: permission denied'),
    );
    expect(launchedAt(interactive, 2).ended).toBe(false);
    // Each client launched once and never signalled; each removal once, within the usual 60 s; nothing logged.
    expect(interactive.launched.map((c) => c.signals)).toEqual([[], [], []]);
    expect(recordedAttached(parts)).toEqual({
      calls: [
        dockerCall('rm', '--force', 'asha-mod-x'),
        dockerCall('rm', '--force', 'asha-mod-y'),
        dockerCall('rm', '--force', 'asha-mod-z'),
      ],
      entries: [],
      launched: [],
      // x written to, then its stdin ended by the removal; y's ended by its exit; z's left open (its removal failed).
      attached: [
        attachedRun('asha-mod-x', undefined, { written: ['{"id":1}\n'], ended: true, signals: [] }),
        attachedRun('asha-mod-y', undefined, { written: [], ended: true, signals: [] }),
        attachedRun('asha-mod-z'),
      ],
    });
  });

  // `docker run` creates its container a while after it is spawned: a removal before that finds none (R1-DESIGN-006).
  it("a removal that finds no container while docker run's client still runs kills the client, waits for its exit, then removes what it created before it died, and ends its stdin (R1-DESIGN-006)", async () => {
    for (const second of [ok('asha-mod-w\n'), fail(1, 'Error response from daemon: No such container: asha-mod-w\n')]) {
      const runner = new FakeRunner().on(
        'docker rm --force asha-mod-w',
        fail(1, 'Error response from daemon: No such container: asha-mod-w\n'),
        second,
      );
      const parts = await readyRuntime(runner);
      const { runtime, interactive } = parts;
      const w = attachedFor(runtime, 'asha-mod-w');
      const client = launchedAt(interactive, 0);
      const end = vi.spyOn(client, 'end');
      const removed = w.remove();
      await new Promise((resolve) => setImmediate(resolve));
      // Killed, so it creates and starts nothing more; the second removal waits for its exit.
      expect([runner.lines(), client.signals, end.mock.calls], second.stderr).toEqual([
        ['docker rm --force asha-mod-w'],
        ['SIGKILL'],
        [],
      ]);
      client.exit(null);
      await expect(removed).resolves.toBeUndefined();
      await expect(w.exited).resolves.toBeNull();
      expect([runner.lines(), client.signals, end.mock.calls], second.stderr).toEqual([
        ['docker rm --force asha-mod-w', 'docker rm --force asha-mod-w'],
        ['SIGKILL'],
        [[]],
      ]);
      expect(recordedAttached(parts), second.stderr).toEqual({
        calls: [dockerCall('rm', '--force', 'asha-mod-w'), dockerCall('rm', '--force', 'asha-mod-w')],
        entries: [],
        launched: [],
        // Killed, then its stdin ended; nothing written.
        attached: [attachedRun('asha-mod-w', undefined, { written: [], ended: true, signals: ['SIGKILL'] })],
      });
    }
  });

  it('a removal whose killed docker run client does not exit within 60 s throws naming it, removes nothing more and leaves its stdin open; one whose second removal fails throws naming that (R1-DESIGN-006)', async () => {
    const gone = fail(1, 'Error response from daemon: No such container: asha-mod-v\n');
    const runner = new FakeRunner()
      .on('docker rm --force asha-mod-v', gone)
      .on('docker rm --force asha-mod-u', gone, fail(1, 'Error response from daemon: permission denied\n'));
    const parts = await readyRuntime(runner);
    const { runtime, interactive } = parts;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const v = attachedFor(runtime, 'asha-mod-v');
      const end = vi.spyOn(launchedAt(interactive, 0), 'end');
      let settled = false;
      const removed = v.remove().catch((e: unknown) => e);
      void removed.finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(59_999);
      // One short of the bound: killed, its one removal made, and still waiting for the client.
      expect([settled, launchedAt(interactive, 0).signals, runner.lines()]).toEqual([
        false,
        ['SIGKILL'],
        ['docker rm --force asha-mod-v'],
      ]);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const error = await removed;
      expect(whole(error)).toEqual(
        runtimeError("asha-mod-v's docker run client did not exit within 60000 ms of its SIGKILL"),
      );
      expect(end.mock.calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    const u = attachedFor(runtime, 'asha-mod-u');
    const client = launchedAt(interactive, 1);
    const end = vi.spyOn(client, 'end');
    const removed = u.remove().catch((e: unknown) => e);
    await new Promise((resolve) => setImmediate(resolve));
    client.exit(null);
    const error = await removed;
    expect(whole(error)).toEqual(
      runtimeError('docker rm --force asha-mod-u failed: Error response from daemon: permission denied'),
    );
    expect([client.signals, end.mock.calls]).toEqual([['SIGKILL'], []]);
    // v's removal stopped at its client's 60 s: one docker rm; u's ran twice; each within the usual 60 s.
    expect(recordedAttached(parts)).toEqual({
      calls: [
        dockerCall('rm', '--force', 'asha-mod-v'),
        dockerCall('rm', '--force', 'asha-mod-u'),
        dockerCall('rm', '--force', 'asha-mod-u'),
      ],
      entries: [],
      launched: [],
      // v killed, its stdin left open; u killed, its stdin closed by its exit alone (end() never called, above).
      attached: [
        attachedRun('asha-mod-v', undefined, { written: [], ended: false, signals: ['SIGKILL'] }),
        attachedRun('asha-mod-u', undefined, { written: [], ended: true, signals: ['SIGKILL'] }),
      ],
    });
  });

  it('a network connect, or the inspect after it, that fails, prints no JSON or shows no IPv4 address on the network throws naming the container, and the network where the connect fails or no address on it is found', async () => {
    const inspect = 'docker inspect --format {{json .NetworkSettings.Networks}}';
    const runner = new FakeRunner()
      .on(
        'docker network connect --alias a n refused',
        fail(1, 'Error response from daemon: container refused is not running\n'),
      )
      .on('docker network connect', ok())
      .on(`${inspect} uninspected`, fail(1, 'Error: No such object: uninspected\n'))
      .on(`${inspect} garbled`, ok('<no value>'))
      .on(`${inspect} elsewhere`, ok(JSON.stringify({ other: { IPAddress: '192.0.2.10' } })))
      .on(`${inspect} unaddressed`, ok(JSON.stringify({ n: { IPAddress: '' } })))
      .on(`${inspect} unlisted`, ok('null'));
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    const failures: [string, unknown][] = [];
    for (const container of ['refused', 'uninspected', 'garbled', 'elsewhere', 'unaddressed', 'unlisted']) {
      const error = await runtime.connectNetwork('n', container, 'a').catch((e: unknown) => e);
      failures.push([container, whole(error)]);
    }
    expect(failures).toEqual([
      [
        'refused',
        runtimeError(
          'docker network connect n refused failed:\nError response from daemon: container refused is not running',
        ),
      ],
      ['uninspected', runtimeError('docker inspect uninspected failed:\nError: No such object: uninspected')],
      [
        'garbled',
        // Its cause is JSON.parse's own error for what was printed, whatever this Node's wording of it.
        {
          ...runtimeError('docker inspect garbled printed networks that are not JSON: <no value>'),
          cause: thrownBy(() => JSON.parse('<no value>')),
        },
      ],
      ['elsewhere', runtimeError('elsewhere has no IPv4 address on n after connecting it')],
      ['unaddressed', runtimeError('unaddressed has no IPv4 address on n after connecting it')],
      ['unlisted', runtimeError('unlisted has no IPv4 address on n after connecting it')],
    ]);
    // Each container connected once by its alias, then inspected once; the refused connect inspects nothing.
    const connect = (container: string) => dockerCall('network', 'connect', '--alias', 'a', 'n', container);
    const inspectOf = (container: string) =>
      dockerCall('inspect', '--format', '{{json .NetworkSettings.Networks}}', container);
    expect(recorded(parts)).toEqual({
      calls: [
        connect('refused'),
        ...['uninspected', 'garbled', 'elsewhere', 'unaddressed', 'unlisted'].flatMap((c) => [
          connect(c),
          inspectOf(c),
        ]),
      ],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it('a network disconnect is docker network disconnect --force; a container or network already gone, or one not connected, is no failure, any other is', async () => {
    const runner = new FakeRunner()
      .on('docker network disconnect --force n a', ok())
      .on('docker network disconnect --force n b', fail(1, 'Error response from daemon: No such container: b'))
      .on(
        'docker network disconnect --force n c',
        fail(1, 'Error response from daemon: container c is not connected to network n'),
      )
      .on('docker network disconnect --force gone d', fail(1, 'Error response from daemon: network gone not found'))
      .on('docker network disconnect --force n e', fail(1, 'Error response from daemon: permission denied\n'));
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    for (const [network, container] of [
      ['n', 'a'],
      ['n', 'b'],
      ['n', 'c'],
      ['gone', 'd'],
    ] as const)
      await expect(runtime.disconnectNetwork(network, container), container).resolves.toBeUndefined();
    const error = await runtime.disconnectNetwork('n', 'e').catch((e: unknown) => e);
    expect(whole(error)).toEqual(
      runtimeError('docker network disconnect n e failed: Error response from daemon: permission denied'),
    );
    // Each once, within the usual 60 s on colima's socket; nothing logged.
    expect(recorded(parts)).toEqual({
      calls: [
        dockerCall('network', 'disconnect', '--force', 'n', 'a'),
        dockerCall('network', 'disconnect', '--force', 'n', 'b'),
        dockerCall('network', 'disconnect', '--force', 'n', 'c'),
        dockerCall('network', 'disconnect', '--force', 'gone', 'd'),
        dockerCall('network', 'disconnect', '--force', 'n', 'e'),
      ],
      entries: [],
      launched: [],
      attached: [],
    });
  });

  it("a plugin container's copy in is one tar into / (-a), bounded by the smaller of its bound and 60 s: its exit status is data, its bound a timeout, its abort the caller's (R30)", async () => {
    const runner = new FakeRunner().on(
      'docker cp -a - asha-plugin-1:/',
      ok(''),
      fail(1, 'Error: no space left on device\n'),
      new CommandTimedOut('docker', ['cp', '-a', '-', 'asha-plugin-1:/'], 1),
      ok(''),
    );
    const parts = await readyRuntime(runner);
    const plugin = parts.runtime.pluginContainer(PLUGIN);
    const live = new AbortController().signal;
    expect(await plugin.copyIn(tar(), 5_000, live)).toEqual({ kind: 'exited', code: 0, stderr: '' });
    expect(await plugin.copyIn(tar(), 90_000, live)).toEqual({
      kind: 'exited',
      code: 1,
      stderr: 'Error: no space left on device',
    });
    expect(await plugin.copyIn(tar(), 0, live)).toEqual({ kind: 'timeout' });
    const reason = new Error('the call passed its bound');
    const aborted = abortedWith(reason);
    expect(await plugin.copyIn(tar(), 5_000, aborted).catch((e: unknown) => e)).toBe(reason);
    // Four copies, each bounded by the smaller of its bound and 60 s (at least 1 ms), on colima's socket; nothing logged.
    const copy = (timeoutMs: number) =>
      call('docker', ['cp', '-a', '-', 'asha-plugin-1:/'], { timeoutMs, env: { DOCKER_HOST: SOCKET } });
    expect(recorded(parts)).toEqual({
      calls: [copy(5_000), copy(60_000), copy(1), copy(5_000)],
      entries: [],
      launched: [],
      attached: [],
    });
    // Each streams the whole tar, given its caller's signal.
    const copied = (index: number, signal: AbortSignal) => ({
      index,
      stdin: 'plugin-tar',
      onStdout: 'undefined',
      stderrFile: undefined,
      onStderr: 'undefined',
      signal,
    });
    expect(streams(parts.runner)).toEqual([copied(0, live), copied(1, live), copied(2, live), copied(3, aborted)]);
    // The very signals the caller gave.
    for (const [index, signal] of [
      [0, live],
      [1, live],
      [2, live],
      [3, aborted],
    ] as const)
      expect(parts.runner.streamOptions.get(index)?.signal, String(index)).toBe(signal);
  });

  it("a plugin container's run past its bound is a timeout; its abort is the caller's (R30, R34)", async () => {
    const runner = new FakeRunner().on(
      'docker start --attach asha-plugin-1',
      new CommandTimedOut('docker', ['start', '--attach', 'asha-plugin-1'], 5_000),
      ok(''),
    );
    const parts = await readyRuntime(runner);
    const plugin = parts.runtime.pluginContainer(PLUGIN);
    const live = new AbortController().signal;
    expect(await plugin.run(5_000, 1024, live)).toEqual({ kind: 'timeout' });
    const reason = new Error('the call passed its bound');
    const aborted = abortedWith(reason);
    expect(await plugin.run(0, 1024, aborted).catch((e: unknown) => e)).toBe(reason);
    // Attached for its bound (at least 1 ms) on colima's socket, reading both its outputs, given its caller's signal.
    const started = (timeoutMs: number) =>
      call('docker', ['start', '--attach', 'asha-plugin-1'], { timeoutMs, env: { DOCKER_HOST: SOCKET } });
    expect([recorded(parts), streams(parts.runner)]).toEqual([
      { calls: [started(5_000), started(1)], entries: [], launched: [], attached: [] },
      [
        { index: 0, stdin: undefined, onStdout: 'function', stderrFile: undefined, onStderr: 'function', signal: live },
        {
          index: 1,
          stdin: undefined,
          onStdout: 'function',
          stderrFile: undefined,
          onStderr: 'function',
          signal: aborted,
        },
      ],
    ]);
    expect(parts.runner.streamOptions.get(0)?.signal).toBe(live);
    expect(parts.runner.streamOptions.get(1)?.signal).toBe(aborted);
  });

  it("a plugin container's copy out hands over each chunk, bounded by the smaller of its bound and 60 s; a reader's stop ends it well; a failed or timed-out copy is data; its abort is the caller's (R30)", async () => {
    const tarBytes = { code: 0, stdout: Buffer.from('0123456789'), stderr: '' };
    const runner = new FakeRunner().on(
      'docker cp asha-plugin-1:/out -',
      tarBytes,
      tarBytes,
      fail(1, 'Error response from daemon: Could not find the file /out in container asha-plugin-1\n'),
      new CommandTimedOut('docker', ['cp', 'asha-plugin-1:/out', '-'], 5_000),
      ok(''),
    );
    runner.streamChunk = 4;
    const parts = await readyRuntime(runner);
    const plugin = parts.runtime.pluginContainer(PLUGIN);
    const live = new AbortController().signal;
    const seen: string[] = [];
    expect(
      await plugin.copyOut(
        '/out',
        (chunk) => {
          seen.push(chunk.toString());
          return Promise.resolve('more');
        },
        90_000,
        live,
      ),
    ).toEqual({ ok: true });
    expect(seen).toEqual(['0123', '4567', '89']);
    const first: string[] = [];
    expect(
      await plugin.copyOut(
        '/out',
        (chunk) => {
          first.push(chunk.toString());
          return Promise.resolve('stop');
        },
        5_000,
        live,
      ),
    ).toEqual({ ok: true });
    expect(first).toEqual(['0123']);
    expect(await plugin.copyOut('/out', more, 5_000, live)).toEqual({
      ok: false,
      detail:
        'docker cp asha-plugin-1:/out - exited 1: Error response from daemon: Could not find the file /out in container asha-plugin-1',
    });
    expect(await plugin.copyOut('/out', more, 5_000, live)).toEqual({
      ok: false,
      detail: 'docker cp asha-plugin-1:/out - did not finish within 5000 ms',
    });
    const reason = new Error('the call passed its bound');
    const aborted = abortedWith(reason);
    expect(await plugin.copyOut('/out', more, 5_000, aborted).catch((e: unknown) => e)).toBe(reason);
    // Five copies out of /out, each bounded by the smaller of its bound and 60 s, on colima's socket; nothing logged.
    const copy = (timeoutMs: number) =>
      call('docker', ['cp', 'asha-plugin-1:/out', '-'], { timeoutMs, env: { DOCKER_HOST: SOCKET } });
    expect(recorded(parts)).toEqual({
      calls: [copy(60_000), copy(5_000), copy(5_000), copy(5_000), copy(5_000)],
      entries: [],
      launched: [],
      attached: [],
    });
    // Each hands its chunks to its reader, given its caller's signal.
    const copied = (index: number, signal: AbortSignal) => ({
      index,
      stdin: undefined,
      onStdout: 'function',
      stderrFile: undefined,
      onStderr: 'undefined',
      signal,
    });
    expect(streams(runner)).toEqual([
      copied(0, live),
      copied(1, live),
      copied(2, live),
      copied(3, live),
      copied(4, aborted),
    ]);
    // The very reader and signals the caller gave.
    expect(runner.streamOptions.get(2)?.onStdout).toBe(more);
    for (const [index, signal] of [
      [0, live],
      [3, live],
      [4, aborted],
    ] as const)
      expect(runner.streamOptions.get(index)?.signal, String(index)).toBe(signal);
  });

  it("a plugin container's removal is docker rm --force; a container already gone is no failure, any other is (R30)", async () => {
    const runner = new FakeRunner().on(
      'docker rm --force asha-plugin-1',
      ok('asha-plugin-1\n'),
      fail(1, 'Error response from daemon: No such container: asha-plugin-1\n'),
      fail(1, 'Error response from daemon: permission denied\n'),
    );
    const parts = await readyRuntime(runner);
    const plugin = parts.runtime.pluginContainer(PLUGIN);
    await expect(plugin.remove()).resolves.toBeUndefined();
    await expect(plugin.remove()).resolves.toBeUndefined();
    const error = await plugin.remove().catch((e: unknown) => e);
    expect(whole(error)).toEqual(
      runtimeError('docker rm --force asha-plugin-1 failed: Error response from daemon: permission denied'),
    );
    // Three removals, each within the usual 60 s on colima's socket; nothing logged.
    const remove = dockerCall('rm', '--force', 'asha-plugin-1');
    expect(recorded(parts)).toEqual({ calls: [remove, remove, remove], entries: [], launched: [], attached: [] });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The image prune (docs/plans/archive/debt-paydown-2.md R1–R5, A1–A4; debt D27).

const HOUR = 3_600_000;
/** 64 hex naming version n of a fixture: `ddd…d<n in hex>`. */
const vhex = (n: number) => n.toString(16).padStart(64, 'd');
/** A version `hoursAgo` before NOW, labelled as asha labels it unless `source` says otherwise. */
const version = (repository: string, n: number, hoursAgo: number, over: Partial<ImageVersion> = {}): ImageVersion => ({
  repository,
  tag: vhex(n),
  id: `sha256:${n.toString(16).padStart(64, 'e')}`,
  created: NOW.getTime() - hoursAgo * HOUR,
  source: `sha256:${vhex(n)}`,
  ...over,
});
const ref = (v: ImageVersion) => `${v.repository}:${v.tag}`;
/** A prune that keeps nothing beyond its own rules (R2 (a)–(f)). */
const KEEP_NONE: PruneKeep = { refs: new Set(), repositories: new Set() };
/**
 * The film-crew suite fx-g's repository (2026-11-26): pack `suite_blank_video_generation`'s `videofx` environment, its
 * installed tag (51) tagged from Docker's build cache, so created before the earlier install's tag (52).
 */
const FXG = envRepository('suite_blank_video_generation', 'videofx');
const fxgOlder = version(FXG, 50, 130);
const fxgNeeded = version(FXG, 51, 110);
const fxgStale = version(FXG, 52, 100);

describe('selectPrunable: the versions an image prune removes (debt-paydown-2 R2, A1)', () => {
  const A = 'asha-image-probedp2a';
  const B = 'asha-image-probedp2b';
  const BASE = 'asha-harness-probedp2-base';
  const MOD = 'asha-module-probedp2';
  const OTHER = 'probedp2-other';
  // Probe Q1 (b)'s fourteen versions, as data.
  const Q1B = [
    version(A, 1, 72), // removed: old, unused, not newest
    version(A, 2, 60), // kept: a stopped container names it by tag (its image id is in use)
    version(A, 3, 58), // kept: a stopped container names it by image id
    version(A, 4, 48, { source: `sha256:${vhex(99)}` }), // kept: its asha.source label does not match its tag
    version(A, 5, 30), // removed
    version(A, 6, 20), // kept: under 24 h
    version(A, 7, 2), // kept: the newest
    version(B, 8, 72), // kept: the only (newest) version of its repository
    version(OTHER, 9, 72), // kept: not an asha repository
    version(OTHER, 10, 1), // kept: not an asha repository
    version(BASE, 11, 71), // removed: an old base version
    version(BASE, 12, 1), // kept: the newest
    version(MOD, 13, 70), // removed: an old module version
    version(MOD, 14, 1), // kept: the newest
  ];
  const Q1B_USED = new Set([version(A, 2, 60).id, version(A, 3, 58).id]);

  /** Fails naming each version wrongly selected (by its fixture's note), then checks the exact selection and order. */
  const expectSelected = (
    images: readonly ImageVersion[],
    notes: ReadonlyMap<ImageVersion, string>,
    used: ReadonlySet<string>,
    expected: readonly ImageVersion[],
  ) => {
    const selected = selectPrunable(images, used, NOW.getTime(), KEEP_NONE);
    const wrong = selected.filter((v) => !expected.includes(v)).map((v) => `${notes.get(v) ?? '?'}: ${ref(v)}`);
    const missed = expected.filter((v) => !selected.includes(v)).map((v) => `${notes.get(v) ?? '?'}: ${ref(v)}`);
    expect(wrong.join('; '), 'versions wrongly selected').toBe('');
    expect(missed.join('; '), 'versions wrongly kept').toBe('');
    expect(selected.map(ref)).toEqual(expected.map(ref));
  };
  const Q1B_LABELS = [
    'removed',
    'used by tag (f)',
    'used by id (f)',
    'label of another digest (c)',
    'removed',
    'under 24 h (e)',
    'newest (d)',
    'lone version (d)',
    'non-asha (a)',
    'non-asha (a)',
    'removed',
    'newest (d)',
    'removed',
    'newest (d)',
  ];
  const Q1B_NOTES = new Map(Q1B.map((v, i) => [v, present(Q1B_LABELS[i], `Q1B_LABELS[${String(i)}]`)]));

  it("selects exactly Q1 (b)'s four removals, the oldest first", () => {
    expectSelected(Q1B, Q1B_NOTES, Q1B_USED, [
      present(Q1B[0], 'Q1B[0]'),
      present(Q1B[10], 'Q1B[10]'),
      present(Q1B[12], 'Q1B[12]'),
      present(Q1B[4], 'Q1B[4]'),
    ]);
  });

  it('keeps, each by exactly one clause: a non-asha repository (a), a :latest or upper-case tag (b), a label of another digest (c), the newest and every version tied with it, and a lone version (d), a version exactly 24 h old (e), one a container uses by id (f); removes one 24 h and 1 ms old', () => {
    const C = 'asha-plugin-ties';
    const D = 'asha-image-edge';
    const images = [
      version(OTHER, 21, 72), // (a) only
      version(OTHER, 22, 1),
      version(A, 23, 72, { tag: 'latest', source: 'sha256:latest' }), // (b) only
      version(A, 24, 72, { tag: 'A'.repeat(64), source: `sha256:${'A'.repeat(64)}` }), // (b) only
      version(A, 25, 72, { source: `sha256:${vhex(26)}` }), // (c) only
      version(A, 27, 1), // A's newest
      version(C, 28, 30), // (d) only: tied newest
      version(C, 29, 30), // (d) only: tied newest
      version(B, 30, 72), // (d) only: a lone version
      { ...version(D, 31, 0), created: NOW.getTime() - 86_400_000 }, // (e) only: exactly 24 h
      { ...version(D, 32, 0), created: NOW.getTime() - 86_400_001 }, // removed: 24 h and 1 ms
      version(D, 33, 72), // (f) only: a container uses it by id
      version(D, 34, 1), // D's newest
    ];
    const used = new Set([version(D, 33, 72).id]);
    const labels = [
      'non-asha repository (a)',
      'non-asha newest',
      ':latest tag (b)',
      'upper-case tag (b)',
      'label of another digest (c)',
      'A newest',
      'tied newest (d)',
      'tied newest (d)',
      'lone version (d)',
      'exactly 24 h old (e)',
      '24 h and 1 ms old',
      'used by a container by id (f)',
      'D newest',
    ];
    const notes = new Map(images.map((v, i) => [v, present(labels[i], `labels[${String(i)}]`)]));
    expectSelected(images, notes, used, [present(images[10], 'images[10]')]);
  });

  it("keeps two packs' images of one environment id, each its own pack's newest: the repository names the pack (3d-modeler R5)", () => {
    // two packs declaring one environment id (as `modeler_3d` and `suite_modeler_3d` did until
    // nonneural-3d-modeler-removal), the same lock with different checks/: two digests.
    const suite = version(envRepository('suite_modeler_3d', 'csg'), 41, 72);
    const reference = version(envRepository('modeler_3d', 'csg'), 42, 1);
    expect([suite.repository, reference.repository]).toEqual([
      'asha-env-suite_modeler_3d-csg',
      'asha-env-modeler_3d-csg',
    ]);
    expect(selectPrunable([suite, reference], new Set(), NOW.getTime(), KEEP_NONE)).toEqual([]);
    // Named by the environment alone, they were two versions of one repository, and the older pack's was removed.
    const shared = (v: ImageVersion): ImageVersion => ({ ...v, repository: 'asha-env-csg' });
    expect(selectPrunable([shared(suite), shared(reference)], new Set(), NOW.getTime(), KEEP_NONE)).toEqual([
      shared(suite),
    ]);
  });

  it("never selects a version the keep set names, whatever its age: the installed tag, older than its repository's newest, kept; the newest kept as ever; an older unneeded one removed (R2 (g), fx-g)", () => {
    const images = [fxgOlder, fxgNeeded, fxgStale];
    // The defect: without the keep set, the installed tag is not the newest, older than 24 h and unused: removed.
    expect(selectPrunable(images, new Set(), NOW.getTime(), KEEP_NONE).map(ref)).toEqual([
      ref(fxgOlder),
      ref(fxgNeeded),
    ]);
    const keep: PruneKeep = { refs: new Set([ref(fxgNeeded)]), repositories: new Set() };
    expect(ref(fxgNeeded)).toBe(`asha-env-suite_blank_video_generation-videofx:${vhex(51)}`);
    expect(selectPrunable(images, new Set(), NOW.getTime(), keep).map(ref)).toEqual([ref(fxgOlder)]);
    // A repository kept whole (a pack whose digest did not read): none of its versions; another repository as ever.
    const whole: PruneKeep = { refs: new Set(), repositories: new Set([FXG]) };
    const other = [version('asha-image-x', 60, 72), version('asha-image-x', 61, 1)];
    expect(selectPrunable([...images, ...other], new Set(), NOW.getTime(), whole).map(ref)).toEqual([
      ref(present(other[0], 'other[0]')),
    ]);
  });

  it('selects nothing from no versions, and is a pure function of its arguments (the input is not reordered)', () => {
    expect(selectPrunable([], new Set(), NOW.getTime(), KEEP_NONE)).toEqual([]);
    const copy = [...Q1B];
    selectPrunable(copy, Q1B_USED, NOW.getTime(), KEEP_NONE);
    expect(copy).toEqual(Q1B);
  });
});

/** `docker image ls --format '{{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.CreatedAt}}'` of these versions, as UTC. */
const listing = (versions: readonly ImageVersion[]) =>
  versions
    .map((v) => {
      const iso = new Date(v.created).toISOString();
      return `${v.repository}\t${v.tag}\t${v.id}\t${iso.slice(0, 10)} ${iso.slice(11, 19)} +0000 UTC`;
    })
    .join('\n') + '\n';
/** `docker image inspect --format '{{.Id}}\t{{.Created}}\t{{json .Config.Labels}}'` of these versions. */
const inspection = (versions: readonly ImageVersion[]) =>
  versions
    .map((v) => `${v.id}\t${new Date(v.created).toISOString()}\t${JSON.stringify({ 'asha.source': v.source })}`)
    .join('\n') + '\n';
const LIST_CMD = [
  'docker',
  'image',
  'ls',
  '--no-trunc',
  '--filter',
  'reference=asha-*',
  '--format',
  '{{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.CreatedAt}}',
];
const INSPECT_CMD = ['docker', 'image', 'inspect', '--format', '{{.Id}}\t{{.Created}}\t{{json .Config.Labels}}'];
const PRUNE_SSH = ['colima', 'ssh', '--profile', 'default', '--', 'sudo', 'sh', '-c', PRUNE_LOCK_SCRIPT];
/** Docker's own words for each tag it removes. */
const untagged = (tags: readonly string[]) =>
  tags.map((t) => `Untagged: ${t}\nDeleted: sha256:${'f'.repeat(64)}`).join('\n') + '\n';

describe('ColimaRuntime.pruneImages (debt-paydown-2 R1–R4, A2)', () => {
  // The prune's bounds and its ms come from Date.now(): frozen at NOW, and advanced only by takesTime, both are exact
  // (R1-ASR-007, R1-REL-001).
  freezeDate();
  const R = 'asha-image-default-image';
  const old1 = version(R, 1, 72);
  const old2 = version(R, 2, 48);
  const used = version(R, 3, 40);
  const young = version(R, 4, 10);
  const newest = version(R, 5, 1);
  const other = version('asha-harness-module-base', 6, 1);

  /**
   * A runner that answers a whole prune: status, the session, the listing (of `listed`), two containers, the inspect
   * and the rm.
   */
  function pruneRunner(
    rmAnswers: ReturnType<typeof ok>[] = [ok(untagged([ref(old1), ref(old2)]))],
    listed: readonly ImageVersion[] = [old1, old2, used, young, newest, other],
  ) {
    return new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', ok(listing(listed)))
      .on('docker ps', ok('c1\nc2\n'))
      .on('docker container inspect', ok(`${used.id}\nsha256:${'0'.repeat(64)}\n`))
      .on('docker image inspect', ok(inspection([newest, old1, old2, used])))
      .on('docker image rm', ...rmAnswers);
  }
  /** A whole prune of pruneRunner's listing, each command as it runs: its command and arguments. */
  const WHOLE_PRUNE = [
    ['colima', 'status', '--profile', 'default', '--json'],
    PRUNE_SSH,
    LIST_CMD,
    ['docker', 'ps', '--all', '--quiet', '--no-trunc'],
    ['docker', 'container', 'inspect', '--format', '{{.Image}}', 'c1', 'c2'],
    // The newest of the repository with old versions, and its versions listed more than 24 h and 1 s old: not the
    // young one, nor the other repository's lone newest.
    [...INSPECT_CMD, ref(newest), ref(old1), ref(old2), ref(used)],
    ['docker', 'image', 'rm', ref(old1), ref(old2)],
  ];
  /**
   * WHOLE_PRUNE's options when each command takes 250 ms (takesTime): each bounded by the time left of the prune's
   * 10 s, docker pointed at colima's socket. The session opens 250 ms in, and is not itself timed by takesTime.
   */
  const WHOLE_PRUNE_BOUNDS = [
    { timeoutMs: 10_000 },
    { timeoutMs: 9_750 },
    { timeoutMs: 9_750, env: { DOCKER_HOST: SOCKET } },
    { timeoutMs: 9_500, env: { DOCKER_HOST: SOCKET } },
    { timeoutMs: 9_250, env: { DOCKER_HOST: SOCKET } },
    { timeoutMs: 9_000, env: { DOCKER_HOST: SOCKET } },
    { timeoutMs: 8_750, env: { DOCKER_HOST: SOCKET } },
  ];
  /** A prune that lists and finds nothing old, each command taking 250 ms: status, the session and the listing. */
  const LISTED_ONLY = [
    call('colima', ['status', '--profile', 'default', '--json'], { timeoutMs: 10_000 }),
    call('colima', PRUNE_SSH.slice(1), { timeoutMs: 9_750 }),
    call('docker', LIST_CMD.slice(1), { timeoutMs: 9_750, env: { DOCKER_HOST: SOCKET } }),
  ];
  /** WHOLE_PRUNE as the runner records it: each command with its options from `bounds`, in order. */
  const wholePrune = (bounds: readonly RecordedCommand['options'][]) =>
    WHOLE_PRUNE.map(([command, ...args], i) =>
      call(present(command, 'WHOLE_PRUNE command'), args, present(bounds[i], `bounds[${String(i)}]`)),
    );
  /** Each command's bound when no time passes (Date frozen, no command taking any): the prune's whole 10 s. */
  const AT_10S = [
    { timeoutMs: 10_000 },
    { timeoutMs: 10_000 },
    { timeoutMs: 10_000, env: { DOCKER_HOST: SOCKET } },
    { timeoutMs: 10_000, env: { DOCKER_HOST: SOCKET } },
    { timeoutMs: 10_000, env: { DOCKER_HOST: SOCKET } },
    { timeoutMs: 10_000, env: { DOCKER_HOST: SOCKET } },
    { timeoutMs: 10_000, env: { DOCKER_HOST: SOCKET } },
  ];
  /** colima status, the prune's session, and a docker command, as recorded when no time passes: bounded at 10 s. */
  const STATUS_10S = call('colima', ['status', '--profile', 'default', '--json'], { timeoutMs: 10_000 });
  const SESSION_10S = call('colima', PRUNE_SSH.slice(1), { timeoutMs: 10_000 });
  const docker10s = (...args: string[]) => call('docker', args, { timeoutMs: 10_000, env: { DOCKER_HOST: SOCKET } });
  const LIST_10S = docker10s(...LIST_CMD.slice(1));
  const PS_10S = docker10s('ps', '--all', '--quiet', '--no-trunc');
  /**
   * What a prune launched and attached through the runtime's other two doubles (recorded()): nothing — it runs its
   * commands through the runner alone.
   */
  const launchedBy = (parts: Parameters<typeof recorded>[0]) => {
    const { launched, attached } = recorded(parts);
    return { launched, attached };
  };
  const NOTHING_LAUNCHED = { launched: [], attached: [] };
  /** The images lock taken and released by one prune. */
  const TAKEN_AND_RELEASED = [`take ${IMAGES_LOCK_FILE}`, `release ${IMAGES_LOCK_FILE}`];
  /** A prune_failed entry as logged, its error compared whole on its own (whole()). */
  const pruneFailed = (removed: string[], reason?: 'timeout') => ({
    level: 'error',
    event: 'image.prune_failed',
    fields: { ...(reason === undefined ? {} : { reason }), removed, error: expect.any(Error) as Error },
  });

  it("runs exactly: colima status, R3's prune script in one session, the filtered listing, docker ps, docker container inspect, docker image inspect of the candidates only, docker image rm; then closes the session and logs image.pruned with exactly removed, kept and ms", async () => {
    const runner = pruneRunner();
    takesTime(runner, 250);
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(parts)).toEqual(NOTHING_LAUNCHED);
    expect(PRUNE_LOCK_SCRIPT).toBe(
      'exec 8>/run/asha-images.lock; flock -x -n 8 || { echo busy; exit 5; }; echo locked; read _ || true',
    );
    expect(runner.calls.map((c) => [c.command, ...c.args])).toEqual(WHOLE_PRUNE);
    // Every command bounded by the time left of the prune's 10 s (each one before it took 250 ms), docker pointed at
    // colima's socket.
    expect(runner.calls.map((c) => c.options)).toEqual(WHOLE_PRUNE_BOUNDS);
    expect(runner.locks.events).toEqual([`take ${IMAGES_LOCK_FILE}`, `release ${IMAGES_LOCK_FILE}`]);
    // Six commands of 250 ms each.
    expect(logger.entries).toEqual([
      {
        level: 'info',
        event: 'image.pruned',
        fields: { removed: [ref(old1), ref(old2)], kept: 4, ms: 1_500 },
      },
    ]);
    expect(Object.keys(entryAt(logger, 0).fields)).toEqual(['removed', 'kept', 'ms']);
  });

  it('bounds a command at 1 ms once no time is left of its 10 s, never at 0 or less (R4): commands of 4 s each', async () => {
    const runner = pruneRunner();
    takesTime(runner, 4_000);
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(parts)).toEqual(NOTHING_LAUNCHED);
    expect(runner.calls.map((c) => [c.command, ...c.args])).toEqual(WHOLE_PRUNE);
    // Each bound is the time left before its command took its 4 s: 10 000, then 6 000, 2 000, and then none.
    expect(runner.calls.map((c) => c.options)).toEqual([
      { timeoutMs: 10_000 },
      { timeoutMs: 6_000 },
      { timeoutMs: 6_000, env: { DOCKER_HOST: SOCKET } },
      { timeoutMs: 2_000, env: { DOCKER_HOST: SOCKET } },
      { timeoutMs: 1, env: { DOCKER_HOST: SOCKET } },
      { timeoutMs: 1, env: { DOCKER_HOST: SOCKET } },
      { timeoutMs: 1, env: { DOCKER_HOST: SOCKET } },
    ]);
    expect(runner.locks.events).toEqual([`take ${IMAGES_LOCK_FILE}`, `release ${IMAGES_LOCK_FILE}`]);
    // The scripted commands answer whatever their bound: six of 4 s each.
    expect(logger.entries).toEqual([
      {
        level: 'info',
        event: 'image.pruned',
        fields: { removed: [ref(old1), ref(old2)], kept: 4, ms: 24_000 },
      },
    ]);
  });

  it('a build holding the images lock: busy, no other command, image.prune_skipped "a build holds the image lock"', async () => {
    const runner = pruneRunner();
    runner.locks.shared = 1;
    const parts = setup(runner);
    await parts.runtime.pruneImages(KEEP_NONE);
    expect(recorded(parts)).toEqual({
      calls: [STATUS_10S, SESSION_10S],
      entries: [{ level: 'info', event: 'image.prune_skipped', fields: { reason: 'a build holds the image lock' } }],
      launched: [],
      attached: [],
    });
    expect(runner.locks.events).toEqual([`busy ${IMAGES_LOCK_FILE}`]);
  });

  it('colima not running, or not installed: no ssh, image.prune_skipped naming why', async () => {
    const stopped = new LockingRunner().on('colima status', fail(1, 'colima is not running'));
    const a = setup(stopped);
    await a.runtime.pruneImages(KEEP_NONE);
    expect(recorded(a)).toEqual({
      calls: [STATUS_10S],
      entries: [
        { level: 'info', event: 'image.prune_skipped', fields: { reason: 'colima profile default is not running' } },
      ],
      launched: [],
      attached: [],
    });
    const absent = new LockingRunner().on('colima status', 'not-found');
    const b = setup(absent);
    await b.runtime.pruneImages(KEEP_NONE);
    expect(recorded(b)).toEqual({
      calls: [STATUS_10S],
      entries: [{ level: 'info', event: 'image.prune_skipped', fields: { reason: 'colima is not installed' } }],
      launched: [],
      attached: [],
    });
    expect([stopped.locks.events, absent.locks.events]).toEqual([[], []]);
  });

  it('nothing old: the listing only, nothing inspected or removed, image.pruned with removed [] and every version kept', async () => {
    const runner = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', ok(listing([young, newest, other])));
    takesTime(runner, 250);
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(parts)).toEqual(NOTHING_LAUNCHED);
    expect(runner.calls).toEqual(LISTED_ONLY);
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
    // colima status and the listing, 250 ms each.
    expect(logger.entries).toEqual([
      { level: 'info', event: 'image.pruned', fields: { removed: [], kept: 3, ms: 500 } },
    ]);
  });

  it("keeps the versions its keep set names (R2 (g), fx-g): the installed tag older than its repository's newest is neither listed old nor removed; an older unneeded one is", async () => {
    const keep: PruneKeep = { refs: new Set([ref(fxgNeeded)]), repositories: new Set() };
    const runner = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', ok(listing([fxgOlder, fxgNeeded, fxgStale])))
      .on('docker ps', ok(''))
      .on('docker image inspect', ok(inspection([fxgStale, fxgOlder])))
      .on('docker image rm', ok(untagged([ref(fxgOlder)])));
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(keep);
    // The kept tag is not a candidate: inspected are the newest and the one old version, and that one alone removed.
    expect(runner.calls.map((c) => [c.command, ...c.args])).toEqual([
      ['colima', 'status', '--profile', 'default', '--json'],
      PRUNE_SSH,
      LIST_CMD,
      ['docker', 'ps', '--all', '--quiet', '--no-trunc'],
      [...INSPECT_CMD, ref(fxgStale), ref(fxgOlder)],
      ['docker', 'image', 'rm', ref(fxgOlder)],
    ]);
    expect(logger.entries).toEqual([
      { level: 'info', event: 'image.pruned', fields: { removed: [ref(fxgOlder)], kept: 2, ms: 0 } },
    ]);
  });

  it('a keep set naming every old version: the listing only, nothing inspected or removed (R2 (g))', async () => {
    const keep: PruneKeep = { refs: new Set([ref(fxgNeeded)]), repositories: new Set() };
    const runner = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', ok(listing([fxgNeeded, fxgStale])));
    takesTime(runner, 250);
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(keep);
    expect(runner.calls).toEqual(LISTED_ONLY);
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
    expect(logger.entries).toEqual([
      { level: 'info', event: 'image.pruned', fields: { removed: [], kept: 2, ms: 500 } },
    ]);
  });

  it("one tag refused by Docker (a container created since the listing): image.prune_refused naming it with Docker's message, the rest removed", async () => {
    const conflict = `Error response from daemon: conflict: unable to delete ${ref(old2)} (must be forced) - container 4ee4dc956f92 is using its referenced image 8a67c8c79805`;
    const runner = pruneRunner([{ code: 1, stdout: untagged([ref(old1)]), stderr: `${conflict}\n` }]);
    takesTime(runner, 250);
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(parts)).toEqual(NOTHING_LAUNCHED);
    // The whole prune, each command once: the refused tag's rm is not retried.
    expect(runner.calls.map((c) => [c.command, ...c.args])).toEqual(WHOLE_PRUNE);
    expect(runner.calls.map((c) => c.options)).toEqual(WHOLE_PRUNE_BOUNDS);
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
    expect(logger.entries).toEqual([
      { level: 'warn', event: 'image.prune_refused', fields: { tag: ref(old2), message: conflict } },
      {
        level: 'info',
        event: 'image.pruned',
        fields: { removed: [ref(old1)], kept: 5, ms: 1_500 },
      },
    ]);
  });

  it('a docker image rm failing otherwise: image.prune_failed with the error and the tags removed before it; the session closed', async () => {
    const runner = pruneRunner([
      { code: 1, stdout: untagged([ref(old1)]), stderr: 'Error response from daemon: some other failure\n' },
    ]);
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(parts)).toEqual(NOTHING_LAUNCHED);
    expect(logger.entries).toEqual([pruneFailed([ref(old1)])]);
    expect(whole(entryAt(logger, 0).fields['error'])).toEqual(
      runtimeError('docker image rm of 2 version(s) exited 1:\nError response from daemon: some other failure'),
    );
    // The whole prune, each command once: the failed rm is neither retried nor forced.
    expect(runner.calls).toEqual(wholePrune(AT_10S));
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
  });

  it('a docker image rm exiting non-zero with nothing on stderr, or leaving a tag of its call neither removed nor refused, fails the prune naming it, never image.pruned; the session closed (the cleanup review R1-DESIGN-023)', async () => {
    const conflict = `Error response from daemon: conflict: unable to delete ${ref(old1)} (must be forced) - container 4ee4dc956f92 is using its referenced image 8a67c8c79805`;
    for (const [rm, entries, message] of [
      // Nothing on stderr: one tag removed, the other neither removed nor refused.
      [
        { code: 1, stdout: untagged([ref(old1)]), stderr: '' },
        [pruneFailed([ref(old1)])],
        `docker image rm of 2 version(s) exited 1 with nothing on stderr and no removal or refusal of ${ref(old2)}`,
      ],
      // Nothing on stderr, though every tag was removed: the exit is still unexplained.
      [
        { code: 1, stdout: untagged([ref(old1), ref(old2)]), stderr: '' },
        [pruneFailed([ref(old1), ref(old2)])],
        'docker image rm of 2 version(s) exited 1 with nothing on stderr',
      ],
      // One tag refused, the other neither removed nor refused.
      [
        { code: 1, stdout: '', stderr: `${conflict}\n` },
        [
          { level: 'warn', event: 'image.prune_refused', fields: { tag: ref(old1), message: conflict } },
          pruneFailed([]),
        ],
        `docker image rm of 2 version(s) exited 1 with no removal or refusal of ${ref(old2)}`,
      ],
    ] as const) {
      const runner = pruneRunner([rm]);
      const parts = setup(runner);
      const { runtime, logger } = parts;
      await runtime.pruneImages(KEEP_NONE);
      expect(launchedBy(parts)).toEqual(NOTHING_LAUNCHED);
      expect(logger.entries, message).toEqual(entries);
      expect(whole(entryAt(logger, entries.length - 1).fields['error']), message).toEqual(runtimeError(message));
      expect(runner.calls, message).toEqual(wholePrune(AT_10S));
      expect(runner.locks.events, message).toEqual(TAKEN_AND_RELEASED);
    }
  });

  it('a container removed since docker ps (Docker: "No such container: <listed id>") uses no image, and the prune goes on; any other inspect failure fails it', async () => {
    const gone = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', ok(listing([old1, old2, used, young, newest, other])))
      .on('docker ps', ok('c1\nc2\n'))
      .on('docker container inspect', {
        code: 1,
        stdout: `${used.id}\n`,
        stderr: 'Error response from daemon: No such container: c2\n',
      })
      .on('docker image inspect', ok(inspection([newest, old1, old2, used])))
      .on('docker image rm', ok(untagged([ref(old1), ref(old2)])));
    takesTime(gone, 250);
    const a = setup(gone);
    await a.runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(a)).toEqual(NOTHING_LAUNCHED);
    expect(a.logger.entries).toEqual([
      {
        level: 'info',
        event: 'image.pruned',
        fields: { removed: [ref(old1), ref(old2)], kept: 4, ms: 1_500 },
      },
    ]);
    // The whole prune, each command once, bounded by the time left.
    expect([gone.calls, gone.locks.events]).toEqual([wholePrune(WHOLE_PRUNE_BOUNDS), TAKEN_AND_RELEASED]);
    for (const [stderr, shown] of [
      ['Error response from daemon: No such container: c9\n', 'Error response from daemon: No such container: c9'],
      ['Error response from daemon: Cannot connect\n', 'Error response from daemon: Cannot connect'],
      ['', ''],
    ] as const) {
      const broken = new LockingRunner()
        .on('colima status', ok(STATUS))
        .on('docker image ls', ok(listing([old1, newest])))
        .on('docker ps', ok('c1\nc2\n'))
        .on('docker container inspect', { code: 1, stdout: '', stderr });
      const b = setup(broken);
      await b.runtime.pruneImages(KEEP_NONE);
      expect(launchedBy(b)).toEqual(NOTHING_LAUNCHED);
      expect(b.logger.entries, JSON.stringify(stderr)).toEqual([pruneFailed([])]);
      expect(whole(entryAt(b.logger, 0).fields['error']), JSON.stringify(stderr)).toEqual(
        runtimeError(`docker container inspect of 2 container(s) failed:\n${shown}`),
      );
      // Up to the failed inspect, and nothing after it: no image inspected or removed.
      expect([broken.calls, broken.locks.events], JSON.stringify(stderr)).toEqual([
        [
          STATUS_10S,
          SESSION_10S,
          LIST_10S,
          PS_10S,
          docker10s('container', 'inspect', '--format', '{{.Image}}', 'c1', 'c2'),
        ],
        TAKEN_AND_RELEASED,
      ]);
    }
  });

  it('the session ending non-zero after the removal, a "busy" that does not exit 5, and an rm that exits 0 without untagging a tag each fail the prune (review finding 1)', async () => {
    // The session fails after the work: the removal stands, the prune is a failure naming the session.
    const late = pruneRunner();
    const stream = late.stream.bind(late);
    late.stream = async (command, args, options) => {
      const result = await stream(command, args, options);
      return args.includes(PRUNE_LOCK_SCRIPT) ? colimaExit(255) : result;
    };
    const a = setup(late);
    await a.runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(a)).toEqual(NOTHING_LAUNCHED);
    expect(a.logger.entries).toEqual([pruneFailed([ref(old1), ref(old2)])]);
    expect(whole(entryAt(a.logger, 0).fields['error'])).toEqual(
      runtimeError(`the image prune's lock session exited 255: ${colimaExit(255).stderr.trimEnd()}`),
    );
    // The whole prune ran, its rm once, before the session ended.
    expect([late.calls, late.locks.events]).toEqual([wholePrune(AT_10S), TAKEN_AND_RELEASED]);
    // "busy" printed, but the session ended otherwise than flock's exit 5: a failure, not a skip.
    const odd = pruneRunner();
    odd.locks.shared = 1;
    const oddStream = odd.stream.bind(odd);
    odd.stream = async (command, args, options) => {
      const result = await oddStream(command, args, options);
      return args.includes(PRUNE_LOCK_SCRIPT) ? colimaExit(3) : result;
    };
    const b = setup(odd);
    await b.runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(b)).toEqual(NOTHING_LAUNCHED);
    expect(b.logger.entries).toEqual([pruneFailed([])]);
    expect(whole(entryAt(b.logger, 0).fields['error'])).toEqual(
      runtimeError(
        `the image prune's lock session ended before "locked": colima ssh exited 3: ${colimaExit(3).stderr.trimEnd()}`,
      ),
    );
    // Its status and its session, and nothing listed.
    expect([odd.calls, odd.locks.events]).toEqual([[STATUS_10S, SESSION_10S], [`busy ${IMAGES_LOCK_FILE}`]]);
    // docker image rm exits 0 but untags only one of two.
    const quiet = pruneRunner([ok(untagged([ref(old1)]))]);
    const c = setup(quiet);
    await c.runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(c)).toEqual(NOTHING_LAUNCHED);
    expect(c.logger.entries).toEqual([pruneFailed([ref(old1)])]);
    expect(whole(entryAt(c.logger, 0).fields['error'])).toEqual(
      runtimeError(`docker image rm exited 0 and did not report removing ${ref(old2)}`),
    );
    // The whole prune, its rm once: not retried for the tag it left.
    expect([quiet.calls, quiet.locks.events]).toEqual([wholePrune(AT_10S), TAKEN_AND_RELEASED]);
  });

  it('the session failing (rejecting) once the work is done: image.prune_failed naming it, the removal standing, the failure its cause (R4)', async () => {
    const runner = pruneRunner();
    const broken = new Error('signal: broken pipe');
    const stream = runner.stream.bind(runner);
    runner.stream = async (command, args, options) => {
      const result = await stream(command, args, options);
      if (args.includes(PRUNE_LOCK_SCRIPT)) throw broken;
      return result;
    };
    const parts = setup(runner);
    await parts.runtime.pruneImages(KEEP_NONE);
    // The whole prune ran, its rm once, before the session failed: the tags it removed are named.
    expect(recorded(parts)).toStrictEqual({
      calls: wholePrune(AT_10S),
      entries: [pruneFailed([ref(old1), ref(old2)])],
      launched: [],
      attached: [],
    });
    const error = entryAt(parts.logger, 0).fields['error'];
    expect(whole(error)).toEqual({
      ...runtimeError("the image prune's lock session failed: signal: broken pipe"),
      cause: broken,
    });
    // The very failure the session had, never another of the same kind.
    expect((error as Error).cause).toBe(broken);
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
  });

  it("a refusal naming a tag outside the call is not a refusal of it; a command killed at the time left is logged reason 'timeout' (review findings 15, 10)", async () => {
    const stray = pruneRunner([
      {
        code: 1,
        stdout: untagged([ref(old1), ref(old2)]),
        stderr:
          'Error response from daemon: conflict: unable to delete asha-image-other:x (must be forced) - container 1 is using its referenced image 2\n',
      },
    ]);
    const a = setup(stray);
    await a.runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(a)).toEqual(NOTHING_LAUNCHED);
    // No image.prune_refused: the line is the failure.
    expect(a.logger.entries).toEqual([pruneFailed([ref(old1), ref(old2)])]);
    expect(whole(entryAt(a.logger, 0).fields['error'])).toEqual(
      runtimeError(
        'docker image rm of 2 version(s) exited 1:\nError response from daemon: conflict: unable to delete asha-image-other:x (must be forced) - container 1 is using its referenced image 2',
      ),
    );
    expect([stray.calls, stray.locks.events]).toEqual([wholePrune(AT_10S), TAKEN_AND_RELEASED]);
    const timedOut = new CommandTimedOut('docker', ['image', 'ls'], 9_000);
    const slow = new LockingRunner().on('colima status', ok(STATUS)).on('docker image ls', timedOut);
    const b = setup(slow);
    await b.runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(b)).toEqual(NOTHING_LAUNCHED);
    expect(b.logger.entries).toEqual([pruneFailed([], 'timeout')]);
    // The command's own timeout, as it was thrown.
    expect(entryAt(b.logger, 0).fields['error']).toBe(timedOut);
    expect([slow.calls, slow.locks.events]).toEqual([[STATUS_10S, SESSION_10S, LIST_10S], TAKEN_AND_RELEASED]);
  });

  it("inspects no version listed 24 h and 1 s old or less (the listing's one-second margin, R2), and pruneRepository narrows what is considered (A6's test-only property)", async () => {
    const edge = { ...version(R, 7, 0), created: NOW.getTime() - 86_401_000 };
    const runner = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', ok(listing([edge, newest])));
    takesTime(runner, 250);
    const a = setup(runner);
    await a.runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(a)).toEqual(NOTHING_LAUNCHED);
    // colima status, the session and the listing: nothing inspected.
    expect(runner.calls).toEqual(LISTED_ONLY);
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
    expect(a.logger.entries).toEqual([
      { level: 'info', event: 'image.pruned', fields: { removed: [], kept: 2, ms: 500 } },
    ]);
    // Only the scoped repository is considered: the other's old version is neither inspected nor removed.
    const otherOld = version('asha-image-other', 8, 72);
    const scoped = pruneRunner(
      [ok(untagged([ref(old1), ref(old2)]))],
      [old1, old2, used, young, newest, otherOld, version('asha-image-other', 9, 1)],
    );
    takesTime(scoped, 250);
    const logger = new RecordingLogger();
    const launcher = new FakeLauncher();
    const interactive = new FakeInteractive();
    const runtime = new ColimaRuntime({
      runner: scoped,
      launcher,
      interactive,
      logger,
      profile: 'default',
      homeId: HOME_ID,
      clock: () => NOW,
      machine: () => MACHINE,
      pruneRepository: new RegExp(`^${R}$`),
    });
    await runtime.pruneImages(KEEP_NONE);
    expect(launchedBy({ runner: scoped, logger, launcher, interactive })).toEqual(NOTHING_LAUNCHED);
    // The whole prune of R alone: the inspect names its four versions and no asha-image-other one.
    expect(scoped.calls.map((c) => [c.command, ...c.args])).toEqual(WHOLE_PRUNE);
    expect(scoped.calls.map((c) => c.options)).toEqual(WHOLE_PRUNE_BOUNDS);
    expect(scoped.locks.events).toEqual(TAKEN_AND_RELEASED);
    expect(logger.entries).toEqual([
      {
        level: 'info',
        event: 'image.pruned',
        fields: { removed: [ref(old1), ref(old2)], kept: 3, ms: 1_500 },
      },
    ]);
  });

  it('a listing exiting 1: image.prune_failed naming it, nothing removed, the session closed', async () => {
    const runner = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', fail(1, 'Cannot connect to the Docker daemon'));
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(parts)).toEqual(NOTHING_LAUNCHED);
    expect(runner.calls).toEqual([
      call('colima', ['status', '--profile', 'default', '--json'], { timeoutMs: 10_000 }),
      call('colima', PRUNE_SSH.slice(1), { timeoutMs: 10_000 }),
      call('docker', LIST_CMD.slice(1), { timeoutMs: 10_000, env: { DOCKER_HOST: SOCKET } }),
    ]);
    expect(logger.entries).toEqual([pruneFailed([])]);
    expect(whole(entryAt(logger, 0).fields['error'])).toEqual(
      runtimeError('docker image ls failed:\n\nCannot connect to the Docker daemon'),
    );
    expect(runner.locks.events).toEqual([`take ${IMAGES_LOCK_FILE}`, `release ${IMAGES_LOCK_FILE}`]);
  });

  it('a docker ps exiting non-zero fails the prune, never read as no container using an image (R2 (f), R4): nothing inspected or removed, the session closed', async () => {
    const runner = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', ok(listing([old1, old2, used, young, newest, other])))
      .on('docker ps', fail(1, 'Cannot connect to the Docker daemon\n'));
    const parts = setup(runner);
    await parts.runtime.pruneImages(KEEP_NONE);
    // Up to docker ps, and nothing after it: no container's image read, no version inspected or removed.
    expect(recorded(parts)).toStrictEqual({
      calls: [STATUS_10S, SESSION_10S, LIST_10S, PS_10S],
      entries: [pruneFailed([])],
      launched: [],
      attached: [],
    });
    expect(whole(entryAt(parts.logger, 0).fields['error'])).toEqual(
      runtimeError('docker ps failed:\nCannot connect to the Docker daemon'),
    );
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
  });

  it('a listing line it cannot read fails the prune, never read as no versions', async () => {
    const runner = new LockingRunner().on('colima status', ok(STATUS)).on('docker image ls', ok('asha-image-x\tabc\n'));
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(parts)).toEqual(NOTHING_LAUNCHED);
    expect(logger.entries).toEqual([pruneFailed([])]);
    expect(whole(entryAt(logger, 0).fields['error'])).toEqual(
      runtimeError('docker image ls printed a line the prune cannot read: "asha-image-x\\tabc"'),
    );
    // Up to the listing, and nothing after it.
    expect([runner.calls, runner.locks.events]).toEqual([[STATUS_10S, SESSION_10S, LIST_10S], TAKEN_AND_RELEASED]);
  });

  it('a session that ends before "locked" (not "busy"): image.prune_failed, nothing listed', async () => {
    const runner = pruneRunner();
    runner.pruneAnswer = 255;
    const parts = setup(runner);
    await parts.runtime.pruneImages(KEEP_NONE);
    // An error, with nothing removed and no reason: not a timeout.
    expect(recorded(parts)).toStrictEqual({
      calls: [STATUS_10S, SESSION_10S],
      entries: [pruneFailed([])],
      launched: [],
      attached: [],
    });
    expect(whole(entryAt(parts.logger, 0).fields['error'])).toEqual(
      runtimeError(
        `the image prune's lock session ended before "locked": colima ssh exited 255: ${colimaExit(255).stderr.trimEnd()}`,
      ),
    );
    expect(runner.locks.events).toEqual([]);
  });

  it('a session that fails before "locked" (colima itself could not run): image.prune_failed naming it, the failure its cause, nothing listed', async () => {
    const runner = pruneRunner();
    const spawn = new Error('spawn colima EAGAIN');
    const stream = runner.stream.bind(runner);
    runner.stream = (command, args, options) => {
      if (!args.includes(PRUNE_LOCK_SCRIPT)) return stream(command, args, options);
      runner.calls.push({ command, args, options: { timeoutMs: options.timeoutMs } });
      return Promise.reject(spawn);
    };
    const parts = setup(runner);
    await parts.runtime.pruneImages(KEEP_NONE);
    // An error, with nothing removed and no reason: not a timeout.
    expect(recorded(parts)).toStrictEqual({
      calls: [STATUS_10S, SESSION_10S],
      entries: [pruneFailed([])],
      launched: [],
      attached: [],
    });
    const error = entryAt(parts.logger, 0).fields['error'];
    expect(whole(error)).toEqual({
      ...runtimeError(`the image prune's lock session ended before "locked": colima ssh failed: spawn colima EAGAIN`),
      cause: spawn,
    });
    // The very failure the session had, never another of the same kind.
    expect((error as Error).cause).toBe(spawn);
  });

  it('a docker image inspect of the candidates that fails: image.prune_failed naming it and how many it inspected, nothing removed, the session closed', async () => {
    const runner = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', ok(listing([old1, old2, used, young, newest, other])))
      .on('docker ps', ok(''))
      .on('docker image inspect', fail(1, `Error response from daemon: No such image: ${ref(old2)}\n`));
    const parts = setup(runner);
    await parts.runtime.pruneImages(KEEP_NONE);
    // No containers: no container inspect; the candidates' inspect, and nothing removed. An error, with no reason.
    expect(recorded(parts)).toStrictEqual({
      calls: [
        STATUS_10S,
        SESSION_10S,
        LIST_10S,
        PS_10S,
        docker10s(...INSPECT_CMD.slice(1), ref(newest), ref(old1), ref(old2), ref(used)),
      ],
      entries: [pruneFailed([])],
      launched: [],
      attached: [],
    });
    expect(whole(entryAt(parts.logger, 0).fields['error'])).toEqual(
      runtimeError(
        `docker image inspect of 4 version(s) failed:\nError response from daemon: No such image: ${ref(old2)}`,
      ),
    );
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
  });

  it("the work failing and then the session failing as it closes: image.prune_failed naming both, the work's failure its cause", async () => {
    const runner = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', fail(1, 'Cannot connect to the Docker daemon'));
    const stream = runner.stream.bind(runner);
    runner.stream = async (command, args, options) => {
      const result = await stream(command, args, options);
      return args.includes(PRUNE_LOCK_SCRIPT) ? colimaExit(255) : result;
    };
    const parts = setup(runner);
    await parts.runtime.pruneImages(KEEP_NONE);
    // An error, with nothing removed and no reason: not a timeout.
    expect(recorded(parts)).toStrictEqual({
      calls: [STATUS_10S, SESSION_10S, LIST_10S],
      entries: [pruneFailed([])],
      launched: [],
      attached: [],
    });
    const error = entryAt(parts.logger, 0).fields['error'] as Error;
    expect({ ...whole(error), cause: whole(error.cause) }).toEqual({
      ...runtimeError(
        `docker image ls failed:\n\nCannot connect to the Docker daemon; and the image prune's lock session exited 255: ${colimaExit(255).stderr.trimEnd()}`,
      ),
      cause: runtimeError('docker image ls failed:\n\nCannot connect to the Docker daemon'),
    });
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
  });

  it('a runner that never answers: at 10,000 ms the session is killed (the lock released), image.prune_failed reason timeout with nothing removed', async () => {
    const runner = pruneRunner();
    const run = runner.run.bind(runner);
    // The listing never answers.
    runner.run = (command, args, options) => {
      if (args[1] !== 'ls') return run(command, args, options);
      runner.calls.push({ command, args, options });
      return new Promise(() => undefined);
    };
    const parts = setup(runner);
    // Date on the same fake clock as the timers, at NOW: each bound is exactly the time left.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(NOW);
    try {
      const pruned = parts.runtime.pruneImages(KEEP_NONE);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(parts.logger.entries).toEqual([]);
      expect(runner.locks.events).toEqual([`take ${IMAGES_LOCK_FILE}`]);
      await vi.advanceTimersByTimeAsync(1);
      await pruned;
      expect(recorded(parts)).toStrictEqual({
        calls: [STATUS_10S, SESSION_10S, LIST_10S],
        entries: [pruneFailed([], 'timeout')],
        launched: [],
        attached: [],
      });
      expect(whole(entryAt(parts.logger, 0).fields['error'])).toEqual(
        runtimeError('the image prune did not finish within 10000 ms'),
      );
      expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('past its 10 s after a batch was removed: image.prune_failed reason timeout names exactly the tags removed, and no batch is removed after it, whether the bound passes while a docker image rm is waited for or kills it (R4)', async () => {
    const many = Array.from({ length: 55 }, (_, n) => version(R, 100 + n, 100 - n));
    const newest55 = version(R, 99, 1);
    const batch = (from: number, to: number) => many.slice(from, to).map(ref);
    /** A runner whose first docker image rm removes its batch, and whose second answers as `second` says. */
    const removing = (second: 'hang' | CommandTimedOut) => {
      const runner = new LockingRunner()
        .on('colima status', ok(STATUS))
        .on('docker image ls', ok(listing([...many, newest55])))
        .on('docker ps', ok(''))
        .on('docker image inspect', ok(inspection([newest55, ...many])));
      const run = runner.run.bind(runner);
      let rms = 0;
      runner.run = (command, args, options) => {
        if (args[1] !== 'rm') return run(command, args, options);
        runner.calls.push({ command, args, options });
        rms += 1;
        if (rms === 1) return Promise.resolve(ok(untagged(args.slice(2))));
        return second === 'hang' ? new Promise(() => undefined) : Promise.reject(second);
      };
      return runner;
    };
    const calls = [
      STATUS_10S,
      SESSION_10S,
      LIST_10S,
      PS_10S,
      docker10s(...INSPECT_CMD.slice(1), ...[newest55, ...many].map(ref)),
      docker10s('image', 'rm', ...batch(0, 20)),
      docker10s('image', 'rm', ...batch(20, 40)),
    ];

    // The second rm is killed at the time left: the command's own timeout, the same tags removed. On the describe's
    // frozen Date, so every bound is the whole 10 s.
    const killed = new CommandTimedOut('docker', ['image', 'rm'], 10_000);
    const timed = removing(killed);
    const b = setup(timed);
    await b.runtime.pruneImages(KEEP_NONE);
    expect(recorded(b)).toStrictEqual({
      calls,
      entries: [pruneFailed(batch(0, 20), 'timeout')],
      launched: [],
      attached: [],
    });
    expect(entryAt(b.logger, 0).fields['error']).toBe(killed);
    expect(timed.locks.events).toEqual(TAKEN_AND_RELEASED);

    // The second rm never answers: the prune's own 10 s passes while it is waited for. Last, as its timers end the
    // describe's frozen Date.
    const hung = removing('hang');
    const a = setup(hung);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(NOW);
    try {
      const pruned = a.runtime.pruneImages(KEEP_NONE);
      await vi.advanceTimersByTimeAsync(10_000);
      await pruned;
    } finally {
      vi.useRealTimers();
    }
    expect(recorded(a)).toStrictEqual({
      calls,
      entries: [pruneFailed(batch(0, 20), 'timeout')],
      launched: [],
      attached: [],
    });
    expect(whole(entryAt(a.logger, 0).fields['error'])).toEqual(
      runtimeError('the image prune did not finish within 10000 ms'),
    );
    expect(hung.locks.events).toEqual(TAKEN_AND_RELEASED);
  });

  it('removes at most 50 per start, the oldest first, in calls of at most 20 tags', async () => {
    const many = Array.from({ length: 55 }, (_, n) => version(R, 100 + n, 100 - n));
    const newest55 = version(R, 99, 1);
    const all = [...many, newest55];
    const runner = new LockingRunner()
      .on('colima status', ok(STATUS))
      .on('docker image ls', ok(listing(all)))
      .on('docker ps', ok(''))
      .on('docker image inspect', ok(inspection([newest55, ...many])));
    const rmBatches: string[][] = [];
    const run = runner.run.bind(runner);
    runner.run = async (command, args, options) => {
      if (args[1] !== 'rm') return run(command, args, options);
      runner.calls.push({ command, args, options });
      rmBatches.push(args.slice(2));
      return ok(untagged(args.slice(2)));
    };
    // Every command, the removals among them, takes 250 ms.
    takesTime(runner, 250);
    const parts = setup(runner);
    const { runtime, logger } = parts;
    await runtime.pruneImages(KEEP_NONE);
    expect(launchedBy(parts)).toEqual(NOTHING_LAUNCHED);
    expect(rmBatches.map((b) => b.length)).toEqual([20, 20, 10]);
    expect(rmBatches.flat()).toEqual(many.slice(0, 50).map(ref));
    // No containers: no container inspect. Each batch bounded by the time left after the one before it.
    const rm = (batch: number, timeoutMs: number) =>
      call('docker', ['image', 'rm', ...present(rmBatches[batch], 'rmBatches[batch]')], {
        timeoutMs,
        env: { DOCKER_HOST: SOCKET },
      });
    expect(runner.calls).toEqual([
      call('colima', ['status', '--profile', 'default', '--json'], { timeoutMs: 10_000 }),
      call('colima', PRUNE_SSH.slice(1), { timeoutMs: 9_750 }),
      call('docker', LIST_CMD.slice(1), { timeoutMs: 9_750, env: { DOCKER_HOST: SOCKET } }),
      call('docker', ['ps', '--all', '--quiet', '--no-trunc'], { timeoutMs: 9_500, env: { DOCKER_HOST: SOCKET } }),
      call('docker', [...INSPECT_CMD.slice(1), ...[newest55, ...many].map(ref)], {
        timeoutMs: 9_250,
        env: { DOCKER_HOST: SOCKET },
      }),
      rm(0, 9_000),
      rm(1, 8_750),
      rm(2, 8_500),
    ]);
    expect(runner.locks.events).toEqual(TAKEN_AND_RELEASED);
    // Seven commands of 250 ms each; the 50 removed, and the newest and the five past the cap kept.
    expect(logger.entries).toEqual([
      { level: 'info', event: 'image.pruned', fields: { removed: many.slice(0, 50).map(ref), kept: 6, ms: 1_750 } },
    ]);
  });

  it("never beside a build: a prune finds a build's shared lock busy; a build waits for a prune's exclusive lock, then builds (R3)", async () => {
    const locks = new VmLocks();
    // A prune holding the lock: its listing held until the build has asked for its lock. The prune lists only once
    // it holds the lock, so its asking to list is the signal that it holds it, with no wait on the clock (R1-LAT-005).
    let listed!: () => void;
    const listingHeld = new Promise<void>((resolve) => (listed = resolve));
    let listing!: () => void;
    const listingAsked = new Promise<void>((resolve) => (listing = resolve));
    const pruner = new LockingRunner(locks).on('colima status', ok(STATUS)).on('docker image ls', ok(''));
    const pruneRun = pruner.run.bind(pruner);
    pruner.run = async (command, args, options) => {
      if (args[1] === 'ls') {
        listing();
        await listingHeld;
      }
      return pruneRun(command, args, options);
    };
    const builder = new LockingRunner(locks)
      .on(
        'docker image inspect',
        fail(1, 'No such image'),
        fail(1, 'No such image'),
        ok(JSON.stringify({ 'asha.source': DIGEST_A })),
      )
      .on('docker build', ok());
    const prune = setup(pruner);
    const build = await readyRuntime(builder);
    const pruned = prune.runtime.pruneImages(KEEP_NONE);
    await listingAsked;
    expect(locks.events).toEqual([`take ${IMAGES_LOCK_FILE}`]);
    const built = build.runtime.ensureImage({
      repository: 'img',
      contextDir: '/ctx',
      sourceDigest: DIGEST_A,
      labels: {},
    });
    await new Promise((resolve) => setImmediate(resolve));
    // The build's session is open and waiting: it has not shared the lock, nor built.
    expect(builder.calls).toEqual([INSPECT_A, LOCK_SESSION_A]);
    listed();
    await pruned;
    // The build built, under its lock, once the prune had released the images lock.
    expect(await built).toEqual({ tag: TAG_A, status: 'built', labels: { 'asha.source': DIGEST_A } });
    // The prune listed nothing old, removed nothing; the build ran its whole build.
    expect(recorded(prune)).toEqual({
      calls: [STATUS_10S, SESSION_10S, LIST_10S],
      entries: [{ level: 'info', event: 'image.pruned', fields: { removed: [], kept: 0, ms: 0 } }],
      launched: [],
      attached: [],
    });
    expect(recorded(build)).toEqual({
      calls: [INSPECT_A, LOCK_SESSION_A, INSPECT_A, buildA(), INSPECT_A],
      entries: [BUILDING_A],
      launched: [],
      attached: [],
    });
    expect(locks.events).toEqual([
      `take ${IMAGES_LOCK_FILE}`,
      `release ${IMAGES_LOCK_FILE}`,
      `share ${IMAGES_LOCK_FILE}`,
      `take ${imageLockFile('a'.repeat(64))}`,
      `release ${imageLockFile('a'.repeat(64))}`,
      `unshare ${IMAGES_LOCK_FILE}`,
    ]);
    // And a prune while a build holds it shared: busy. The build runs docker build only once it holds the lock shared,
    // so its asking to build is the signal that it holds it.
    let finish!: () => void;
    const holding = new Promise<void>((resolve) => (finish = resolve));
    let building!: () => void;
    const buildAsked = new Promise<void>((resolve) => (building = resolve));
    const builder2 = new LockingRunner(locks).on(
      'docker image inspect',
      fail(1, 'No such image'),
      fail(1, 'No such image'),
      ok(JSON.stringify({ 'asha.source': DIGEST_B })),
    );
    const run2 = builder2.run.bind(builder2);
    builder2.run = async (command, args, options) => {
      if (args[0] === 'build') {
        builder2.calls.push({ command, args, options });
        building();
        await holding;
        return ok();
      }
      return run2(command, args, options);
    };
    const build2 = await readyRuntime(builder2);
    const second = build2.runtime.ensureImage({
      repository: 'img',
      contextDir: '/ctx',
      sourceDigest: DIGEST_B,
      labels: {},
    });
    await buildAsked;
    expect(locks.shared).toBe(1);
    const pruner2 = new LockingRunner(locks).on('colima status', ok(STATUS));
    const p2 = setup(pruner2);
    await p2.runtime.pruneImages(KEEP_NONE);
    // Busy: its status and its session, and nothing more.
    expect(recorded(p2)).toEqual({
      calls: [STATUS_10S, SESSION_10S],
      entries: [{ level: 'info', event: 'image.prune_skipped', fields: { reason: 'a build holds the image lock' } }],
      launched: [],
      attached: [],
    });
    finish();
    expect(await second).toEqual({ tag: TAG_B, status: 'built', labels: { 'asha.source': DIGEST_B } });
    const inspectB = dockerCall('image', 'inspect', '--format', '{{ json .Config.Labels }}', TAG_B);
    expect(recorded(build2)).toEqual({
      calls: [
        inspectB,
        call('colima', ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-c', imageLockScript('b'.repeat(64))], {
          timeoutMs: 1_410_000,
        }),
        inspectB,
        call('docker', ['build', '--network=none', '--label', `asha.source=${DIGEST_B}`, '--tag', TAG_B, '/ctx'], {
          timeoutMs: 600_000,
          env: { DOCKER_HOST: SOCKET },
        }),
        inspectB,
      ],
      entries: [{ level: 'info', event: 'image.building', fields: { tag: TAG_B, sourceDigest: DIGEST_B } }],
      launched: [],
      attached: [],
    });
  });
});

describe("the prune's parsers throw on what they cannot read, never reading it as no versions (debt-paydown-2 R2)", () => {
  const ID = `sha256:${'1'.repeat(64)}`;
  const refs = [
    { repository: 'asha-image-x', tag: vhex(1) },
    { repository: 'asha-image-x', tag: vhex(2) },
  ];

  it('parseImageListing: a row whose time has the shape but is no date', () => {
    const line = `asha-image-x\t${vhex(1)}\t${ID}\t2026-13-45 25:61:61 +0000 UTC`;
    expect(whole(thrownBy(() => parseImageListing(`${line}\n`)))).toEqual(
      runtimeError(`docker image ls printed a time the prune cannot read: ${JSON.stringify(line)}`),
    );
  });

  it('parseImageListing reads each row with its zone offset, and skips an untagged <none> row (R1-SEM-002)', () => {
    const listing = [
      `asha-image-x\t${vhex(1)}\t${ID}\t2026-10-03 05:25:57 -0500 CDT`,
      `asha-image-x\t<none>\t${ID}\t2026-10-03 06:00:00 +0000 UTC`,
      `asha-image-y\t${vhex(2)}\t${ID}\t2026-10-03 15:55:57 +0530 IST`,
      `asha-image-z\t${vhex(3)}\t${ID}\t2026-10-03 10:25:57 +0000`,
      '',
    ].join('\n');
    // 05:25:57 at -05:00, 15:55:57 at +05:30 and 10:25:57 at +00:00 are one instant: 2026-10-03T10:25:57Z.
    const instant = Date.parse('2026-10-03T10:25:57Z') / 1000;
    expect(parseImageListing(listing)).toEqual([
      { repository: 'asha-image-x', tag: vhex(1), createdS: instant },
      { repository: 'asha-image-y', tag: vhex(2), createdS: instant },
      { repository: 'asha-image-z', tag: vhex(3), createdS: instant },
    ]);
  });

  it('parseImageInspect: another count of lines than versions asked for', () => {
    expect(whole(thrownBy(() => parseImageInspect(`${ID}\t2026-10-01T00:00:00Z\tnull\n`, refs)))).toEqual(
      runtimeError('docker image inspect of 2 version(s) printed 1 line(s)'),
    );
  });

  it('parseImageInspect: labels that are not JSON, with the parse error as the cause', () => {
    const bad = `${ID}\t2026-10-01T00:00:00Z\t{"asha.source":`;
    const error = whole(thrownBy(() => parseImageInspect(`${ID}\t2026-10-01T00:00:00Z\tnull\n${bad}\n`, refs)));
    const cause = thrownBy(() => JSON.parse('{"asha.source":'));
    // The cause's class and message both: toEqual alone compares an Error by its message and name.
    expect([error, (error.cause as Error).constructor]).toEqual([
      {
        ...runtimeError(`docker image inspect printed labels that are not JSON: ${JSON.stringify(bad)}`),
        cause,
      },
      SyntaxError,
    ]);
  });

  it.each([
    ['a line of another shape', 'not an inspect line'],
    ['a created time that is no date', `${ID}\tyesterday\t{}`],
    ['labels that are a list', `${ID}\t2026-10-01T00:00:00Z\t["asha.source"]`],
    ['labels that are a string', `${ID}\t2026-10-01T00:00:00Z\t"asha.source"`],
  ])('parseImageInspect: %s', (_label, bad) => {
    expect(whole(thrownBy(() => parseImageInspect(`${bad}\n${ID}\t2026-10-01T00:00:00Z\tnull\n`, refs)))).toEqual(
      runtimeError(`docker image inspect printed a line the prune cannot read: ${JSON.stringify(bad)}`),
    );
  });
});

describe("remoteExitStatus: the VM command's status as colima ssh reports it (probe Q4)", () => {
  it('reads the status colima names on stderr when it exits 1; any other exit is itself; exit 1 without the line is 1', () => {
    for (const status of [0, 1, 4, 5, 6, 255])
      expect(remoteExitStatus(colimaExit(status)), `status ${String(status)}`).toBe(status);
    expect(remoteExitStatus({ code: 1, stderr: 'ssh: connect to host 127.0.0.1 port 50123: Connection refused' })).toBe(
      1,
    );
    expect(remoteExitStatus({ code: 255, stderr: 'level=fatal msg="exit status 5"' })).toBe(255);
  });
});

describe('a removed tag stays local: --pull never and ImageGone (debt-paydown-2 R5, A4)', () => {
  const GONE = `Error response from daemon: No such image: img`;

  it('every create or run of an ensured tag carries --pull never: start, one-shot, runAttached (module, egress proxy), pluginContainer, holder, rollback', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker run', ok(''))
      .on('docker cp', ok(''))
      .on('docker start', ok(''))
      .on('docker rm', ok(''));
    const parts = await readyRuntime(runner);
    const { runtime } = parts;
    const startLog = join(await mkdtemp(join(tmpdir(), 'asha-pull-')), 'a.log');
    runtime.start({ name: 'asha-x', image: 'i:1', env: {}, logFile: startLog, files: [], channelVolume: 'v' });
    // The start's docker create is asked for as the start is called, before it awaits anything.
    const startCreate = dockerCall(
      ...[
        'create',
        '--pull',
        'never',
        '--rm',
        '--name',
        'asha-x',
        '--network',
        `asha-${HOME_ID}`,
        '--dns',
        '192.0.2.1',
      ],
      ...[
        '--add-host',
        'host.docker.internal:192.168.5.2',
        '--label',
        `asha.home=${HOME_ID}`,
        '-v',
        'v:/channel',
        'i:1',
      ],
    );
    expect(runner.calls).toEqual([startCreate]);
    runtime.runAttached({
      name: 'asha-mod-x',
      image: 'm:1',
      network: 'asha-m-1',
      env: {},
      labels: {},
      onStdout: () => undefined,
      onStderrLine: () => undefined,
    });
    const pluginSignal = new AbortController().signal;
    await runtime
      .pluginContainer({
        name: 'asha-plugin-1',
        image: 'p:1',
        network: 'asha-m-2',
        entrypoint: 'cli',
        args: [],
        env: {},
        labels: {},
      })
      .create(pluginSignal);
    const logDir = await mkdtemp(join(tmpdir(), 'asha-pull-'));
    await runtime
      .oneShot({
        name: 'asha-erase-1',
        image: 'i:1',
        args: [],
        logFile: join(logDir, 'o.log'),
        archive: async function* () {
          await Promise.resolve();
          yield Buffer.from('t');
        },
        timeoutMs: 60_000,
        maxStdoutBytes: 64,
      })
      .run();
    await runtime.createHolder({ name: 'asha-h', image: 'i:1', volume: 'v', labels: {} });
    await runtime.rollback({ volume: 'v', image: 'i:1', folder: 'upload-0123456789abcdef' });
    // Every create and run, each once with --pull never right after its subcommand (the rollback's after --rm), and
    // nothing else run, launched or logged.
    expect(recordedAttached(parts)).toEqual({
      calls: [
        startCreate,
        dockerCall(
          ...['create', '--pull', 'never', '--name', 'asha-plugin-1', '--network', 'asha-m-2'],
          ...['--label', `asha.home=${HOME_ID}`, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'],
          ...['--pids-limit', '256', '--cpus', '1', '--memory', '1g', '-e', 'HTTPS_PROXY=http://asha-egress:3128'],
          ...['-e', 'HTTP_PROXY=http://asha-egress:3128', '--entrypoint', 'cli', 'p:1'],
        ),
        dockerCall(
          ...['create', '--pull', 'never', '--name', 'asha-erase-1', '--network', 'none'],
          ...['--label', `asha.home=${HOME_ID}`, 'i:1'],
        ),
        dockerCall('cp', '-a', '-', 'asha-erase-1:/'),
        dockerCall('start', '--attach', 'asha-erase-1'),
        dockerCall(
          ...['create', '--pull', 'never', '--name', 'asha-h', '--network', 'none', '--entrypoint', 'true'],
          ...['-v', 'v:/channel', 'i:1'],
        ),
        dockerCall(
          ...[
            'run',
            '--rm',
            '--pull',
            'never',
            '--network',
            'none',
            '--user',
            '0:0',
            '--label',
            `asha.home=${HOME_ID}`,
          ],
          ...['-v', 'v:/channel', '--entrypoint', 'rm', 'i:1', '-rf', '--', '/channel/upload-0123456789abcdef'],
        ),
      ],
      entries: [],
      launched: [
        {
          command: 'docker',
          args: ['start', '--attach', 'asha-x'],
          options: { env: { DOCKER_HOST: SOCKET }, logFile: startLog },
          signals: [],
        },
      ],
      attached: [attachedRun('asha-mod-x')],
    });
    // The plugin create given its caller's signal; the one-shot's restore streamed its archive, its start attached
    // with stderr to its log; the rollback streamed with nothing more.
    expect(streams(runner)).toEqual([
      {
        index: 1,
        stdin: undefined,
        onStdout: 'undefined',
        stderrFile: undefined,
        onStderr: 'undefined',
        signal: pluginSignal,
      },
      { index: 3, stdin: 't', onStdout: 'undefined', stderrFile: undefined, onStderr: 'undefined', signal: undefined },
      {
        index: 4,
        stdin: undefined,
        onStdout: 'function',
        stderrFile: join(logDir, 'o.log'),
        onStderr: 'undefined',
        signal: undefined,
      },
      {
        index: 6,
        stdin: undefined,
        onStdout: 'undefined',
        stderrFile: undefined,
        onStderr: 'undefined',
        signal: undefined,
      },
    ]);
    expect(runner.streamOptions.get(1)?.signal).toBe(pluginSignal);
  });

  it("every docker create and docker run argument list in the runtime's source carries --pull never (a new call site without it fails here)", async () => {
    const source = await readFile(
      join(import.meta.dirname, '..', '..', 'src', 'daemon', 'container-runtime', 'index.ts'),
      'utf8',
    );
    const lists: { readonly line: number; readonly text: string }[] = [];
    for (const m of source.matchAll(/'(create|run)'/g)) {
      const start = source.lastIndexOf('[', m.index);
      // The array the word opens: from its '[' to the matching ']'.
      let depth = 0;
      let end = start;
      for (; end < source.length; end++) {
        if (source[end] === '[') depth++;
        else if (source[end] === ']' && --depth === 0) break;
      }
      const text = source.slice(start, end + 1).replace(/\s+/g, ' ');
      // The word must be the array's first element (docker's subcommand), or follow 'network'/'volume' (not an image).
      if (/^\[ ?'(network|volume)', /.test(text)) continue;
      // docker's subcommand: the array's first element, or its second after 'container' (review finding 14).
      if (!new RegExp(`^\\[ ?('container', )?'${present(m[1], 'm[1]')}'`).test(text)) continue;
      lists.push({ line: source.slice(0, m.index).split('\n').length, text });
    }
    // start, the one-shot, the holder, the rollback, runAttached, pluginContainer and an install stage's (coding-team R36).
    expect(lists).toHaveLength(7);
    for (const list of lists)
      expect(list.text, `container-runtime/index.ts line ${String(list.line)}`).toContain("'--pull', 'never'");
  });

  it("a create answering No such image for its tag throws ImageGone with R5's message, logs image.gone, and classify gives container_runtime", async () => {
    const runner = new FakeRunner().on('docker create', fail(1, `${GONE.replace('img', 'asha-image-x:abc')}\n`));
    const parts = await readyRuntime(runner);
    const error = await parts.runtime
      .start({
        name: 'asha-x',
        image: 'asha-image-x:abc',
        env: {},
        logFile: join(await mkdtemp(join(tmpdir(), 'asha-gone-')), 'a.log'),
        files: [],
        channelVolume: 'v',
      })
      .exited.catch((e: unknown) => e);
    // ImageGone is a ContainerRuntimeError, whole() reads its class as itself.
    expect([whole(error), error instanceof ContainerRuntimeError]).toEqual([
      {
        type: ImageGone,
        message:
          'image asha-image-x:abc was removed while this launch was starting (an image prune of another asha server); launch again to rebuild it',
        cause: undefined,
        fields: { name: 'ImageGone', tag: 'asha-image-x:abc' },
      },
      true,
    ]);
    // Its one create, nothing launched, and image.gone the only entry.
    expect(recorded(parts)).toEqual({
      calls: [
        dockerCall(
          ...['create', '--pull', 'never', '--rm', '--name', 'asha-x', '--network', `asha-${HOME_ID}`],
          ...[
            '--dns',
            '192.0.2.1',
            '--add-host',
            'host.docker.internal:192.168.5.2',
            '--label',
            `asha.home=${HOME_ID}`,
          ],
          ...['-v', 'v:/channel', 'asha-image-x:abc'],
        ),
      ],
      entries: [{ level: 'warn', event: 'image.gone', fields: { tag: 'asha-image-x:abc' } }],
      launched: [],
      attached: [],
    });
    const { classify } = await import('../../src/daemon/agents/index.js');
    expect(classify(error)).toBe('container_runtime');
  });

  it("ImageGone from the one-shot, the plugin create, the holder and an attached run; any other failure stays ContainerRuntimeError, and an attached run's is its exit code", async () => {
    const gone = (tag: string) => fail(1, `Error response from daemon: No such image: ${tag}\n`);
    const runner = new FakeRunner().on(
      'docker create',
      gone('o:1'),
      gone('p:1'),
      gone('h:1'),
      fail(1, 'Error response from daemon: Conflict'),
      // The plugin create's ordinary failure (R1-SEM-003): another exit, no "No such image" of its tag.
      fail(125, 'Error response from daemon: Conflict'),
    );
    const parts = await readyRuntime(runner);
    const { runtime, interactive } = parts;
    const logDir = await mkdtemp(join(tmpdir(), 'asha-gone-'));
    /** ImageGone of `tag`, as whole() reads it: R5's message exactly. */
    const goneError = (tag: string) => ({
      type: ImageGone,
      message: `image ${tag} was removed while this launch was starting (an image prune of another asha server); launch again to rebuild it`,
      cause: undefined,
      fields: { name: 'ImageGone', tag },
    });
    expect(
      await rejection(
        runtime
          .oneShot({
            name: 'o',
            image: 'o:1',
            args: [],
            logFile: join(logDir, 'o.log'),
            archive: async function* () {
              await Promise.resolve();
              yield Buffer.from('t');
            },
            timeoutMs: 1_000,
            maxStdoutBytes: 64,
          })
          .run(),
      ),
    ).toEqual(goneError('o:1'));
    const signal = new AbortController().signal;
    expect(
      await rejection(
        runtime
          .pluginContainer({ name: 'p', image: 'p:1', network: 'n', entrypoint: 'e', args: [], env: {}, labels: {} })
          .create(signal),
      ),
    ).toEqual(goneError('p:1'));
    expect(await rejection(runtime.createHolder({ name: 'h', image: 'h:1', volume: 'v', labels: {} }))).toEqual(
      goneError('h:1'),
    );
    const other = await runtime
      .createHolder({ name: 'h2', image: 'h:1', volume: 'v', labels: {} })
      .catch((e: unknown) => e);
    // Docker's "No such image" for another tag than the one created is not ImageGone (review finding 15).
    const elsewhere = new FakeRunner().on('docker create', fail(1, 'Error response from daemon: No such image: h:2\n'));
    const ready = await readyRuntime(elsewhere);
    const notGone = await ready.runtime
      .createHolder({ name: 'h3', image: 'h:1', volume: 'v', labels: {} })
      .catch((e: unknown) => e);
    expect(whole(notGone)).toEqual({
      type: ContainerRuntimeError,
      message: 'docker create h3 failed:\nError response from daemon: No such image: h:2',
      cause: undefined,
      fields: { name: 'ContainerRuntimeError' },
    });
    expect(whole(other)).toEqual({
      type: ContainerRuntimeError,
      message: 'docker create h2 failed:\nError response from daemon: Conflict',
      cause: undefined,
      fields: { name: 'ContainerRuntimeError' },
    });
    const pluginOther = await runtime
      .pluginContainer({ name: 'p2', image: 'p:1', network: 'n', entrypoint: 'e', args: [], env: {}, labels: {} })
      .create(signal)
      .catch((e: unknown) => e);
    expect(whole(pluginOther)).toEqual({
      type: ContainerRuntimeError,
      message: 'docker create p2 failed:\nError response from daemon: Conflict',
      cause: undefined,
      fields: { name: 'ContainerRuntimeError' },
    });
    const attached = runtime.runAttached({
      name: 'm',
      image: 'm:1',
      network: 'n',
      env: {},
      labels: {},
      onStdout: () => undefined,
      onStderrLine: () => undefined,
    });
    const child = launchedAt(interactive, 0);
    child.options.onStderrLine('docker: Error response from daemon: No such image: m:1');
    child.exit(125);
    expect(await rejection(attached.exited)).toEqual(goneError('m:1'));
    expect(child.signals).toEqual([]);
    // An attached run's other failure is its exit code: docker naming another image is no ImageGone of its own.
    const otherAttached = runtime.runAttached({
      name: 'm2',
      image: 'm:1',
      network: 'n',
      env: {},
      labels: {},
      onStdout: () => undefined,
      onStderrLine: () => undefined,
    });
    const otherChild = launchedAt(interactive, 1);
    otherChild.options.onStderrLine('docker: Error response from daemon: No such image: m:2');
    otherChild.exit(125);
    expect(await otherAttached.exited).toBe(125);
    expect(otherChild.signals).toEqual([]);
    // Each create once and nothing after it; the attached run launched once; image.gone for each removed tag alone.
    const holder = (name: string) =>
      dockerCall(
        'create',
        '--pull',
        'never',
        '--name',
        name,
        '--network',
        'none',
        '--entrypoint',
        'true',
        '-v',
        'v:/channel',
        'h:1',
      );
    expect(recordedAttached(parts)).toEqual({
      calls: [
        dockerCall(
          'create',
          '--pull',
          'never',
          '--name',
          'o',
          '--network',
          'none',
          '--label',
          `asha.home=${HOME_ID}`,
          'o:1',
        ),
        dockerCall(
          ...['create', '--pull', 'never', '--name', 'p', '--network', 'n', '--label', `asha.home=${HOME_ID}`],
          ...['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--cpus', '1'],
          ...[
            '--memory',
            '1g',
            '-e',
            'HTTPS_PROXY=http://asha-egress:3128',
            '-e',
            'HTTP_PROXY=http://asha-egress:3128',
          ],
          ...['--entrypoint', 'e', 'p:1'],
        ),
        holder('h'),
        holder('h2'),
        dockerCall(
          ...['create', '--pull', 'never', '--name', 'p2', '--network', 'n', '--label', `asha.home=${HOME_ID}`],
          ...['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--cpus', '1'],
          ...[
            '--memory',
            '1g',
            '-e',
            'HTTPS_PROXY=http://asha-egress:3128',
            '-e',
            'HTTP_PROXY=http://asha-egress:3128',
          ],
          ...['--entrypoint', 'e', 'p:1'],
        ),
      ],
      entries: ['o:1', 'p:1', 'h:1', 'm:1'].map((tag) => ({ level: 'warn', event: 'image.gone', fields: { tag } })),
      launched: [],
      // Each one's stdin closed by its exit; nothing written, never signalled.
      attached: [
        attachedRun('m', 'n', { written: [], ended: true, signals: [] }),
        attachedRun('m2', 'n', { written: [], ended: true, signals: [] }),
      ],
    });
    // The two plugin creates' streamed calls: the caller's signal, and no stdin, reader or stderr file (R1-MCK-001).
    expect(streams(runner)).toEqual(
      [1, 4].map((index) => ({
        index,
        stdin: undefined,
        onStdout: 'undefined',
        stderrFile: undefined,
        onStderr: 'undefined',
        signal,
      })),
    );
    expect(recorded(ready)).toEqual({ calls: [holder('h3')], entries: [], launched: [], attached: [] });
  });
});

describe("a pack environment container's create (docs/plans/archive/nonneural-3d-modeler.md R5, R6; A6)", () => {
  it('is created on no network, with the environment’s limits and user, the prefix words the arguments, and no proxy variable', async () => {
    const runner = new FakeRunner().on('docker create --pull never --name asha-env-pack_test-csg-aaaaaaaaaaaa', ok(''));
    const parts = await readyRuntime(runner);
    const signal = new AbortController().signal;
    await parts.runtime
      .pluginContainer({
        name: 'asha-env-pack_test-csg-aaaaaaaaaaaa',
        image: 'asha-env-csg:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        network: 'none',
        entrypoint: 'python',
        args: ['-I', '-B', '/opt/asha/checks/spec.py', 'hello'],
        env: {},
        labels: { 'asha.module': 'pack_test', 'asha.channel': 'ch' },
        limits: { memoryGiB: 4, cpus: 2 },
        user: '1000:1000',
      })
      .create(signal);
    // Created once, given the caller's signal (its bound, R30), on no input and no reader; nothing logged or started.
    expect([recorded(parts), streams(runner)]).toEqual([
      {
        calls: [
          dockerCall(
            'create',
            '--pull',
            'never',
            '--name',
            'asha-env-pack_test-csg-aaaaaaaaaaaa',
            '--network',
            'none',
            '--label',
            `asha.home=${HOME_ID}`,
            '--label',
            'asha.module=pack_test',
            '--label',
            'asha.channel=ch',
            '--cap-drop',
            'ALL',
            '--security-opt',
            'no-new-privileges',
            '--pids-limit',
            '256',
            '--cpus',
            '2',
            '--memory',
            '4g',
            '--user',
            '1000:1000',
            '--entrypoint',
            'python',
            'asha-env-csg:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            '-I',
            '-B',
            '/opt/asha/checks/spec.py',
            'hello',
          ),
        ],
        entries: [],
        launched: [],
        attached: [],
      },
      [{ index: 0, stdin: undefined, onStdout: 'undefined', stderrFile: undefined, onStderr: 'undefined', signal }],
    ]);
  });
});

describe('vmResourcesWhenRunning: the VM read only once the runtime runs, kept once it succeeds (host-pack-auto-install R15)', () => {
  const VM = { memoryGiB: 64, cpus: 8 };
  /** A runtime and a read recording one ordered list; each start's answer, and each read's, the test's to script. */
  function scripted(starts: (() => Promise<RuntimeReadiness>)[], reads: (() => Promise<VmResources>)[]) {
    const events: string[] = [];
    const runtime = {
      ensureRunning: (): Promise<RuntimeReadiness> => {
        events.push('ensureRunning');
        return present(starts.shift(), 'a scripted start')();
      },
    };
    const read = (): Promise<VmResources> => {
      events.push('read');
      return present(reads.shift(), 'a scripted read')();
    };
    return { events, ask: vmResourcesWhenRunning(runtime, read) };
  }

  it('ensures the runtime running before its first read, shares one start and one read between askers at once, and keeps what it read', async () => {
    let started!: (outcome: RuntimeReadiness) => void;
    const { events, ask } = scripted(
      [() => new Promise<RuntimeReadiness>((resolve) => (started = resolve))],
      [() => Promise.resolve(VM)],
    );
    // The install's read and a launch's, both before the start has settled: the second joins the first.
    const first = ask();
    const second = ask();
    expect(events).toEqual(['ensureRunning']);
    started('started');
    expect(await Promise.all([first, second])).toEqual([VM, VM]);
    // A later asker gets what was read: no start, no read.
    expect(await ask()).toEqual(VM);
    expect(events).toEqual(['ensureRunning', 'read']);
  });

  it("a start that fails is the asker's failure, with the start's own error, the VM never read; it is not kept, so the next asker starts and reads again", async () => {
    const failed = new ContainerRuntimeError(
      'colima start --profile default failed:\n\nFATA error starting vm: insufficient memory',
    );
    const { events, ask } = scripted(
      [() => Promise.reject(failed), () => Promise.resolve('started')],
      [() => Promise.resolve(VM)],
    );
    await expect(ask()).rejects.toBe(failed);
    expect(events).toEqual(['ensureRunning']);
    expect(await ask()).toEqual(VM);
    expect(events).toEqual(['ensureRunning', 'ensureRunning', 'read']);
  });

  it('a read that fails is not kept either: the next asker ensures the runtime and reads again', async () => {
    const failed = new Error('docker --context colima info failed: Cannot connect to the Docker daemon');
    const { events, ask } = scripted(
      [() => Promise.resolve('ready'), () => Promise.resolve('ready')],
      [() => Promise.reject(failed), () => Promise.resolve(VM)],
    );
    await expect(ask()).rejects.toBe(failed);
    expect(await ask()).toEqual(VM);
    expect(events).toEqual(['ensureRunning', 'read', 'ensureRunning', 'read']);
  });
});

describe('ColimaRuntime.imagePresent: whether colima holds an environment image (docs/plans/archive/nonneural-3d-modeler.md R2 (c))', () => {
  const HEX = 'c'.repeat(64);
  const INSPECT = dockerCall('image', 'inspect', '--format', '{{ json .Config.Labels }}', `asha-env-p-csg:${HEX}`);

  it('is true for a tag colima holds, labelled or not, and false for one it does not: one image inspect each', async () => {
    const runner = new FakeRunner().on(
      'docker image inspect',
      ok(`{"asha.source":"sha256:${HEX}"}\n`),
      ok('null\n'),
      fail(1, `Error response from daemon: No such image: asha-env-p-csg:${HEX}\n`),
    );
    const parts = await readyRuntime(runner);
    const answers = [];
    for (let i = 0; i < 3; i += 1) answers.push(await parts.runtime.imagePresent('asha-env-p-csg', `sha256:${HEX}`));
    expect([answers, recorded(parts)]).toEqual([
      [true, true, false],
      { calls: [INSPECT, INSPECT, INSPECT], entries: [], launched: [], attached: [] },
    ]);
  });

  it('fails, never reading it as absent, when the inspect fails otherwise or prints labels that are not an object of strings', async () => {
    const runner = new FakeRunner().on(
      'docker image inspect',
      fail(1, 'permission denied\n'),
      ok('["asha.source"]\n'),
      ok('{"asha.source":'),
    );
    const parts = await readyRuntime(runner);
    const tag = `asha-env-p-csg:${HEX}`;
    const errors = [];
    for (let i = 0; i < 3; i += 1)
      errors.push(await rejection(parts.runtime.imagePresent('asha-env-p-csg', `sha256:${HEX}`)));
    expect([errors, recorded(parts)]).toEqual([
      [
        runtimeError(`docker image inspect ${tag} failed:\n\npermission denied`),
        runtimeError(`docker image inspect ${tag} printed labels that are not an object of strings: ["asha.source"]\n`),
        {
          ...runtimeError(`docker image inspect ${tag} printed labels that are not JSON: {"asha.source":`),
          cause: thrownBy(() => JSON.parse('{"asha.source":')),
        },
      ],
      { calls: [INSPECT, INSPECT, INSPECT], entries: [], launched: [], attached: [] },
    ]);
  });

  it('refuses a digest that is not sha256:<64 hex>, running nothing', async () => {
    const parts = await readyRuntime(new FakeRunner());
    const refused = [];
    for (const digest of [HEX, `sha256:${HEX.slice(1)}`, `sha256:${'C'.repeat(64)}`, `sha512:${HEX}`])
      refused.push(await rejection(parts.runtime.imagePresent('asha-env-p-csg', digest)));
    expect([refused, recorded(parts)]).toEqual([
      [`"${HEX}"`, `"sha256:${HEX.slice(1)}"`, `"sha256:${'C'.repeat(64)}"`, `"sha512:${HEX}"`].map((quoted) => ({
        type: Error,
        message: `digest must be sha256:<64 hex>, not ${quoted}`,
        cause: undefined,
        fields: {},
      })),
      { calls: [], entries: [], launched: [], attached: [] },
    ]);
  });
});

describe("ColimaRuntime's VM architecture and engine version, when the command fails (extension-modules R6, R28)", () => {
  it("vmArchitecture fails naming colima ssh's uname -m and its output when it exits non-zero", async () => {
    const runner = new FakeRunner().on(
      'colima ssh --profile default -- uname -m',
      fail(255, 'ssh: connect to host 127.0.0.1 port 50123: Connection refused\n'),
    );
    const parts = await readyRuntime(runner);
    expect([await rejection(parts.runtime.vmArchitecture()), recorded(parts)]).toEqual([
      runtimeError('colima ssh -- uname -m failed:\n\nssh: connect to host 127.0.0.1 port 50123: Connection refused'),
      {
        calls: [call('colima', ['ssh', '--profile', 'default', '--', 'uname', '-m'], { timeoutMs: 30_000 })],
        entries: [],
        launched: [],
        attached: [],
      },
    ]);
  });

  it('engineVersion fails naming docker version and its output when it exits non-zero', async () => {
    const runner = new FakeRunner().on('docker version', fail(1, 'Cannot connect to the Docker daemon\n'));
    const parts = await readyRuntime(runner);
    expect([await rejection(parts.runtime.engineVersion()), recorded(parts)]).toEqual([
      runtimeError('docker version failed:\n\nCannot connect to the Docker daemon'),
      {
        calls: [dockerCall('version', '--format', '{{.Server.Version}}')],
        entries: [],
        launched: [],
        attached: [],
      },
    ]);
  });
});

// docs/plans/archive/coding-agent.md R12: a folder member's base.bundle reaches /bundle/base.bundle as a one-entry archive,
// root's at 0444, through `docker cp -a -`, within the copy's own bound and the route's signal.
describe('ColimaRuntime copyBundleIn (coding-agent R12)', () => {
  let bundleDir: string;
  beforeEach(async () => {
    bundleDir = await mkdtemp(join(tmpdir(), 'asha-bundle-in-'));
  });

  async function archiveOf(bundle: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of bundleArchive(bundle, NOW.getTime() / 1000)) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }

  it("streams the one-entry archive into /bundle with -a, on colima's socket, bounded by the timeout and signal given", async () => {
    const bundle = join(bundleDir, 'base.bundle');
    await writeFile(bundle, '# v2 git bundle\n');
    const runner = new FakeRunner().on('docker cp', ok(''));
    const parts = await readyRuntime(runner);
    const signal = new AbortController().signal;
    await parts.runtime.copyBundleIn('asha-x', bundle, { timeoutMs: 120_000, signal });
    expect(recorded(parts)).toEqual({
      calls: [
        call('docker', ['cp', '-a', '-', 'asha-x:/bundle'], { timeoutMs: 120_000, env: { DOCKER_HOST: SOCKET } }),
      ],
      entries: [],
      launched: [],
      attached: [],
    });
    expect([...runner.streamOptions].map(([index, o]) => [index, o.signal])).toEqual([[0, signal]]);
    expect(runner.stdins.get(0)).toEqual(await archiveOf(bundle));
  });

  it('throws naming the copy and what docker said when it exits non-zero, and DockerTimedOut past its bound', async () => {
    const bundle = join(bundleDir, 'base.bundle');
    await writeFile(bundle, 'x');
    const runner = new FakeRunner().on(
      'docker cp',
      fail(1, 'Error response from daemon: No such container: asha-x'),
      new CommandTimedOut('docker', ['cp', '-a', '-', 'asha-x:/bundle'], 120_000),
    );
    const parts = await readyRuntime(runner);
    const copy = () =>
      parts.runtime.copyBundleIn('asha-x', bundle, { timeoutMs: 120_000, signal: new AbortController().signal });
    expect(await rejection(copy())).toEqual(
      runtimeError(
        `docker cp of ${bundle} into asha-x:/bundle exited 1: Error response from daemon: No such container: asha-x`,
      ),
    );
    expect(wholeUnexported(await copy().catch((e: unknown) => e))).toEqual(
      dockerTimedOut('docker cp asha-x did not finish within 120000 ms'),
    );
  });
});

describe("the coding team's install stage container (docs/plans/archive/coding-team.md R36; ColimaRuntime.runStage)", () => {
  const PROXY_ALIAS = 'asha-egress';
  const LIMITS = {
    capDropAll: true,
    noNewPrivileges: true,
    pids: 256,
    cpus: 1,
    memory: '1g',
    readOnlyRoot: true,
    tmpfs: '/tmp:size=64m',
  } as const;
  const FETCH = {
    name: 'asha-h-run-r1-fetch',
    image: 'asha-image-coding-team-director:abc',
    user: '1001:1001',
    workdir: '/packages/in',
    argv: ['/bin/sh', '-c', 'mkdir -p /tmp/home && exec "$@"', 'sh', 'npm', 'ci'],
    // The proxy's URL built from its alias, as the runtime's EGRESS_PROXY_URL is.
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/home', HTTPS_PROXY: `http://${PROXY_ALIAS}:3128` },
    mounts: [{ volume: 'asha-h-run-r1-packages', path: '/packages', readOnly: false }],
    network: 'asha-m-h-install-r1',
    limits: LIMITS,
  };
  const BUILD = {
    ...FETCH,
    name: 'asha-h-run-r1-build',
    workdir: '/repo',
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/home' },
    mounts: [
      { volume: 'asha-h-run-r1-workspace', path: '/repo', readOnly: false },
      { volume: 'asha-h-run-r1-packages', path: '/packages', readOnly: true },
    ],
    network: 'none',
  };
  /** R36's create: the director's image, its entry point the argument list, uid 1001, a plugin container's limits. */
  const created = (spec: InstallContainerSpec) => [
    ...['create', '--pull', 'never', '--name', spec.name, '--network', spec.network],
    ...['--label', `asha.home=${HOME_ID}`, '--label', 'asha.role=install'],
    ...['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256'],
    ...['--cpus', '1', '--memory', '1g', '--read-only', '--tmpfs', '/tmp:size=64m'],
    ...['--user', '1001:1001', '--workdir', spec.workdir],
    ...spec.mounts.flatMap((m) => ['-v', `${m.volume}:${m.path}${m.readOnly ? ':ro' : ''}`]),
    ...Object.entries(spec.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    ...['--entrypoint', '/bin/sh', spec.image, ...spec.argv.slice(1)],
  ];
  async function* inputs(): AsyncIterable<Uint8Array> {
    await Promise.resolve();
    yield Buffer.from('inputs-tar');
  }

  it('creates the fetch container, copies the inputs in (-a), runs it attached, keeps its output to the cap, and removes it', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok('c1\n'))
      .on('docker cp -a - asha-h-run-r1-fetch:/packages', ok(''))
      .on('docker start --attach asha-h-run-r1-fetch', { code: 0, stdout: Buffer.from('0123456789'), stderr: 'err' })
      .on('docker rm --force asha-h-run-r1-fetch', ok(''));
    const parts = await readyRuntime(runner);
    const run = await parts.runtime.runStage(FETCH, { archive: inputs(), archivePath: '/packages' }, 600_000, 8);
    // Stdout and stderr in one capture of at most 8 bytes; the clock is fixed, so 0 ms.
    expect(run).toEqual({ kind: 'exited', code: 0, output: '01234567', ms: 0 });
    expect(parts.runner.calls).toEqual([
      call('docker', created(FETCH), DOCKER_CALL),
      call('docker', ['cp', '-a', '-', 'asha-h-run-r1-fetch:/packages'], DOCKER_CALL),
      call('docker', ['start', '--attach', 'asha-h-run-r1-fetch'], {
        timeoutMs: 600_000,
        env: { DOCKER_HOST: SOCKET },
      }),
      dockerCall('rm', '--force', 'asha-h-run-r1-fetch'),
    ]);
    expect(present(parts.runner.stdins.get(1), 'the copy-in stdin').toString()).toBe('inputs-tar');
    // No variable of the run names a token or the daemon's address.
    expect(JSON.stringify(parts.runner.calls)).not.toMatch(/ASHA_|TOKEN|host\.docker\.internal|192\.168\.5\.2/);
    expect(parts.logger.entries).toEqual([]);
  });

  // A33: an install stage that prints 2 MiB keeps exactly the install's 1 MiB cap (R36), stdout's bytes first.
  it('keeps exactly 1 MiB of a stage that prints 2 MiB', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker start --attach asha-h-run-r1-build', {
        code: 0,
        stdout: Buffer.alloc(2_097_152, 'a'),
        stderr: 'b'.repeat(1_048_576),
      })
      .on('docker rm --force asha-h-run-r1-build', ok(''));
    const parts = await readyRuntime(runner);
    const run = await parts.runtime.runStage(BUILD, undefined, 5_000, 1_048_576);
    expect(
      run.kind === 'exited' ? [run.code, Buffer.byteLength(run.output), run.output === 'a'.repeat(1_048_576)] : run,
    ).toEqual([0, 1_048_576, true]);
  });

  it('creates the build container with both volumes and no network, copying nothing in', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on('docker start --attach asha-h-run-r1-build', fail(1, 'npm ERR! offline\n'))
      .on('docker rm --force asha-h-run-r1-build', ok(''));
    const parts = await readyRuntime(runner);
    expect(await parts.runtime.runStage(BUILD, undefined, 5_000, 1_048_576)).toEqual({
      kind: 'exited',
      code: 1,
      output: 'npm ERR! offline\n',
      ms: 0,
    });
    expect(parts.runner.calls).toEqual([
      call('docker', created(BUILD), DOCKER_CALL),
      call('docker', ['start', '--attach', 'asha-h-run-r1-build'], { timeoutMs: 5_000, env: { DOCKER_HOST: SOCKET } }),
      dockerCall('rm', '--force', 'asha-h-run-r1-build'),
    ]);
  });

  it('answers a stage past its bound as a timeout, the container removed', async () => {
    const runner = new FakeRunner()
      .on('docker create', ok(''))
      .on(
        'docker start --attach asha-h-run-r1-build',
        new CommandTimedOut('docker', ['start', '--attach', 'asha-h-run-r1-build'], 5_000),
      )
      .on('docker rm --force asha-h-run-r1-build', ok(''));
    const parts = await readyRuntime(runner);
    expect(await parts.runtime.runStage(BUILD, undefined, 5_000, 1_048_576)).toEqual({
      kind: 'timeout',
      output: '',
      ms: 0,
    });
    expect(parts.runner.calls.at(-1)).toEqual(dockerCall('rm', '--force', 'asha-h-run-r1-build'));
  });

  it('fails loudly on a failed create or copy, and still removes the container', async () => {
    const runner = new FakeRunner()
      .on('docker create', fail(1, 'Error: no such volume\n'), ok(''))
      .on('docker cp -a - asha-h-run-r1-fetch:/packages', fail(1, 'Error: no space left on device\n'))
      .on('docker rm --force asha-h-run-r1-fetch', ok(''), ok(''));
    const parts = await readyRuntime(runner);
    const stage = () => parts.runtime.runStage(FETCH, { archive: inputs(), archivePath: '/packages' }, 600_000, 8);
    expect(whole(await stage().catch((e: unknown) => e))).toEqual(
      runtimeError('docker create asha-h-run-r1-fetch failed:\nError: no such volume'),
    );
    expect(whole(await stage().catch((e: unknown) => e))).toEqual(
      runtimeError(
        'docker cp of the install inputs into asha-h-run-r1-fetch:/packages failed: Error: no space left on device',
      ),
    );
    expect(parts.runner.calls.map((c) => c.args.slice(0, 2).join(' '))).toEqual([
      'create --pull',
      'rm --force',
      'create --pull',
      'cp -a',
      'rm --force',
    ]);
  });

  it('refuses a spec that is not R36: a limit changed, or a variable that names a token', async () => {
    const parts = await readyRuntime(new FakeRunner());
    const refused = async (spec: InstallContainerSpec) =>
      whole(await parts.runtime.runStage(spec, undefined, 1_000, 8).catch((e: unknown) => e));
    expect(await refused({ ...FETCH, limits: { ...LIMITS, readOnlyRoot: false } as unknown as typeof LIMITS })).toEqual(
      runtimeError(
        "asha-h-run-r1-fetch: an install stage's container takes R36's limits exactly (docs/plans/archive/coding-team.md R36)",
      ),
    );
    expect(await refused({ ...FETCH, env: { ...FETCH.env, ASHA_AGENT_TOKEN: 't' } })).toEqual(
      runtimeError(
        "asha-h-run-r1-fetch: an install stage's environment holds PATH, HOME and the proxy alone, never ASHA_AGENT_TOKEN (docs/plans/archive/coding-team.md R36)",
      ),
    );
    expect(parts.runner.calls).toEqual([]);
  });
});
