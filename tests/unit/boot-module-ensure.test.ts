// The daemon's boot ensures the repository tree's own modules (docs/plans/boot-module-ensure.md): the ensure runs
// after daemon.json is written, never delaying the start (R1, R4); a launch's gate waits for it (R2, through the
// agents tests); its result is adopted into the installed map the boot already handed out, in place (R3); an ensure
// that fails is logged and the daemon serves on (R5); a stop aborts it and releases daemon.lock only once it has
// settled (R6 as amended 2026-11-03, the code review's R5-DESIGN-001).

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { type DaemonDependencies, type StartDaemonProps } from '../../src/daemon/compose.js';
import type { ModuleServicesProps } from '../../src/daemon/modules/index.js';
import type { EnsureTreeModulesProps } from '../../src/daemon/modules/auto-install.js';
import { MODEL_IDLE_UNLOAD_MS } from '../../src/daemon/lifetime.js';
import { hostBundleOf } from '../../src/daemon/python/bundle.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeModelServer, FakeRuntime, TEST_LIFETIME, FAKE_PROCESSES } from '../helpers/daemon-fakes.js';
import { FakeRunner, ManualSchedule, fail } from '../helpers/fakes.js';
import {
  installedModule,
  pythonEnv,
  pythonPackFiles,
  pythonPackManifest,
  toolModuleManifest,
  writeModuleDir,
} from '../helpers/modules.js';
import { STOPPED, doubles, startedDaemon } from '../helpers/boot-ensure-daemon.js';

/**
 * The ensure, controlled: each boot's call recorded, its progress lines and its settling held until the test
 * releases them. `installed` is what the fake writes into the home as the installer would, just before it settles.
 */
const ensure = vi.hoisted(
  (): {
    /** Each call's props, whole. */
    calls: EnsureTreeModulesProps[];
    hold: Promise<void> | undefined;
    /** Run as the first stage settles, however it settles: what the home looked like at that moment. */
    atSettle: (() => void) | undefined;
    /** A warning the first stage sends through its io, as an install's would be. */
    warn: string | undefined;
    /** The host packs' stage held (host-pack-auto-install R3), its progress line sent before it waits. */
    holdHosts: Promise<void> | undefined;
    fail: unknown;
    install: (() => Promise<void>) | undefined;
    /** Compose the pack runtime as an install of a pack would, so the test can see what it was built with. */
    composeRuntime: boolean;
  } => ({
    calls: [],
    hold: undefined,
    atSettle: undefined,
    warn: undefined,
    holdHosts: undefined,
    fail: undefined,
    install: undefined,
    composeRuntime: false,
  }),
);

/** Every argument each pack runtime the boot composed was given, whole. */
const runtimes = vi.hoisted(() => ({
  args: [] as Parameters<typeof import('../../src/daemon/modules/pack-runtime.js').packRuntime>[],
}));

vi.mock('../../src/daemon/modules/pack-runtime.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/modules/pack-runtime.js')>();
  return {
    ...actual,
    packRuntime: (...args: Parameters<typeof actual.packRuntime>) => {
      runtimes.args.push(args);
      return actual.packRuntime(...args);
    },
  };
});

vi.mock('../../src/daemon/modules/auto-install.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/modules/auto-install.js')>();
  return {
    ...actual,
    ensureTreeModules: async (props: EnsureTreeModulesProps) => {
      ensure.calls.push(props);
      if (props.which === 'hosts') {
        if (ensure.holdHosts !== undefined) await ensure.holdHosts;
        props.io.progress('› python h: building its venv\n');
        return { installed: [], unchanged: [], failed: [] };
      }
      props.io.progress("module fixture_tool: not installed; installing the repository's copy\n");
      if (ensure.warn !== undefined) props.io.warn(ensure.warn);
      if (ensure.composeRuntime && typeof props.packRuntime === 'function') props.packRuntime();
      try {
        if (ensure.hold !== undefined) await ensure.hold;
        if (ensure.install !== undefined) await ensure.install();
        if (ensure.fail !== undefined) throw ensure.fail as Error;
        return { installed: ['fixture_tool'], unchanged: [], failed: [] };
      } finally {
        ensure.atSettle?.();
      }
    },
  };
});

/** What compose.ts handed createModuleServices: the boot's own decisions, captured for the tests to read. */
const built = vi.hoisted(() => ({ moduleServices: [] as ModuleServicesProps[] }));

vi.mock('../../src/daemon/modules/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/modules/index.js')>();
  return {
    ...actual,
    createModuleServices: (props: ModuleServicesProps) => {
      built.moduleServices.push(props);
      return actual.createModuleServices(props);
    },
  };
});

afterEach(() => {
  ensure.calls.length = 0;
  ensure.hold = undefined;
  ensure.atSettle = undefined;
  ensure.warn = undefined;
  ensure.holdHosts = undefined;
  ensure.fail = undefined;
  ensure.install = undefined;
  ensure.composeRuntime = false;
  runtimes.args.length = 0;
  built.moduleServices.length = 0;
});

/** A daemon over the fakes (tests/helpers/boot-ensure-daemon.ts), its module services the ones the boot built. */
const started = (
  tree?: (root: string) => Promise<void>,
  over: Partial<StartDaemonProps> = {},
  deps: Partial<DaemonDependencies> = {},
) => startedDaemon(() => built.moduleServices.at(-1), tree, over, deps);

/** daemon.started, whole, for the daemon of `home` listening on `port`: its runId is 8 random hex (only its form is knowable). */
const startedRecord = (home: string, port: number) => ({
  level: 'info',
  event: 'daemon.started',
  fields: {
    pid: process.pid,
    port,
    version: 't',
    build: 't',
    home,
    runId: expect.stringMatching(/^[0-9a-f]{8}$/) as unknown,
  },
});

/** A stop's records from its request to its end, begun by `source`, that went as ever. */
const stopRecords = (source: Record<string, unknown>) => [
  { level: 'info', event: 'daemon.stop_requested', fields: source },
  { level: 'info', event: 'daemon.stopping', fields: {} },
  { level: 'info', event: 'daemon.stopped', fields: {} },
];

/** Lets every callback already queued run, then one turn of the loop: no time passes, and nothing races. */
const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** The model servers' fake, its stop announced: the point the daemon's stop has stopped the agents and the servers. */
class SignallingModelServer extends FakeModelServer {
  private announce!: () => void;
  readonly stopping = new Promise<void>((resolve) => {
    this.announce = resolve;
  });

  override stopAll(): Promise<void> {
    this.announce();
    return super.stopAll();
  }
}

const FIRST_PROGRESS = "module fixture_tool: not installed; installing the repository's copy";

describe("the boot's tree-module ensure (docs/plans/boot-module-ensure.md)", () => {
  it("runs after daemon.json is written and daemon.started is logged, over this boot's root, paths, log and VM, its progress and warnings in the log (R1, R4)", async () => {
    let release!: () => void;
    ensure.hold = new Promise<void>((resolve) => (release = resolve));
    ensure.warn = 'a licence notice\n';
    const runtime = new FakeRuntime('127.0.0.1');
    const u = await started(undefined, {}, { runtime });
    try {
      // The start returned, the daemon answers, and the ensure is still in flight: daemon.json is there before the
      // install completes (R4), naming this process and its port.
      const file = JSON.parse(await readFile(u.paths.daemonFile, 'utf8')) as Record<string, unknown>;
      expect([Object.keys(file).sort(byCodeUnit), file['pid'], file['port']]).toEqual([
        ['credential', 'pid', 'port'],
        process.pid,
        u.daemon.port,
      ]);
      // The ensure ran once, the first stage, against this root and home, with the boot's own log and VM (R1).
      const call = present(ensure.calls[0], 'the first stage');
      expect([ensure.calls.length, call.root, call.which, call.signal?.aborted, call.install]).toEqual([
        1,
        u.root,
        'others',
        false,
        undefined,
      ]);
      expect(call.paths).toBe(u.paths);
      expect(call.logger).toBe(u.logger);
      expect(typeof call.vm === 'function' ? call.vm() : call.vm).toBe(runtime);
      // The whole log: daemon.started, then the ensure's progress at info and its warning at warn, each trimmed.
      expect(u.logger.entries).toEqual([
        startedRecord(u.home, u.daemon.port),
        { level: 'info', event: 'module.install_progress', fields: { line: FIRST_PROGRESS } },
        { level: 'warn', event: 'module.install_warning', fields: { line: 'a licence notice' } },
      ]);
      release();
      await u.daemon.bootEnsured;
      // The second stage, the host packs', over the same root, home, log and stop signal as the first, and the same VM.
      const hosts = present(ensure.calls[1], "the host packs' stage");
      expect([ensure.calls.length, hosts.root, hosts.which, hosts.signal?.aborted, hosts.install]).toEqual([
        2,
        u.root,
        'hosts',
        false,
        undefined,
      ]);
      expect(hosts.paths).toBe(call.paths);
      expect(hosts.logger).toBe(call.logger);
      expect(hosts.signal).toBe(call.signal);
      expect(typeof hosts.vm === 'function' ? hosts.vm() : hosts.vm).toBe(runtime);
    } finally {
      release();
      await u.daemon.stop();
    }
    // Both stages ran; every double's record is the start's and the stop's, the ensure having asked nothing of them.
    expect([ensure.calls.map((c) => c.which), doubles(u)]).toEqual([['others', 'hosts'], STOPPED]);
  });

  // docs/plans/archive/model-builds.md R26, Answered 15: the boot's check compares the engine tools' paths the bundle was signed
  // for with the ones the pack's engine files give now, computed as every start computes them, so an engine bumped
  // under the same id, or a bundle signed before tools were signed, is installed again rather than failing each start.
  it('installs a host pack again whose bundle is signed for other engine tools than its engine files give: a bumped engine commit, or one signed before tools were (model-builds R26)', async () => {
    const READ_ONLY = 'com.apple.security.temporary-exception.files.absolute-path.read-only';
    const signedAs = (readOnly: readonly string[]) => ({
      code: 0,
      stdout: JSON.stringify({ 'com.apple.security.app-sandbox': true, [READ_ONLY]: readOnly }),
      stderr: '',
    });
    const fixtures = join(import.meta.dirname, '..', 'fixtures', 'engines');
    const release = JSON.parse(await readFile(join(fixtures, 'fixture-release.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const commit12 = String(release['commit']).slice(0, 12);
    const u0 = await mkdtemp(join(tmpdir(), 'asha-mbsb2-'));
    const old = (home: string) => join(home, 'engines', 'pack_t.tools-1.0.0-0123456789ab', 'bin', 'llama-quantize');
    const runner = new FakeRunner()
      .on('/usr/bin/codesign --verify', { code: 0, stdout: '', stderr: '' })
      .on('/usr/bin/codesign -d --entitlements :-', { code: 0, stdout: 'PRINTED', stderr: '' });
    const u = await started(undefined, {}, { commandRunner: runner });
    try {
      await u.services.ensured?.([]);
      const hostMissing = present(ensure.calls[0]?.hostMissing, "the boot's host check");
      const base = pythonPackManifest('pack_t', [pythonEnv('h', 'host')]);
      const installed = await writeModuleDir(
        {
          ...base,
          commands: [
            {
              name: 'quantise',
              env: 'h',
              description: 'Runs.',
              classes: [],
              timeoutMs: 60_000,
              prefix: [],
              arguments: {
                quantizer: { type: 'engineTool', engine: 'tools-1.0.0', tool: 'quantize', description: 'A tool.' },
              },
            },
          ],
        },
        {
          ...pythonPackFiles(['h']),
          'engines/tools-1.0.0.json': JSON.stringify({
            ...release,
            id: 'tools-1.0.0',
            tools: ['quantize'],
            analysis: {
              ...(release['analysis'] as Record<string, unknown>),
              record: 'engines/analyses/tools-1.0.0.md',
            },
          }),
          'engines/analyses/tools-1.0.0.md': await readFile(join(fixtures, 'analyses', 'fixture-release.md'), 'utf8'),
        },
        u0,
      );
      const file = join(installed, 'module.json');
      const manifest = parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, 'pack_t');
      if (manifest.kind !== 'TeamPack') throw new Error('pack_t is not a TeamPack');
      const lockHex = createHash('sha256').update('numpy==2.3.4\n').digest('hex').slice(0, 12);
      const { bundle } = await hostBundleOf(join(u.paths.modelsDir, `python-${lockHex}`), u.home, 'pack_t', 'h');
      await mkdir(bundle, { recursive: true });
      const realHome = await realpath(u.home);
      const now = join(realHome, 'engines', `pack_t.tools-1.0.0-${commit12}`, 'bin', 'llama-quantize');
      // Signed for the engine at an earlier commit, then signed before tools were signed, then signed as now.
      runner.on('/usr/bin/plutil -convert json -o -', signedAs([old(realHome)]), signedAs([]), signedAs([now]));
      expect(await hostMissing(installed, manifest)).toBe(
        `environment h's bundle ${bundle} is signed for the engine tools ${JSON.stringify([old(realHome)])}, not the engine files' ${JSON.stringify([now])}`,
      );
      expect(await hostMissing(installed, manifest)).toBe(
        `environment h's bundle ${bundle} is signed for the engine tools [], not the engine files' ${JSON.stringify([now])}`,
      );
      expect(await hostMissing(installed, manifest)).toBeUndefined();
      expect(
        runner
          .lines()
          .map((line) => (line.endsWith('/signed.plist') ? `${line.slice(0, line.lastIndexOf(' '))} <signed>` : line)),
      ).toEqual(
        Array.from({ length: 3 }, () => [
          `/usr/bin/codesign --verify --strict ${bundle}`,
          `/usr/bin/codesign -d --entitlements :- ${bundle}`,
          '/usr/bin/plutil -convert json -o - <signed>',
        ]).flat(),
      );
    } finally {
      await u.daemon.stop();
      await rm(u0, { recursive: true, force: true });
    }
    expect(doubles(u)).toEqual(STOPPED);
  });

  it("asks an installed host pack hostPackMissing over this home's cache and bundle, codesign through the dependencies' runner (host-pack-auto-install R7)", async () => {
    const runner = new FakeRunner().on('/usr/bin/codesign --verify', fail(1, 'invalid signature'));
    const u = await started(undefined, {}, { commandRunner: runner });
    try {
      await u.services.ensured?.([]);
      const hostMissing = present(ensure.calls[0]?.hostMissing, "the boot's host check");
      const installed = await writeModuleDir(
        pythonPackManifest('pack_h', [pythonEnv('h', 'host')]),
        pythonPackFiles(['h']),
        join(u.home, 'scratch-installed'),
      );
      const file = join(installed, 'module.json');
      const manifest = parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, 'pack_h');
      if (manifest.kind !== 'TeamPack') throw new Error('pack_h is not a TeamPack');
      const pack: TeamPackManifest = manifest;
      const lockHex = createHash('sha256').update('numpy==2.3.4\n').digest('hex').slice(0, 12);
      const venv = join(u.paths.modelsDir, `python-${lockHex}`);
      expect(await hostMissing(installed, pack)).toBe(`environment h's venv ${venv} is missing`);
      expect(runner.calls).toEqual([]);
      const { bundle } = await hostBundleOf(venv, u.home, 'pack_h', 'h');
      await mkdir(bundle, { recursive: true });
      expect(await hostMissing(installed, pack)).toBe(`environment h's bundle ${bundle} does not verify`);
      expect(runner.calls).toEqual([
        { command: '/usr/bin/codesign', args: ['--verify', '--strict', bundle], options: { timeoutMs: 30_000 } },
      ]);
      // Both stages ran, each handed a host check.
      expect(ensure.calls.map((c) => [c.which, typeof c.hostMissing])).toEqual([
        ['others', 'function'],
        ['hosts', 'function'],
      ]);
    } finally {
      await u.daemon.stop();
    }
    expect(doubles(u)).toEqual(STOPPED);
  });

  it("the boot's pack runtime is this boot's: its root, pid and stop signal, the dependencies' runtime, runner, fetch and interpreter check, never one of its own (R5-DESIGN-002; host-pack-auto-install R8, R14)", async () => {
    ensure.composeRuntime = true;
    const ownFetch = ((): Promise<Response> => Promise.reject(new Error('nothing fetches here'))) as typeof fetch;
    const ownInterpreterPresent = (): Promise<boolean> => Promise.resolve(false);
    const u = await started(undefined, {}, { fetch: ownFetch, interpreterPresent: ownInterpreterPresent });
    try {
      await u.daemon.bootEnsured;
      expect(runtimes.args).toHaveLength(1);
      const [caller, adapters, paths, logger] = present(runtimes.args[0], 'the pack runtime composed');
      // isAlive is the real liveness check: this process is alive; a pid past any the OS hands out (macOS's highest
      // is 99998) is not.
      expect([caller.root, caller.pid, caller.isAlive(process.pid), caller.isAlive(99_999_999)]).toEqual([
        u.root,
        process.pid,
        true,
        false,
      ]);
      expect(caller.signal).toBe(present(ensure.calls[0], 'the first stage').signal);
      expect(adapters.runner).toBe(FAKE_PROCESSES.commandRunner);
      expect(adapters.runtime).toBe(u.runtime);
      expect(adapters.fetch).toBe(ownFetch);
      expect(adapters.interpreterPresent).toBe(ownInterpreterPresent);
      expect(paths).toBe(u.paths);
      expect(logger).toBe(u.logger);
      // Its progress is the ensure's own: a line it sends reaches the log, trimmed, after both stages' own.
      caller.progress('› python h: a line\n');
      expect(u.logger.entries.filter((e) => e.event === 'module.install_progress')).toEqual([
        { level: 'info', event: 'module.install_progress', fields: { line: FIRST_PROGRESS } },
        { level: 'info', event: 'module.install_progress', fields: { line: '› python h: building its venv' } },
        { level: 'info', event: 'module.install_progress', fields: { line: '› python h: a line' } },
      ]);
    } finally {
      await u.daemon.stop();
    }
    expect(doubles(u)).toEqual(STOPPED);
  });

  it('adopts what the ensure installed into the map the boot already handed out, in place (R3)', async () => {
    let release!: () => void;
    ensure.hold = new Promise<void>((resolve) => (release = resolve));
    const u = await started();
    try {
      const map = u.services.installed;
      expect(map.has('fixture_tool')).toBe(false); // in the tree only, and the ensure has not settled
      // The installer's result, staged into the home as it settles.
      const installed = await installedModule(u.home, toolModuleManifest());
      release();
      await u.services.ensured?.([]);
      // The same Map instance, now holding the installed module: every holder sees it, no rebind.
      expect(u.services.installed).toBe(map);
      expect([...map.keys()]).toEqual(['fixture_tool']);
      expect(map.get('fixture_tool')).toEqual(installed);
    } finally {
      await u.daemon.stop();
    }
    expect(doubles(u)).toEqual(STOPPED);
  });

  it('the adopted map keeps a tree pack with no host environment and leaves out one with one until it is installed (host-pack-auto-install R1)', async () => {
    let release!: () => void;
    ensure.hold = new Promise<void>((resolve) => (release = resolve));
    let releaseHosts!: () => void;
    ensure.holdHosts = new Promise<void>((resolve) => (releaseHosts = resolve));
    const packs: { container?: string } = {};
    const u = await started(async (root) => {
      packs.container = await writeModuleDir(
        pythonPackManifest('pack_c', [pythonEnv('c', 'container')]),
        pythonPackFiles(['c']),
        join(root, 'modules'),
      );
      await writeModuleDir(
        pythonPackManifest('pack_h', [pythonEnv('c', 'container'), pythonEnv('h', 'host')]),
        pythonPackFiles(['c', 'h']),
        join(root, 'modules'),
      );
    });
    try {
      // At boot: pack_c from its tree folder, pack_h left out.
      expect([...u.services.installed.keys()]).toEqual(['pack_c']);
      // The first stage's adoption, pack_h not yet installed: still left out.
      release();
      await u.services.ensured?.([]);
      expect([...u.services.installed.keys()]).toEqual(['pack_c']);
      // pack_h installed into the home, as the host packs' stage would: the next adoption takes it from there.
      const installedH = await installedModule(
        u.home,
        pythonPackManifest('pack_h', [pythonEnv('c', 'container'), pythonEnv('h', 'host')]),
        pythonPackFiles(['c', 'h']),
      );
      releaseHosts();
      await u.services.ensured?.(['pack_h/h_tool']);
      expect([...u.services.installed.keys()].sort(byCodeUnit)).toEqual(['pack_c', 'pack_h']);
      expect(u.services.installed.get('pack_c')?.dir).toBe(packs.container);
      expect(u.services.installed.get('pack_h')).toEqual(installedH);
    } finally {
      release();
      releaseHosts();
      await u.daemon.stop();
    }
    expect(doubles(u)).toEqual(STOPPED);
  });

  it("a launch waits for the host packs' stage only when it grants a host pack's tool, and then sees its progress (host-pack-auto-install R3, A3)", async () => {
    let release!: () => void;
    ensure.holdHosts = new Promise<void>((resolve) => (release = resolve));
    const u = await started(async (root) => {
      await writeModuleDir(
        pythonPackManifest('pack_h', [pythonEnv('h', 'host')]),
        pythonPackFiles(['h']),
        join(root, 'modules'),
      );
    });
    try {
      // A launch granting only the tree's tool waits for the first stage alone, while the second is held.
      await u.services.ensured?.(['fixture_tool/tool']);
      expect(ensure.calls.map((c) => c.which)).toEqual(['others', 'hosts']);
      const lines: string[] = [];
      let settled = false;
      const waiting = present(u.services.ensured, 'the gate')(['pack_h/h_tool'], (line) => lines.push(line)).then(
        () => {
          settled = true;
        },
      );
      // The first stage has settled, so a gate that did not wait for the second would settle within this flush.
      await flush();
      expect(settled).toBe(false);
      release();
      await waiting;
      // The host stage's progress reached the launch waiting on it.
      expect(lines).toEqual(['› python h: building its venv']);
    } finally {
      release();
      await u.daemon.stop();
    }
    expect(doubles(u)).toEqual(STOPPED);
  });

  it("a tree that ships no host pack: a launch granting a host pack's tool never waits for the host stage, the gate settling while it is held", async () => {
    let release!: () => void;
    ensure.holdHosts = new Promise<void>((resolve) => (release = resolve));
    const u = await started();
    try {
      await u.services.ensured?.([]);
      let settled = false;
      const gate = present(
        u.services.ensured,
        'the gate',
      )(['pack_h/h_tool']).then(() => {
        settled = true;
      });
      await flush();
      expect(settled).toBe(true);
      // The host stage began and is still held: its progress has not been sent.
      expect(ensure.calls.map((c) => c.which)).toEqual(['others', 'hosts']);
      expect(
        u.logger.entries.filter((e) => e.event === 'module.install_progress').map((e) => e.fields['line']),
      ).toEqual([FIRST_PROGRESS]);
      await gate;
    } finally {
      release();
      await u.daemon.stop();
    }
    expect(doubles(u)).toEqual(STOPPED);
  });

  it('the idle shutdown counts the ensure as work, and its end as activity (host-pack-auto-install R4, A5)', async () => {
    let release!: () => void;
    ensure.holdHosts = new Promise<void>((resolve) => (release = resolve));
    const schedule = new ManualSchedule();
    const idleExitMs = 60_000;
    let clock = 1_000_000;
    const u = await started(
      async (root) => {
        await writeModuleDir(
          pythonPackManifest('pack_h', [pythonEnv('h', 'host')]),
          pythonPackFiles(['h']),
          join(root, 'modules'),
        );
      },
      { schedule: schedule.schedule, lifetime: { ...TEST_LIFETIME, idleExitMs }, now: () => clock },
    );
    const startedEntry = startedRecord(u.home, u.daemon.port);
    const progress = { level: 'info', event: 'module.install_progress', fields: { line: FIRST_PROGRESS } };
    try {
      // Held in its second stage past the bound: a check finds the daemon at work, and it goes on.
      clock += idleExitMs * 2;
      schedule.fire();
      expect(u.logger.entries).toEqual([startedEntry, progress]);
      // Held a whole bound more, unchecked: only the ensure's end can now keep the daemon from being idle.
      clock += idleExitMs;
      release();
      await u.services.ensured?.(['pack_h/h_tool']);
      // Its end was activity: a bound less a millisecond later, the daemon is not yet idle long enough.
      clock += idleExitMs - 1;
      schedule.fire();
      const hostProgress = {
        level: 'info',
        event: 'module.install_progress',
        fields: { line: '› python h: building its venv' },
      };
      expect(u.logger.entries).toEqual([startedEntry, progress, hostProgress]);
      // A whole bound after its end, with nothing more: the idle stop.
      clock += 1;
      schedule.fire();
      await u.daemon.stopped;
      expect(u.logger.entries).toEqual([
        startedEntry,
        progress,
        hostProgress,
        ...stopRecords({ source: 'idle', idleMs: idleExitMs }),
      ]);
      // Both stages ran once. The model check asked the model servers to unload with their bound at the first two
      // fires; at the third, fired in the same turn as the second, that unload was still running, so it asked none
      // (lifetime.ts's unload). The idle stop reclaimed and stopped them once — nothing else asked of the doubles.
      expect([ensure.calls.map((c) => c.which), doubles(u)]).toEqual([
        ['others', 'hosts'],
        { ...STOPPED, unloadCalls: [MODEL_IDLE_UNLOAD_MS, MODEL_IDLE_UNLOAD_MS] },
      ]);
    } finally {
      release();
      await u.daemon.stop();
    }
  });

  it('a stop aborts an ensure in flight, stops the agents and the servers without waiting for it, and releases daemon.lock only once it has settled, its end logged at info, never an error (R6 as amended; R5-DESIGN-001)', async () => {
    let release!: () => void;
    ensure.hold = new Promise<void>((resolve) => (release = resolve));
    ensure.fail = new Error('the daemon is stopping');
    const models = new SignallingModelServer('http://127.0.0.1:1');
    const u = await started(undefined, {}, { modelServer: models });
    let lockAtSettle: boolean | undefined;
    ensure.atSettle = () => {
      lockAtSettle = existsSync(u.paths.daemonLock);
    };
    try {
      const signal = present(ensure.calls[0]?.signal, 'the ensure was given the stop signal');
      expect(signal.aborted).toBe(false);
      let stopped = false;
      const stopping = u.daemon.stop().then(() => {
        stopped = true;
      });
      // The stop aborts the ensure as it begins (once daemon.json says stopping), then goes on: the control API is
      // closed and the model servers stopped while the ensure is held — and the stop cannot finish.
      await models.stopping;
      expect(signal.aborted).toBe(true);
      // The control API is closed: fetch's own failure, its cause the refused connection.
      const refused = await u.api('/v1/health').then(
        () => undefined,
        (error: unknown) => error as TypeError & { cause: NodeJS.ErrnoException },
      );
      expect([refused?.constructor, refused?.message, refused?.cause.code]).toEqual([
        TypeError,
        'fetch failed',
        'ECONNREFUSED',
      ]);
      expect([stopped, (await stat(u.paths.daemonLock)).isFile(), models.stopped, lockAtSettle]).toEqual([
        false,
        true,
        1,
        undefined,
      ]);
      const startedEntry = startedRecord(u.home, u.daemon.port);
      const progress = { level: 'info', event: 'module.install_progress', fields: { line: FIRST_PROGRESS } };
      const [requested, stoppingRecord, stoppedRecord] = stopRecords({ source: 'call' });
      // The whole log so far: no end of the ensure yet, and the stop not done.
      expect(u.logger.entries).toEqual([startedEntry, progress, requested, stoppingRecord]);
      release();
      await stopping;
      // daemon.lock was still held when the ensure settled, and is gone now the stop is done.
      expect(lockAtSettle).toBe(true);
      // The whole log: the stop's end of the ensure — at info, the stop's doing, never an error — before
      // daemon.stopped; the host packs' stage never begun.
      expect(u.logger.entries).toEqual([
        startedEntry,
        progress,
        requested,
        stoppingRecord,
        {
          level: 'info',
          event: 'daemon.module_ensure_stopped',
          fields: { error: new Error('the daemon is stopping') },
        },
        stoppedRecord,
      ]);
      expect([ensure.calls.map((c) => c.which), doubles(u)]).toEqual([['others'], STOPPED]);
      await expect(stat(u.paths.daemonLock)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      release();
    }
  });

  it("an ensure that fails before the stop leaves the daemon answering, and the host packs' stage still runs (R5; host-pack-auto-install R3)", async () => {
    const failure = new Error('the wheel download failed');
    ensure.fail = failure;
    const u = await started();
    try {
      await u.daemon.bootEnsured;
      // The whole log: the failure at error, the very error the ensure threw, then the host packs' stage's progress.
      expect(u.logger.entries).toEqual([
        startedRecord(u.home, u.daemon.port),
        { level: 'info', event: 'module.install_progress', fields: { line: FIRST_PROGRESS } },
        { level: 'error', event: 'daemon.module_ensure_failed', fields: { error: failure } },
        { level: 'info', event: 'module.install_progress', fields: { line: '› python h: building its venv' } },
      ]);
      expect(u.logger.entries[2]?.fields['error']).toBe(failure);
      expect(ensure.calls.map((c) => c.which)).toEqual(['others', 'hosts']);
      const answer = await u.api('/v1/health');
      // The health answer, whole: this daemon, serving, no agent online; only its start time is the clock's.
      expect([answer.status, await answer.json()]).toEqual([
        200,
        {
          ok: true,
          pid: process.pid,
          version: 't',
          build: 't',
          startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) as unknown,
          agents: [],
        },
      ]);
    } finally {
      await u.daemon.stop();
    }
    expect(doubles(u)).toEqual(STOPPED);
  });
});
