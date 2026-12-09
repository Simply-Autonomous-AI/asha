// `asha --cloud status`'s two readings of this machine (the web plan cloud-connect-wake-telemetry, R21 and R28; A16's
// Metrics clause: "the Metrics tab shows memory and loaded models that match `asha --cloud status` on the machine"; the
// owner's answer (a) to the record web-a16-status-wording, 2026-11-29: "Make the command print memory and loaded
// models"). The memory comes from this machine, read now by the one function the telemetry sampler uses
// (`machineMemory`); the models in use come from the running daemon's `GET /v1/models-in-use`, the set the sampler
// names, and never from a file. Where the daemon cannot say, the line says so and names no model. The cloud is never
// contacted. Against the real binding store and relay files in a temporary ASHA_HOME, a fake host, a fake daemon and a
// fake runner for `vm_stat` and `ps`.

import { mkdtemp, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { MODELS_ASK_MS, daemonModels, hostLines, type StatusHost } from '../../src/cli/cloud-host.js';
import type { Ctx } from '../../src/cli/commands.js';
import { cloud, cloudCommand, type LoginIo } from '../../src/cli/login.js';
import { ChannelFiles } from '../../src/daemon/cloud/channel-settings.js';
import { HostMetrics, machineMemory, type MemoryFigures } from '../../src/daemon/cloud/host-metrics.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { NO_LONGER_BOUND } from '../../src/daemon/cloud/scheduler.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import type * as Process from '../../src/daemon/process/index.js';
import type { CommandRunner } from '../../src/daemon/process/index.js';
import { ReadFailed } from '../../src/daemon/resources/reader.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { Routes } from '../../src/shared/protocol.js';
import { BOUND, FakeCloud } from '../helpers/fake-cloud.js';
import { FakeFetch, FakeRunner, RecordingLogger, hangUntilAborted, json } from '../helpers/fakes.js';

/**
 * The runner `asha --cloud status` makes for itself (`new ExecCommandRunner()`), replaced in this file by one that hands
 * each command to the runner a test sets: no test here runs a real `vm_stat` or `ps` (R1-REL-001), and one that reaches
 * it unset fails at once.
 */
const scripted = vi.hoisted(() => ({ runner: undefined as CommandRunner | undefined }));
vi.mock('../../src/daemon/process/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof Process>();
  const held = (): CommandRunner => {
    if (scripted.runner === undefined) throw new Error('this test set no runner for the command it ran');
    return scripted.runner;
  };
  return {
    ...real,
    ExecCommandRunner: class implements CommandRunner {
      run(...args: Parameters<CommandRunner['run']>): ReturnType<CommandRunner['run']> {
        return held().run(...args);
      }
      stream(...args: Parameters<CommandRunner['stream']>): ReturnType<CommandRunner['stream']> {
        return held().stream(...args);
      }
    },
  };
});

const START = Date.parse('2026-11-29T12:00:00.000Z');
const HOST_ID = BOUND.hostId;
const GIB = 1_073_741_824;
const OWN_PID = 111;
const DAEMON_PID = 222;
const DAEMON_PORT = 5555;
const CREDENTIAL_LENGTH = 64;
const CREDENTIAL = 'c'.repeat(CREDENTIAL_LENGTH);
const BEARER = `Bearer ${CREDENTIAL}`;
const MODELS_URL = `http://127.0.0.1:${String(DAEMON_PORT)}${Routes.modelsInUse}`;
const HEALTH_URL = `http://127.0.0.1:${String(DAEMON_PORT)}${Routes.health}`;
const HEALTH = {
  ok: true,
  pid: DAEMON_PID,
  version: '9.9.9',
  build: 'cli-build-01',
  startedAt: '2026-11-29T00:00:00.000Z',
  agents: [],
};
const NOT_RUNNING = 'the daemon is not running (asha --status reports whether it runs; asha --server starts it)';
const BAD_ANSWER = "the daemon's answer is not a list of model ids";

// The machines the tests read.
const MACHINE_GIB = 64;
const USED_GIB = 16.1875;
const USED_BYTES = 17_381_195_776;
const MACHINE_BYTES = 68_719_476_736;
const TIE_GIB = 0.125;
const BIG_MACHINE_GIB = 512;
const RECORD_GIB = 379.58;
const OS_FREE_BYTES = 42_949_672_960;
const OS_USED_BYTES = 25_769_803_776;
// HTTP statuses and sizes.
const OK = 200;
const UNAUTHORIZED = 401;
const NOT_FOUND = 404;
const SERVER_ERROR = 500;
const QUOTED_CHARACTERS = 200;
const LONG_BODY_CHARACTERS = 500;
// Bounds a test gives `daemonModels`.
const GIVEN_ASK_MS = 4_321;
const SHORT_ASK_MS = 25;
const EXPECTED_ASK_MS = 10_000;
// A number where a model id belongs.
const NOT_AN_ID = 7;
const READ_AT_MS = 7;

/** What a Mac reads when 300,000 + 700,000 + 60,864 pages of 16 KiB are wired, anonymous or compressed: 16.1875 GiB. */
const VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                               1000.',
  'Pages inactive:                           2000.',
  'Pages speculative:                        3000.',
  'Pages wired down:                         300000.',
  'Anonymous pages:                          700000.',
  'Pages occupied by compressor:             60864.',
  '',
].join('\n');
const PS = '    1     0   1000 Thu Nov 26 10:00:00 2026     launchd\n';

/** The figures a machine reads when `usedGiB` of `totalGiB` is used, in bytes. */
function figures(usedGiB: number, totalGiB: number): MemoryFigures {
  return { usedBytes: Math.round(usedGiB * GIB), totalBytes: Math.round(totalGiB * GIB) };
}

/** A fake runner that answers `vm_stat` and `ps` as the Mac above reads them. */
function macRunner(): FakeRunner {
  return new FakeRunner()
    .on('vm_stat', { code: 0, stdout: VM_STAT, stderr: '' })
    .on('ps', { code: 0, stdout: PS, stderr: '' });
}

function newStore(home: string) {
  return bindingStore(
    harnessPaths({ ASHA_HOME: home }),
    new RecordingLogger(),
    OWN_PID,
    () => false,
    () => Promise.resolve(false),
  );
}

async function bind(store: ReturnType<typeof newStore>): Promise<void> {
  await store.save(
    {
      cloud: 'https://api-beta.simplyautonomous.ai',
      hostId: HOST_ID,
      name: 'lab-mac',
      userName: 'testuser2',
      tokenExpiresAt: '2026-12-28T12:00:00.000Z',
      boundAt: '2026-11-28T11:00:00.000Z',
    },
    newHostKey().privateKey,
    'host.token.value',
  );
}

/** A home, its relay files, a host whose two readings a test scripts, and the `--cloud status` command over them. */
async function world(options: { bound?: boolean; relay?: boolean; channels?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-status-resources-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const store = newStore(home);
  if (options.bound !== false) await bind(store);
  const out: string[] = [];
  const err: string[] = [];
  const fake = new FakeCloud();
  const relay = new RelayFiles(paths.cloudDir);
  const host = {
    memory: vi.fn<StatusHost['memory']>(() => Promise.resolve(figures(USED_GIB, MACHINE_GIB))),
    modelsInUse: vi.fn<StatusHost['modelsInUse']>(() =>
      Promise.resolve({ kind: 'known', ids: ['bge-m3-q8_0', 'qwen3-8b-q4_k_m'] }),
    ),
  };
  const io: LoginIo = {
    client: fake,
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    ...(options.relay === false ? {} : { relay }),
    ...(options.channels === true ? { channels: new ChannelFiles(paths.cloudDir) } : {}),
    host,
  };
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    now: () => START,
    loginName: () => 'olga',
  } as unknown as Parameters<typeof cloud>[0];
  return { out, err, fake, store, relay, host, io, ctx, text: () => out.join('') };
}

const BINDING_LINES = [
  'bound to:       testuser2',
  'server name:    lab-mac',
  'cloud:          https://api-beta.simplyautonomous.ai',
  'token expires:  2026-12-28T12:00:00.000Z',
  'last check-in:  none yet',
  'next check-in:  when the daemon next starts',
];
const READINGS = ['memory:         16.19 GiB used of 64.00 GiB', 'models in use:  bge-m3-q8_0, qwen3-8b-q4_k_m'];

describe("--cloud status's memory and models lines (A16, the owner's answer (a))", () => {
  it('prints the memory used and total in GiB to two decimals, and the models in use, after the relay lines', async () => {
    const w = await world();
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: false });
    await w.relay.writeStatus({
      hostId: HOST_ID,
      at: '2026-11-29T11:59:30.000Z',
      state: 'in_session',
      sessions: 1,
      subscribedAt: '2026-11-29T09:26:45.000Z',
    });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toBe(
      [
        ...BINDING_LINES,
        'live:           on',
        'telemetry:      on',
        'sharing:        off (asha --cloud sharing on turns it on)',
        'relay:          in session',
        'open sessions:  1',
        'doorbell:       subscribed 2026-11-29T09:26:45.000Z',
        ...READINGS,
        '',
      ].join('\n'),
    );
    expect(w.err).toEqual([]);
    expect(w.host.memory.mock.calls).toEqual([[]]);
    expect(w.host.modelsInUse.mock.calls).toEqual([[]]);
    expect(w.fake.calls).toEqual([]);
  });

  it('rounds to two decimals, never to one, down or by truncation: 0.125 is 0.13 and 379.58 is 379.58', async () => {
    const w = await world();
    w.host.memory.mockResolvedValueOnce(figures(TIE_GIB, BIG_MACHINE_GIB));
    await cloud(w.ctx, ['status'], w.io);
    expect(w.text()).toContain('memory:         0.13 GiB used of 512.00 GiB\n');
    const next = await world();
    next.host.memory.mockResolvedValueOnce(figures(RECORD_GIB, BIG_MACHINE_GIB));
    await cloud(next.ctx, ['status'], next.io);
    expect(next.text()).toContain('memory:         379.58 GiB used of 512.00 GiB\n');
  });

  it('says "none" when no agent holds a model', async () => {
    const w = await world();
    w.host.modelsInUse.mockResolvedValueOnce({ kind: 'known', ids: [] });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain('models in use:  none\n');
  });

  it('prints them where the relay has not reported, where telemetry is off, and where the stage has the relay off', async () => {
    const silent = await world();
    await cloud(silent.ctx, ['status'], silent.io);
    expect(silent.text()).toBe(
      [
        ...BINDING_LINES,
        'live:           on',
        'telemetry:      off (asha --cloud telemetry on turns it on)',
        'sharing:        off (asha --cloud sharing on turns it on)',
        'relay:          not reported by the daemon yet',
        ...READINGS,
        '',
      ].join('\n'),
    );
    const off = await world();
    await off.relay.writeStatus({
      hostId: HOST_ID,
      at: '2026-11-29T11:59:30.000Z',
      state: 'standing_by',
      sessions: 0,
      relayOff: true,
    });
    await cloud(off.ctx, ['status'], off.io);
    expect(off.text()).toContain(
      [
        "relay:          off: this stage's relay is not enabled",
        'open sessions:  0',
        'doorbell:       not subscribed',
        ...READINGS,
        '',
      ].join('\n'),
    );
  });

  it("puts them between the relay's lines and the channels'", async () => {
    const w = await world({ channels: true });
    await cloud(w.ctx, ['status'], w.io);
    expect(
      w
        .text()
        .split('\n')
        .map((line) => line.split(':')[0]),
    ).toEqual([
      'bound to',
      'server name',
      'cloud',
      'token expires',
      'last check-in',
      'next check-in',
      'live',
      'telemetry',
      'sharing',
      'relay',
      'memory',
      'models in use',
      'channels',
      'agreement',
      'website user',
      'website',
      'last action',
      '',
    ]);
  });

  it('says the daemon is not running, prints no model and exits 0, when that is all the host knows', async () => {
    const w = await world();
    w.host.modelsInUse.mockResolvedValueOnce({ kind: 'unknown', why: NOT_RUNNING, problem: false });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain([READINGS[0], `models in use:  unknown, ${NOT_RUNNING}`, ''].join('\n'));
    expect(w.text()).not.toContain('qwen3');
    expect(w.text()).not.toContain('models in use:  none');
  });

  it("exits 1 when the daemon is running but could not say, and escapes its words' control characters", async () => {
    const w = await world();
    w.host.modelsInUse.mockResolvedValueOnce({
      kind: 'unknown',
      why: 'the daemon answered HTTP 500: \u001b[31mred',
      problem: true,
    });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(1);
    expect(w.text()).toContain('models in use:  unknown, the daemon answered HTTP 500: \\u001b[31mred\n');
  });

  it("prints that the memory could not be read, with the reader's error, never a number, and exits 1", async () => {
    const w = await world();
    w.host.memory.mockRejectedValueOnce(new ReadFailed('vm_stat', 'exited 1: no such program'));
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(1);
    expect(w.text()).toContain(
      ['memory:         could not be read: vm_stat: exited 1: no such program', READINGS[1], ''].join('\n'),
    );
    expect(w.text()).not.toContain('GiB');
  });

  it('lets a fault that is no failed reading end the command, printing nothing of it as a reading', async () => {
    const w = await world();
    w.host.memory.mockRejectedValueOnce(new TypeError('a defect'));
    await expect(cloud(w.ctx, ['status'], w.io)).rejects.toThrow('a defect');
    expect(w.text()).toBe('');
  });

  it('asks the host nothing and prints exactly what it printed before when the server is not bound', async () => {
    const w = await world({ bound: false });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toBe('This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n');
    expect(w.host.memory.mock.calls).toEqual([]);
    expect(w.host.modelsInUse.mock.calls).toEqual([]);
  });

  it('asks the host nothing where the relay is not offered, the lines exactly as before', async () => {
    const w = await world({ relay: false });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toBe([...BINDING_LINES, ''].join('\n'));
    expect(w.host.memory.mock.calls).toEqual([]);
    expect(w.host.modelsInUse.mock.calls).toEqual([]);
  });

  it('asks the host nothing where the cloud has unbound the server', async () => {
    const w = await world({ bound: false });
    await w.store.writeStatus({ hostId: HOST_ID, at: '2026-11-29T11:00:00.000Z', result: 'unbound' });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toBe(`${NO_LONGER_BOUND}\n`);
    expect(w.host.memory.mock.calls).toEqual([]);
    expect(w.host.modelsInUse.mock.calls).toEqual([]);
  });
});

// ------------------------------------------------------------------ the daemon's half

/** A context for `daemonModels`: the daemon of `daemon.json` answers the health check, then `answer`. */
async function daemonWorld(
  options: {
    answer?: (url: string, init: RequestInit | undefined) => Promise<Response> | Response;
    file?: Record<string, unknown>;
    health?: Response;
    command?: string | null;
    build?: string;
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-status-daemon-'));
  const out: string[] = [];
  const err: string[] = [];
  const logger = new RecordingLogger();
  const fetches = new FakeFetch((url, init) => {
    if (url === HEALTH_URL) return options.health ?? json(OK, HEALTH);
    if (options.answer === undefined) throw new Error(`no request expected: ${url}`);
    return options.answer(url, init);
  });
  if (options.file !== undefined) await writeFile(join(home, 'daemon.json'), JSON.stringify(options.file));
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    fetch: fetches.fetch,
    build: options.build ?? 'cli-build-01',
    createLogger: () => logger,
    isAlive: (pid: number) => pid === DAEMON_PID,
    processCommand: () => Promise.resolve(options.command ?? null),
    warnedBuilds: new Set<string>(),
    notedStalePorts: new Set<number>(),
    signal: new AbortController().signal,
  } as unknown as Ctx;
  return { ctx, err, out, fetches, logger };
}

const RUNNING = { pid: DAEMON_PID, port: DAEMON_PORT, credential: CREDENTIAL };
const COULD_NOT_ASK = {
  kind: 'unknown',
  why: 'the daemon could not be asked (the reason is on stderr)',
  problem: true,
};

describe('the models in use, asked of the running daemon (R28; GET /v1/models-in-use)', () => {
  it('is bounded at 10 s, a constant, the daemon answering at once', () => {
    expect(MODELS_ASK_MS).toBe(EXPECTED_ASK_MS);
  });

  it('says the daemon is not running, with the commands that report and start it, and asks nothing, when there is no daemon file', async () => {
    const w = await daemonWorld();
    await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual({
      kind: 'unknown',
      why: NOT_RUNNING,
      problem: false,
    });
    expect(w.fetches.requests).toEqual([]);
    expect(w.err).toEqual([]);
    expect(w.logger.entries).toEqual([]);
  });

  it("names the daemon's models, asked with the control credential and a bound, after its health check", async () => {
    const w = await daemonWorld({
      file: RUNNING,
      answer: () => json(OK, { models: ['bge-m3-q8_0', 'qwen3-8b-q4_k_m'] }),
    });
    await expect(daemonModels(w.ctx, GIVEN_ASK_MS)).resolves.toEqual({
      kind: 'known',
      ids: ['bge-m3-q8_0', 'qwen3-8b-q4_k_m'],
    });
    expect(w.fetches.requests.map((r) => r.url)).toEqual([HEALTH_URL, MODELS_URL]);
    const asked = w.fetches.requests[1]?.init;
    expect(asked?.method).toBeUndefined();
    expect(asked?.headers).toEqual({ authorization: BEARER });
    expect(asked?.signal).toBeInstanceOf(AbortSignal);
    expect(asked?.signal?.aborted).toBe(false);
    expect(w.err).toEqual([]);
    expect(w.logger.entries).toEqual([]);
  });

  it('names none for an empty list', async () => {
    const w = await daemonWorld({ file: RUNNING, answer: () => json(OK, { models: [] }) });
    await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual({ kind: 'known', ids: [] });
  });

  it('says a stopping daemon is stopping, and asks it nothing more', async () => {
    const w = await daemonWorld({
      file: { ...RUNNING, stopping: true },
      command: '/opt/asha/dist/src/cli/main.js --server',
    });
    await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual({
      kind: 'unknown',
      why: 'the daemon is stopping (pid 222)',
      problem: false,
    });
    expect(w.fetches.requests).toEqual([]);
  });

  it('says a daemon that refused the credential could not be asked, the refusal on stderr', async () => {
    const w = await daemonWorld({ file: RUNNING, health: json(UNAUTHORIZED, { error: 'no' }) });
    await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual(COULD_NOT_ASK);
    expect(w.err.join('')).toContain('refused the credential');
    expect(w.fetches.requests.map((r) => r.url)).toEqual([HEALTH_URL]);
  });

  it('says the same of a daemon file that is no daemon file', async () => {
    const w = await daemonWorld({ file: { pid: 'x', port: DAEMON_PORT } });
    await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual(COULD_NOT_ASK);
    expect(w.err.join('')).toContain('cannot be read as a daemon file');
  });

  it("says a refusal's status and words, and logs it: an older daemon has no such route", async () => {
    const w = await daemonWorld({ file: RUNNING, answer: () => json(NOT_FOUND, { error: 'no such route' }) });
    await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual({
      kind: 'unknown',
      why: 'the daemon answered HTTP 404: {"error":"no such route"}',
      problem: true,
    });
    expect(w.logger.events('error')).toEqual(['cli.cloud_status_models_failed']);
  });

  it('quotes at most 200 characters of a refusal', async () => {
    const w = await daemonWorld({
      file: RUNNING,
      answer: () => new Response('x'.repeat(LONG_BODY_CHARACTERS), { status: SERVER_ERROR }),
    });
    await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual({
      kind: 'unknown',
      why: `the daemon answered HTTP 500: ${'x'.repeat(QUOTED_CHARACTERS)}`,
      problem: true,
    });
  });

  it.each([
    ['not JSON', () => new Response('<html>', { status: OK })],
    ['not an object', () => json(OK, ['a'])],
    ['no models', () => json(OK, {})],
    ['models not a list', () => json(OK, { models: 'qwen' })],
    ['a model that is no string', () => json(OK, { models: ['qwen', NOT_AN_ID] })],
  ])(
    'says an answer that is not a list of model ids (%s) is one, naming no model, and logs it',
    async (_name, answer) => {
      const w = await daemonWorld({ file: RUNNING, answer });
      await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual({
        kind: 'unknown',
        why: BAD_ANSWER,
        problem: true,
      });
      expect(w.logger.events('error')).toEqual(['cli.cloud_status_models_failed']);
    },
  );

  it('says when the daemon cannot be reached after it answered its health check, and logs it', async () => {
    const w = await daemonWorld({
      file: RUNNING,
      answer: () => Promise.reject(new TypeError('fetch failed')),
    });
    await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual({
      kind: 'unknown',
      why: 'the daemon could not be reached: fetch failed',
      problem: true,
    });
    expect(w.logger.events('error')).toEqual(['cli.cloud_status_models_failed']);
  });

  it('gives up on a daemon that does not answer within the bound it is given, and says so', async () => {
    // The bound's signal is the test's: it fires as the bound's own would, with no real time waited (R1-LAT-002).
    const bound = new AbortController();
    const asked: number[] = [];
    const timeout = (ms: number): AbortSignal => {
      asked.push(ms);
      return bound.signal;
    };
    const w = await daemonWorld({
      file: RUNNING,
      answer: (_url, init) => {
        const hung = hangUntilAborted(init);
        bound.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
        return hung;
      },
    });
    await expect(daemonModels(w.ctx, SHORT_ASK_MS, timeout)).resolves.toEqual({
      kind: 'unknown',
      why: 'the daemon did not answer within 25 ms',
      problem: true,
    });
    expect(w.fetches.requests[1]?.init?.signal?.aborted).toBe(true);
    expect(asked).toEqual([SHORT_ASK_MS]);
    expect(w.logger.events('error')).toEqual(['cli.cloud_status_models_failed']);
  });

  it('warns, once, that a daemon of another build may not know the route, and still asks it', async () => {
    const w = await daemonWorld({
      file: RUNNING,
      build: 'new-build',
      answer: () => json(OK, { models: ['qwen3-8b-q4_k_m'] }),
    });
    await expect(daemonModels(w.ctx, MODELS_ASK_MS)).resolves.toEqual({ kind: 'known', ids: ['qwen3-8b-q4_k_m'] });
    expect(w.err).toHaveLength(1);
    expect(w.err[0]).toContain('runs a different build (cli-build-01) than this asha (new-build)');
  });
});

// ------------------------------------------------------------------ the machine's half

describe('the memory, read as the telemetry sampler reads it (machineMemory)', () => {
  const OS = { totalmem: () => MACHINE_BYTES, freemem: () => OS_FREE_BYTES };

  it('reads macOS memory from vm_stat and ps: wired, anonymous and compressed pages used, the machine total', async () => {
    const runner = macRunner();
    const memory = machineMemory({
      platform: 'darwin',
      runner,
      os: OS,
      now: () => READ_AT_MS,
      logger: new RecordingLogger(),
    });
    expect(memory.source).toBe('vm_stat');
    await expect(memory.read()).resolves.toEqual({ usedBytes: USED_BYTES, totalBytes: MACHINE_BYTES });
    expect(runner.lines().sort(byCodeUnit)).toEqual(['ps -axww -o pid=,ppid=,rss=,lstart=,ucomm=', 'vm_stat']);
  });

  it("reads every other platform's from Node's os: total less free, and runs no command", async () => {
    const runner = new FakeRunner();
    const memory = machineMemory({
      platform: 'linux',
      runner,
      os: OS,
      now: () => READ_AT_MS,
      logger: new RecordingLogger(),
    });
    expect(memory.source).toBe('os');
    await expect(memory.read()).resolves.toEqual({ usedBytes: OS_USED_BYTES, totalBytes: MACHINE_BYTES });
    expect(runner.calls).toEqual([]);
  });

  it('fails with the command and why, logged, when vm_stat does not answer; no figure is made up', async () => {
    const logger = new RecordingLogger();
    const runner = new FakeRunner()
      .on('vm_stat', { code: 1, stdout: '', stderr: 'no such program\n' })
      .on('ps', { code: 0, stdout: PS, stderr: '' });
    const memory = machineMemory({ platform: 'darwin', runner, os: OS, now: () => READ_AT_MS, logger });
    await expect(memory.read()).rejects.toThrow(new ReadFailed('vm_stat', 'exited 1: no such program'));
    expect(logger.events('error')).toEqual(['resources.read_failed']);
  });

  it('prints the figures the sampler would send: one reading, one function', async () => {
    const memory = machineMemory({
      platform: 'darwin',
      runner: macRunner(),
      os: OS,
      now: () => READ_AT_MS,
      logger: new RecordingLogger(),
    });
    const sample = await new HostMetrics(
      {
        memorySource: memory.source,
        memory: memory.read,
        cpuLoad: () => 1,
        diskFree: () => Promise.resolve(1),
        agents: () => 0,
        models: () => [],
        others: () => Promise.resolve([]),
      },
      { now: () => START, elapsed: () => START, schedule: () => () => undefined },
      new RecordingLogger(),
    ).take();
    const printed = await hostLines({
      memory: memory.read,
      modelsInUse: () => Promise.resolve({ kind: 'known', ids: [] }),
    });
    expect([sample?.memUsed, sample?.memTotal]).toEqual([USED_BYTES, MACHINE_BYTES]);
    expect(printed).toEqual({
      lines: ['memory:         16.19 GiB used of 64.00 GiB', 'models in use:  none'],
      ok: true,
    });
  });
});

// ------------------------------------------------------------------ the production wiring

// Matches "memory:         16.19 GiB used of 64.00 GiB" (the label padded to 16 characters); rejects "memory: 16.19 GiB".
// https://regex101.com/?regex=%5Ememory%3A%20%7B9%7D%5Cd%2B%5C.%5Cd%7B2%7D%20GiB%20used%20of%20%5Cd%2B%5C.%5Cd%7B2%7D%20GiB%24&testString=memory%3A%20%20%20%20%20%20%20%20%2016.19%20GiB%20used%20of%2064.00%20GiB
const MEMORY_LINE = /^memory: {9}\d+\.\d{2} GiB used of \d+\.\d{2} GiB$/;

describe('asha --cloud status as the CLI composes it', () => {
  it('reads this machine itself and asks the daemon, which is not running here, contacting no address', async () => {
    const runner = macRunner();
    scripted.runner = runner;
    const home = await mkdtemp(join(tmpdir(), 'asha-cloud-status-wired-'));
    await bind(newStore(home));
    const out: string[] = [];
    const err: string[] = [];
    const fetches = new FakeFetch(() => {
      throw new Error('this command contacts no address');
    });
    const ctx = {
      env: { ASHA_HOME: home },
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      fetch: fetches.fetch,
      createLogger: () => new RecordingLogger(),
      pid: OWN_PID,
      isAlive: () => false,
      now: () => START,
      loginName: () => 'olga',
      warnedBuilds: new Set<string>(),
      notedStalePorts: new Set<number>(),
      signal: new AbortController().signal,
    } as unknown as Ctx;
    await expect(cloudCommand(ctx, ['status'])).resolves.toBe(0);
    const lines = out.join('').split('\n');
    expect(lines.filter((line) => line.startsWith('memory:'))).toEqual([expect.stringMatching(MEMORY_LINE)]);
    expect(lines.filter((line) => line.startsWith('models in use:'))).toEqual([
      `models in use:  unknown, ${NOT_RUNNING}`,
    ]);
    expect(fetches.requests).toEqual([]);
    expect(err).toEqual([]);
    // A Mac reads vm_stat and ps, through the scripted runner; any other platform reads Node's os and runs nothing.
    expect(runner.lines().sort(byCodeUnit)).toEqual(
      platform() === 'darwin' ? ['ps -axww -o pid=,ppid=,rss=,lstart=,ucomm=', 'vm_stat'] : [],
    );
  });
});
