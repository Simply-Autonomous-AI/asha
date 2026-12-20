// The coding team's install's two containers (docs/plans/archive/coding-team.md R36, R10, A33's spec half), over a fake
// runtime and fake fetch networks: the inputs read out of the director's container as one-entry tars and refused
// unless regular files of at most 1 MiB, passed to the fetch container as one tar under their relative paths; the two
// specs exactly R36's; the argument lists the build notes'; the build only after a fetch that exited 0 in its bound.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  buildArgv,
  fetchArgv,
  InstallRefused,
  InstallsAsked,
  runInstall,
  stopInstall,
  type InstallContainerSpec,
  type InstallRuntime,
  type InstallTarget,
  type StageRun,
} from '../../src/daemon/workspace/install.js';
import { TarParser, tarFile, tarSymlink, type TarHeader } from '../../src/daemon/state/tar.js';
import type { InstallRequest } from '../../src/shared/workspace.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingLogger } from '../helpers/fakes.js';

const TARGET: InstallTarget = {
  run: '0123456789abcdef',
  director: 'asha-h-director',
  image: 'asha-coding-team-director:abc',
  workspace: 'asha-h-run-0123456789abcdef-workspace',
  packages: 'asha-h-run-0123456789abcdef-packages',
  hosts: ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'],
};
const NPM: InstallRequest = { manager: 'npm', inputs: ['package.json', 'sub/package-lock.json'], timeoutMs: 600_000 };
const END = Buffer.alloc(1024);
/** The proxy's URL on the fetch network, as the runtime names it. */
const PROXY_HOST = 'asha-egress';
const PROXY = `http://${PROXY_HOST}:3128`;

/** A file's `docker cp` tar: one entry named by its last component. */
const copyOf = (name: string, content: string): Buffer => Buffer.concat([tarFile(name, Buffer.from(content), 0), END]);

/** The entries of a tar, with each file's text. */
async function entries(archive: AsyncIterable<Uint8Array>): Promise<[string, string, string][]> {
  const found: [string, string, string][] = [];
  let current: TarHeader | undefined;
  let text = '';
  const parser = new TarParser({
    entry: (h) => {
      current = h;
      text = '';
      return Promise.resolve(undefined);
    },
    data: (c) => {
      text += c.toString();
      return Promise.resolve();
    },
    entryEnd: () => {
      if (current !== undefined) found.push([current.name, current.type, text]);
      return Promise.resolve(undefined);
    },
    end: () => Promise.resolve(),
  });
  for await (const chunk of archive) expect(await parser.push(Buffer.from(chunk))).toBeUndefined();
  expect(parser.finish()).toBeUndefined();
  return found;
}

function fakes(options: {
  readonly copies?: Readonly<Record<string, Buffer>>;
  readonly runs?: StageRun[];
  readonly runThrows?: Error;
  /** Called as a stage starts: lets a test stop the run while the stage runs. */
  readonly duringStage?: (name: string) => Promise<void>;
}) {
  const calls: unknown[] = [];
  const archives: [string, string, string][][] = [];
  const runs = [...(options.runs ?? [])];
  const signals: (AbortSignal | undefined)[] = [];
  const runtime: InstallRuntime = {
    removeContainer: (name) => {
      calls.push(['removeContainer', name]);
      return Promise.resolve();
    },
    copyOut: async (container, path, onChunk) => {
      calls.push(['copyOut', container, path]);
      const copy = options.copies?.[path];
      if (copy === undefined) return { ok: false, detail: 'no such file', missing: true };
      await onChunk(copy);
      return { ok: true };
    },
    runStage: async (spec: InstallContainerSpec, input, timeoutMs, maxOutputBytes, signal) => {
      calls.push(['runStage', spec.name, input?.archivePath, timeoutMs, maxOutputBytes]);
      if (input !== undefined) archives.push(await entries(input.archive));
      signals.push(signal);
      // As the runtime's stream does: a stage asked under an aborted signal throws its reason.
      if (signal?.aborted === true) throw signal.reason;
      await options.duringStage?.(spec.name);
      if (options.runThrows !== undefined) throw options.runThrows;
      return runs.shift() ?? { kind: 'exited', code: 0, output: '', ms: 1 };
    },
  };
  const specs: InstallContainerSpec[] = [];
  const recording: InstallRuntime = {
    copyOut: (container, path, onChunk) => runtime.copyOut(container, path, onChunk),
    runStage: (spec, input, timeoutMs, max, signal) => {
      specs.push(spec);
      return runtime.runStage(spec, input, timeoutMs, max, signal);
    },
    removeContainer: (name) => runtime.removeContainer(name),
  };
  const networks = {
    open: (run: string, hosts: readonly string[]) => {
      calls.push(['open', run, hosts]);
      return Promise.resolve({ network: `asha-h-fetch-${run}`, proxy: PROXY });
    },
    close: (run: string) => {
      calls.push(['close', run]);
      return Promise.resolve();
    },
  };
  const logger = new RecordingLogger();
  return { props: { runtime: recording, networks, logger, homeId: 'h' }, calls, archives, specs, logger, signals };
}

const COPIES = {
  '/repo/package.json': copyOf('package.json', '{}'),
  '/repo/sub/package-lock.json': copyOf('package-lock.json', '{"lockfileVersion":3}'),
};

describe('the install (R36)', () => {
  it("runs the fetch on the fetch network with the inputs alone, then the build with no network, each R36's spec", async () => {
    const f = fakes({
      copies: COPIES,
      runs: [
        { kind: 'exited', code: 0, output: 'fetched', ms: 1_000 },
        { kind: 'exited', code: 0, output: 'built', ms: 2_000 },
      ],
    });
    const answer = await runInstall(f.props, TARGET, NPM);
    expect(answer).toEqual({
      ok: true,
      fetch: { exit: 0, ms: 1_000, output: 'fetched', boundHit: false },
      build: { exit: 0, ms: 2_000, output: 'built', boundHit: false },
    });
    expect(f.calls).toEqual([
      ['copyOut', 'asha-h-director', '/repo/package.json'],
      ['copyOut', 'asha-h-director', '/repo/sub/package-lock.json'],
      ['open', TARGET.run, TARGET.hosts],
      // Into /packages, which the volume makes exist, as in/…: docker cp refuses a folder not yet there (the ct9b
      // builder's probe on asha's VM, 2026-11-27: `destination "c:/packages/in" must be a directory`).
      ['runStage', 'asha-h-run-0123456789abcdef-fetch', '/packages', 600_000, 1_048_576],
      ['close', TARGET.run],
      ['runStage', 'asha-h-run-0123456789abcdef-build', undefined, 599_000, 1_048_576],
    ]);
    expect(f.archives).toEqual([
      [
        ['in/', '5', ''],
        ['in/sub/', '5', ''],
        ['in/package.json', '0', '{}'],
        ['in/sub/package-lock.json', '0', '{"lockfileVersion":3}'],
      ],
    ]);
    const limits = {
      capDropAll: true,
      noNewPrivileges: true,
      pids: 256,
      cpus: 1,
      memory: '1g',
      readOnlyRoot: true,
      tmpfs: '/tmp:size=64m',
    };
    expect(f.specs).toEqual([
      {
        name: 'asha-h-run-0123456789abcdef-fetch',
        image: 'asha-coding-team-director:abc',
        user: '1001:1001',
        workdir: '/packages/in',
        argv: fetchArgv('npm', NPM.inputs),
        env: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          HOME: '/tmp/home',
          HTTPS_PROXY: PROXY,
          https_proxy: PROXY,
        },
        mounts: [{ volume: TARGET.packages, path: '/packages', readOnly: false }],
        network: 'asha-h-fetch-0123456789abcdef',
        limits,
      },
      {
        name: 'asha-h-run-0123456789abcdef-build',
        image: 'asha-coding-team-director:abc',
        user: '1001:1001',
        workdir: '/repo',
        argv: buildArgv('npm', NPM.inputs),
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/home' },
        mounts: [
          { volume: TARGET.workspace, path: '/repo', readOnly: false },
          { volume: TARGET.packages, path: '/packages', readOnly: true },
        ],
        network: 'none',
        limits,
      },
    ]);
    expect(f.logger.entries).toEqual([
      {
        level: 'info',
        event: 'workspace.install',
        fields: {
          run: TARGET.run,
          manager: 'npm',
          fetch: { exit: 0, ms: 1_000, boundHit: false, output: 'fetched' },
          build: { exit: 0, ms: 2_000, boundHit: false, output: 'built' },
        },
      },
    ]);
  });

  it("holds the build notes' argument lists, byte for byte", () => {
    const sh = ['/bin/sh', '-c', 'mkdir -p /tmp/home && exec "$@"', 'sh'];
    expect(fetchArgv('npm', [])).toEqual([
      ...sh,
      ...[
        'npm',
        'ci',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--no-update-notifier',
        '--cache',
        '/packages/npm',
      ],
    ]);
    expect(buildArgv('npm', [])).toEqual([
      ...sh,
      ...['npm', 'ci', '--offline', '--no-audit', '--no-fund', '--no-update-notifier', '--logs-dir', '/tmp/npm-logs'],
      ...['--cache', '/packages/npm'],
    ]);
    const pip = ['requirements.txt', 'c/constraints.txt', 'requirements-dev.txt'];
    const files = ['-r', 'requirements.txt', '-c', 'c/constraints.txt', '-r', 'requirements-dev.txt'];
    expect(fetchArgv('pip', pip)).toEqual([
      ...sh,
      ...['python3', '-m', 'pip', 'download', '--only-binary=:all:', '--dest', '/packages/pip', ...files],
    ]);
    expect(buildArgv('pip', pip)).toEqual([
      '/bin/sh',
      '-c',
      'mkdir -p /tmp/home && python3 -m venv .venv && exec "$@"',
      'sh',
      ...['.venv/bin/python', '-m', 'pip', 'install', '--no-index', '--find-links', '/packages/pip', ...files],
    ]);
  });

  it('runs no build after a fetch that exits 1 or passes its bound, and closes the network', async () => {
    for (const fetch of [
      { kind: 'exited', code: 1, output: 'E404', ms: 10 },
      { kind: 'timeout', output: 'slow', ms: 600_000 },
    ] as const) {
      const f = fakes({ copies: COPIES, runs: [fetch] });
      const answer = await runInstall(f.props, TARGET, NPM);
      expect(answer.build).toBeNull();
      expect(answer.fetch).toEqual(
        fetch.kind === 'timeout'
          ? { exit: null, ms: 600_000, output: 'slow', boundHit: true }
          : { exit: 1, ms: 10, output: 'E404', boundHit: false },
      );
      expect(f.calls.at(-1)).toEqual(['close', TARGET.run]);
    }
  });

  it('closes the fetch network when the fetch stage throws', async () => {
    const f = fakes({ copies: COPIES, runThrows: new Error('docker create failed') });
    await expect(runInstall(f.props, TARGET, NPM)).rejects.toThrow('docker create failed');
    expect(f.calls.at(-1)).toEqual(['close', TARGET.run]);
  });

  it('refuses an input that is a link, a folder, missing or over 1 MiB, before any network or container', async () => {
    const cases: [Buffer | undefined, string][] = [
      [
        Buffer.concat([tarSymlink('package-lock.json', '/director/x', 0), END]),
        'sub/package-lock.json is not a regular file',
      ],
      [undefined, 'sub/package-lock.json is not in the workspace'],
      [
        Buffer.concat([tarFile('package-lock.json', Buffer.alloc(1_048_577), 0), END]),
        'sub/package-lock.json is larger than 1 MiB',
      ],
    ];
    for (const [copy, reason] of cases) {
      const copies: Record<string, Buffer> = { '/repo/package.json': copyOf('package.json', '{}') };
      if (copy !== undefined) copies['/repo/sub/package-lock.json'] = copy;
      const f = fakes({ copies });
      await expect(runInstall(f.props, TARGET, NPM)).rejects.toMatchObject({ name: 'InstallRefused', reason });
      expect(f.calls.filter((c) => (c as string[])[0] !== 'copyOut')).toEqual([]);
    }
  });

  it('refuses the install of a team that lists no registry', async () => {
    const f = fakes({ copies: COPIES });
    await expect(runInstall(f.props, { ...TARGET, hosts: [] }, NPM)).rejects.toThrow(
      new InstallRefused('the team lists no package registry, so it has no install'),
    );
    expect(f.calls).toEqual([]);
  });

  it('refuses a second install in one run, and takes one again once the run is forgotten', () => {
    const asked = new InstallsAsked();
    asked.take('r1');
    expect(() => {
      asked.take('r1');
    }).toThrow(new InstallRefused('this run has had its install'));
    asked.take('r2');
    asked.forget('r1');
    asked.take('r1');
  });

  it("passes the run's signal to each stage, and a stop mid-fetch kills both containers, closes the network and refuses the install, starting no build though the fetch exited 0 (R8)", async () => {
    const stop = new AbortController();
    const box: { f?: ReturnType<typeof fakes> } = {};
    const f = fakes({
      copies: COPIES,
      duringStage: async (name) => {
        if (name.endsWith('-fetch')) await stopInstall(present(box.f, 'the rig').props, TARGET.run, stop);
      },
    });
    box.f = f;
    await expect(runInstall(f.props, TARGET, NPM, stop.signal)).rejects.toThrow(
      new InstallRefused('the team stopped during its install'),
    );
    expect(f.signals).toEqual([stop.signal]);
    expect(f.calls).toEqual([
      ['copyOut', 'asha-h-director', '/repo/package.json'],
      ['copyOut', 'asha-h-director', '/repo/sub/package-lock.json'],
      ['open', TARGET.run, TARGET.hosts],
      ['runStage', 'asha-h-run-0123456789abcdef-fetch', '/packages', 600_000, 1_048_576],
      // The stop: both stages' containers killed and removed, then the network closed.
      ['removeContainer', 'asha-h-run-0123456789abcdef-fetch'],
      ['removeContainer', 'asha-h-run-0123456789abcdef-build'],
      ['close', TARGET.run],
      // runInstall's own close after its fetch, which finds none open.
      ['close', TARGET.run],
    ]);
  });

  it('stops a run with no install in flight as well: the two names removed, the network closed, nothing thrown', async () => {
    const f = fakes({});
    const stop = new AbortController();
    await stopInstall(f.props, 'feedfacefeedface', stop);
    expect(stop.signal.aborted).toBe(true);
    expect(f.calls).toEqual([
      ['removeContainer', 'asha-h-run-feedfacefeedface-fetch'],
      ['removeContainer', 'asha-h-run-feedfacefeedface-build'],
      ['close', 'feedfacefeedface'],
    ]);
  });
});

// A8 and R10: the inputs pass from the director's container to the fetch container through the daemon's memory, never
// its disk. The install's module is handed the runtime and the network alone; it imports no filesystem module, so it
// writes no file under ASHA_HOME or anywhere else on the host.
describe('the inputs never touch the host’s disk (R10, A8)', () => {
  it('install.ts imports exactly node:path, the runtime’s and logger’s types, the tar writer and the shared workspace types', () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../src/daemon/workspace/install.ts'),
      'utf8',
    );
    const specifiers = [...source.matchAll(/^import\s[^;]*?from\s+'([^']+)';/gms)].map((m) => m[1]);
    expect(specifiers).toEqual([
      'node:path',
      '../container-runtime/index.js',
      '../log.js',
      '../state/tar.js',
      '../../shared/workspace.js',
    ]);
    expect(source).not.toMatch(/\brequire\(|\bimport\(/);
  });
});
