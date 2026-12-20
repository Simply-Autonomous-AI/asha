// `LlamaCppServer`; `stopIdle` (`docs/plans/archive/portal-demo-stop.md` R3): an unused server stopped and started
// again on demand, one still starting awaited and its use read again, a successor under the same id kept, and none held
// by a call; `lease`, `holdServer` and `unloadIdle` (`docs/plans/archive/idle-shutdown.md` R1, R2, R5): unloaded at
// exactly 900,000 idle ms and not 1 ms before, never while held, started again by the next lease
// (`model_server.reloaded` with the wait), a hold refused for a server gone or still starting, `stopAll` waiting for an
// unload under way; every server run under the watch, and not ready until the watch names its pid; the key written once
// to the key file, and a write that fails failing the start and forgetting the key; the idle time measured logged, not
// the bound; a lease's hold counted in the turn it is asked for; every deadline, poll and request bound on fake timers,
// still pending 1 ms before it; a remote caller's lease, `evict: false`, passed to the start's admission, a model
// already serving leased with none, and the two orders of a remote and an agent's start racing
// (`cloud-connect-inference` R40)

import { mkdir, mkdtemp, readFile, realpath, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { classify } from '../../src/daemon/agents/index.js';
import type { ChatModelEntry, Engine, ServedEntry } from '../../src/daemon/definitions/index.js';
import { JobFolderRefused } from '../../src/daemon/jobs/folder.js';
import type { JobRecord } from '../../src/daemon/jobs/record.js';
import { JobRunner, type JobRunnerProps } from '../../src/daemon/jobs/runner.js';
import { JobStore } from '../../src/daemon/jobs/store.js';
import { EngineFailed } from '../../src/daemon/engine-store/index.js';
import {
  CHAT_CACHE_RAM_MIB,
  LlamaCppServer,
  ModelServerFailed,
  ModelServerRefused,
  realOrphanSweep,
  RunFileInvalid,
  type LlamaCppServerProps,
  type RunFileRequest,
  type ModelAdmission,
  type ModelEndpoint,
} from '../../src/daemon/model-server/index.js';
import type { CachedModel } from '../../src/daemon/model-store/index.js';
import { CommandNotFound, LogWriteFailed } from '../../src/daemon/process/index.js';
import { chatCompletion } from '../../src/daemon/model-gateway/index.js';
import { RunModelService } from '../../src/daemon/run-models/service.js';
import { FakeFetch, FakeLauncher, type FakeProcess, FakeRunner, RecordingLogger, ok } from '../helpers/fakes.js';
import { sseResponse } from '../helpers/llama-stream.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { present } from '../../src/shared/assert-present.js';
import { machineScheduler, type RealScheduler } from '../helpers/scheduler.js';
import { skipOffMacOS } from '../helpers/host-platform.js';

// Every rm through node:fs/promises, recorded as it is called and then done for real: the moment stopAll removes the
// key file is then seen without waiting on the filesystem (the unit-tests review R2-SEM-087).
const removals = vi.hoisted(() => ({ calls: [] as unknown[][] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    rm: async (...args: Parameters<typeof real.rm>) => {
      removals.calls.push(args);
      await real.rm(...args);
    },
  };
});

const ENTRY: ChatModelEntry = {
  kind: 'chat',
  id: 'demo-model',
  repo: 'Org/Demo-GGUF',
  revision: '23749fefcc72300e3a2ad315e1317431b06b590a',
  weights: 'model.gguf',
  files: [{ path: 'model.gguf', size: 1, sha256: 'a'.repeat(64) }],
  license: { id: 'apache-2.0', source: 'https://example/LICENSE', verified: '2026-09-26' },
  serve: { contextSize: 4096, residentPeakGiB: 3.5 },
  chat: {},
  toolCallStart: '<tool_call>\n',
};
const CACHED: CachedModel = { dir: '/models/sha256-x', weightsPath: '/models/sha256-x/model.gguf', status: 'cached' };
const LISTENING = 'main: server is listening on http://127.0.0.1:5555 - starting the main loop';
const BASE_URL = 'http://127.0.0.1:5555';
/** `--parallel <n> --ctx-size <n × context>`: the four arguments a chat entry's slots set. */
const SLOT_ARGS = 4;
const HEALTH = `${BASE_URL}/health`;
const PROBE = 'llama-server --version';
/** Fakes the timers a start and a stop run on: the readiness deadline, the health poll's sleep, a stop's grace. */
function useFakeTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

/** Lets pending promise callbacks (e.g. the exited handler) run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A scheduler that admits, or refuses with `refusal`, recording each request and each call on a holder (R6). */
class FakeAdmission {
  readonly calls: string[] = [];
  /** Each request as it was asked, whole (cloud-connect-inference R40's `evict`). */
  readonly requests: Parameters<ModelAdmission['admit']>[0][] = [];
  refusal: string | undefined;
  readonly scheduler: Pick<ModelAdmission, 'admit'> = {
    admit: (request) => {
      this.requests.push(request);
      this.calls.push(`admit ${request.kind} ${request.name} ${String(request.needGiB)}`);
      if (this.refusal !== undefined)
        return Promise.resolve({ ok: false, reason: 'insufficient_resources', detail: this.refusal });
      const calls = this.calls;
      return Promise.resolve({
        ok: true,
        holder: {
          setProcess: (pid, at) => {
            calls.push(`setProcess ${String(pid)} ${at}`);
          },
          resize: () => Promise.reject(new Error('not resized')),
          inUse: (busy) => {
            calls.push(`inUse ${String(busy)}`);
          },
          touch: () => {
            calls.push('touch');
          },
          stopping: () => {
            calls.push('stopping');
          },
          release: () => {
            calls.push('release');
          },
        },
      });
    },
  };
}

describe('LlamaCppServer', () => {
  let admitting: FakeAdmission;
  let logDir: string;
  let logger: RecordingLogger;
  let launcher: FakeLauncher;

  beforeEach(async () => {
    logDir = await mkdtemp(join(tmpdir(), 'asha-ms-'));
    logger = new RecordingLogger();
    launcher = new FakeLauncher();
    removals.calls = [];
    admitting = new FakeAdmission();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function server(
    runner: FakeRunner,
    fake: FakeFetch,
    readyTimeoutMs = 5_000,
    now: () => number = () => Date.now(),
    more: Partial<Pick<LlamaCppServerProps, 'launcher' | 'writeKeyFile' | 'engines'>> = {},
    startedAtOf?: ModelAdmission['startedAtOf'],
  ) {
    const made = new LlamaCppServer({
      now,
      runner,
      launcher,
      logger,
      fetch: fake.fetch,
      logDir,
      readyTimeoutMs,
      keyFile: join(logDir, 'model-server.key'),
      writeKeyFile: writePrivateFile,
      orphans: realOrphanSweep,
      ...more,
    });
    made.admitWith({
      admit: admitting.scheduler.admit,
      startedAtOf: startedAtOf ?? (() => Promise.resolve('Wed Nov 25 17:06:02 2026')),
    });
    return made;
  }

  const llamaInstalled = () => new FakeRunner().on(PROBE, ok('version: 6000'));
  const healthy = () => new FakeFetch(() => new Response('{"status":"ok"}', { status: 200 }));
  const announceOnLaunch = () => {
    launcher.onLaunch = (p) => {
      p.emit(LISTENING);
    };
  };
  /** The next process `on` launches, once `script` has run on it: by then its start's deadline is armed. */
  const nextLaunch = (script: (p: FakeProcess) => void, on: FakeLauncher = launcher): Promise<FakeProcess> =>
    new Promise((resolve) => {
      on.onLaunch = (p) => {
        script(p);
        resolve(p);
      };
    });
  const keyFile = () => join(logDir, 'model-server.key');
  /** The one rm stopAll makes: its key file, forced, so an absent file is no error. */
  const keyRemoved = () => [[keyFile(), { force: true }]];
  /** The key the instance wrote to its key file: the one every endpoint it hands out must carry. */
  const writtenKey = async () => (await readFile(keyFile(), 'utf8')).trim();
  /** The endpoint of `model` on BASE_URL, with the key written. */
  const endpointOf = async (model = 'demo-model'): Promise<ModelEndpoint> => ({
    baseUrl: BASE_URL,
    model,
    apiKey: await writtenKey(),
  });
  /** The record a launch of `model` logs as it begins. */
  const launching = (model = 'demo-model') => ({
    level: 'info',
    event: 'model_server.launching',
    fields: { model, weights: CACHED.weightsPath, logFile: join(logDir, `model-server-${model}.log`), engine: 'stock' },
  });
  /** The record `p`'s start logs once ready: llama-server's own pid, as the fake's watch names it (its own + 50,000), and the watch's. */
  const readyOf = (p: FakeProcess, model = 'demo-model', baseUrl = BASE_URL) => ({
    level: 'info',
    event: 'model_server.ready',
    fields: { model, baseUrl, pid: present(p.pid, 'pid') + 50_000, watchPid: p.pid },
  });
  /** An exit nobody asked for, as the exited handler warns of it. */
  const exitedOf = (code: number | null, signal: NodeJS.Signals | null, model = 'demo-model') => ({
    level: 'warn',
    event: 'model_server.exited',
    fields: { model, code, signal },
  });
  /** The whole argument list a chat entry of `model` (ENTRY's weights and context) is launched with, before any projector's. */
  const chatArgs = (model = 'demo-model') => [
    '--model',
    '/models/sha256-x/model.gguf',
    '--alias',
    model,
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    // Four slots, each with the entry's 4,096-token context: the pool is 4 × 4,096 (debt D17).
    '--parallel',
    '4',
    '--ctx-size',
    '16384',
    '--api-key-file',
    join(logDir, 'model-server.key'),
    '--jinja',
    '--prefill-assistant',
    // Prompt caching, explicit so the user's LLAMA_ARG_CACHE_* cannot change it (prompt-prefix R9): prefix reuse
    // within a slot and through the host prompt store, never chunk reuse, and the selection threshold pinned.
    '--cache-prompt',
    '--cache-ram',
    String(CHAT_CACHE_RAM_MIB),
    '--cache-idle-slots',
    '--cache-reuse',
    '0',
    '--slot-prompt-similarity',
    '0.10',
  ];
  /**
   * The launch options every llama-server of `model` is started with, whole: the emptied key variable, the watch that
   * ends it with its daemon, its own log file, and the line reader that finds its address — nothing else.
   */
  const launchOptions = (model = 'demo-model') => ({
    env: { LLAMA_API_KEY: '' },
    dieWithParent: true,
    logFile: join(logDir, `model-server-${model}.log`),
    onLine: expect.any(Function) as unknown,
  });
  /**
   * Every double's record in one value: the commands run, each launch's signals, each request's URL, every log record,
   * and every rm (the key file's removal, which only stopAll makes).
   */
  const record = (runner: FakeRunner, fake: FakeFetch, on: FakeLauncher = launcher) => ({
    commands: runner.lines(),
    signals: on.launched.map((p) => p.signals),
    requests: fake.requests.map((r) => r.url),
    log: logger.entries,
    removals: removals.calls,
  });

  it('serves a chat entry with the slots its catalogue entry names, each of its context, and four when it names none (R261)', async () => {
    const runner = llamaInstalled();
    const fake = new FakeFetch(() => new Response('', { status: 200 }));
    announceOnLaunch();
    const two: ChatModelEntry = { ...ENTRY, id: 'demo-two', serve: { ...ENTRY.serve, slots: 2 } };
    await server(runner, fake).ensureServing(two, CACHED);
    const p = present(launcher.launched[0], 'launcher.launched[0]');
    const four = chatArgs('demo-two');
    const at = four.indexOf('--parallel');
    expect(p.args).toEqual([
      ...four.slice(0, at),
      '--parallel',
      '2',
      '--ctx-size',
      '8192',
      ...four.slice(at + SLOT_ARGS),
    ]);
  });

  it('launches an embedding model for embeddings only: pooled as its entry says, batch as big as its context, no chat template', async () => {
    const runner = llamaInstalled();
    const fake = new FakeFetch(() => new Response('', { status: 200 }));
    announceOnLaunch();
    const embedding: ServedEntry = {
      ...ENTRY,
      kind: 'embedding',
      id: 'demo-embed',
      serve: { contextSize: 8192, pooling: 'last', residentPeakGiB: 1.2 },
      embed: { dimensions: 1024, queryTemplate: 'Q:{text}' },
    };
    const endpoint = await server(runner, fake).ensureServing(embedding, CACHED);
    const p = present(launcher.launched[0], 'launcher.launched[0]');
    expect(endpoint).toEqual(await endpointOf('demo-embed'));
    expect(p.options).toStrictEqual(launchOptions('demo-embed'));
    expect(p.args).toEqual([
      '--model',
      '/models/sha256-x/model.gguf',
      '--alias',
      'demo-embed',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--ctx-size',
      '8192',
      '--api-key-file',
      join(logDir, 'model-server.key'),
      '--embeddings',
      '--pooling',
      'last',
      '--ubatch-size',
      '8192',
    ]);
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [[]],
      requests: [HEALTH],
      log: [launching('demo-embed'), readyOf(p, 'demo-embed')],
    });
  });

  it('launches llama-server with the exact arguments, polls /health every 250 ms, each request bounded at 2,000 ms, and is ready once it turns 200', async () => {
    const runner = llamaInstalled();
    const statuses = [503, 200];
    const fake = new FakeFetch(() => new Response('', { status: present(statuses.shift(), 'statuses.shift()') }));
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    useFakeTimers();
    try {
      const launched = nextLaunch((p) => {
        p.emit('build: 6000 (abc)');
        p.emit(LISTENING);
      });
      let ready: ModelEndpoint | undefined;
      const serving = server(runner, fake)
        .ensureServing(ENTRY, CACHED)
        .then((endpoint) => (ready = endpoint));
      const p = await launched;
      await settle();
      // The first check answered 503: the deadline and the poll's sleep are armed, and the next check waits 250 ms.
      expect([fake.requests.length, vi.getTimerCount()]).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(249);
      expect([fake.requests.length, ready]).toEqual([1, undefined]);
      await vi.advanceTimersByTimeAsync(1);
      const endpoint = await serving;

      expect([fake.requests.length, vi.getTimerCount()]).toEqual([2, 0]);
      expect(endpoint).toEqual(await endpointOf());
      expect(p.command).toBe('llama-server');
      expect(p.args).toEqual(chatArgs());
      // LLAMA_API_KEY in the daemon's environment would add a key; emptied, it adds none. No cwd, removeEnv or
      // onOutput: the options are these four.
      expect(p.options).toStrictEqual(launchOptions());
      // Each check is bounded at 2,000 ms by a signal of its own, and carries nothing else.
      expect(timeouts.mock.calls).toEqual([[2_000], [2_000]]);
      expect(
        fake.requests.map((r, i) => [Object.keys(r.init ?? {}), r.init?.signal === timeouts.mock.results[i]?.value]),
      ).toEqual([
        [['signal'], true],
        [['signal'], true],
      ]);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [[]],
        requests: [HEALTH, HEALTH],
        log: [launching(), readyOf(p)],
      });
    } finally {
      timeouts.mockRestore();
    }
  });

  it('a chat entry with mmproj is launched with the chat arguments then --mmproj <cached path> --image-max-tokens 512 and nothing more; a chat entry without mmproj gets neither (3d-modeler R9; A9)', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const withMmproj: ServedEntry = {
      ...ENTRY,
      id: 'vision-model',
      files: [...ENTRY.files, { path: 'mmproj.gguf', size: 2, sha256: 'b'.repeat(64) }],
      mmproj: 'mmproj.gguf',
    };
    const s = server(runner, fake);
    const vision = await s.ensureServing(withMmproj, CACHED);
    const plain = await s.ensureServing(ENTRY, CACHED);
    const [withP, withoutP] = [
      present(launcher.launched[0], 'launcher.launched[0]'),
      present(launcher.launched[1], 'launcher.launched[1]'),
    ];
    expect([vision, plain]).toEqual([await endpointOf('vision-model'), await endpointOf()]);
    expect([withP.args, withoutP.args]).toEqual([
      [...chatArgs('vision-model'), '--mmproj', '/models/sha256-x/mmproj.gguf', '--image-max-tokens', '512'],
      chatArgs(),
    ]);
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE, PROBE],
      signals: [[], []],
      requests: [HEALTH, HEALTH],
      log: [launching('vision-model'), readyOf(withP, 'vision-model'), launching(), readyOf(withoutP)],
    });
  });

  describe("an entry's engine (model-builds R11, R13; the lead's implementation call, 2026-11-26)", () => {
    const COMMIT = 'b1b770d90d94cad9e9ea5b993bdbc383a522fb28';
    const ENGINE: Engine = {
      id: 'llama-cpp-1.0.0',
      repo: 'ggml-org/llama.cpp',
      ref: 'refs/tags/v1.0.0',
      commit: COMMIT,
      cmake: ['-DGGML_METAL=ON'],
      license: { id: 'MIT', source: 'https://example/LICENSE', sha256: 'c'.repeat(64), verified: '2026-11-26' },
      analysis: {
        basis: 'upstream-release',
        tag: 'v1.0.0',
        tagObject: 'd'.repeat(40),
        verified: '2026-11-26',
        record: 'engines/analyses/llama-cpp-1.0.0.md',
      },
    };
    const BINARY = '/home/u/engines/llama-cpp-1.0.0-b1b770d90d94/bin/llama-server';
    const WITH_ENGINE: ServedEntry = {
      ...ENTRY,
      engine: 'llama-cpp-1.0.0',
      serve: { ...ENTRY.serve, residentPeakGiB: 10, args: ['--flash-attn', 'auto'] },
    };
    /** The engine half of the server's props, recording each locate and find. */
    function engines(locate: (engine: Engine) => Promise<string> = () => Promise.resolve(BINARY)) {
      const located: Engine[] = [];
      const found: string[] = [];
      const exact = new FakeLauncher();
      return {
        located,
        found,
        exact,
        props: {
          store: {
            locate: (engine: Engine) => {
              located.push(engine);
              return locate(engine);
            },
          },
          find: (id: string) => {
            found.push(id);
            return Promise.resolve(ENGINE);
          },
          launcher: exact,
          env: { HOME: '/Users/u', TMPDIR: '/var/t/' },
          dir: '/home/u/engines',
        },
      };
    }

    it('starts the located binary by its absolute path, through the exact-environment launcher, with PATH, HOME and TMPDIR alone, then --offline --no-ui and serve.args; no Homebrew probe; and locates it again at every start', async () => {
      const runner = new FakeRunner();
      const fake = healthy();
      const e = engines();
      e.exact.onLaunch = (p) => {
        p.emit(LISTENING);
      };
      const clock = { now: 1_000_000 };
      const s = server(runner, fake, 5_000, () => clock.now, { engines: e.props });
      expect(await s.ensureServing(WITH_ENGINE, CACHED)).toEqual(await endpointOf());
      const p = present(e.exact.launched[0], 'the engine launch');
      expect([p.command, p.args, p.options]).toStrictEqual([
        BINARY,
        [...chatArgs(), '--offline', '--no-ui', '--flash-attn', 'auto'],
        {
          env: { PATH: '/usr/bin:/bin', HOME: '/Users/u', TMPDIR: '/var/t/' },
          dieWithParent: true,
          logFile: join(logDir, 'model-server-demo-model.log'),
          onLine: expect.any(Function) as unknown,
        },
      ]);
      expect([runner.lines(), launcher.launched.length, e.found, e.located]).toEqual([
        [],
        0,
        ['llama-cpp-1.0.0'],
        [ENGINE],
      ]);
      expect(logger.entries[0]).toEqual({
        ...launching(),
        fields: { ...launching().fields, engine: { id: 'llama-cpp-1.0.0', commit: COMMIT } },
      });
      // An idle unload, then a lease: the next start locates the binary again, and builds nothing (`locate` alone).
      clock.now += 900_000;
      const unloading = s.unloadIdle(900_000);
      await settle();
      p.exit(143, null);
      expect(await unloading).toEqual(['demo-model']);
      const lease = await s.lease(WITH_ENGINE, CACHED);
      lease.release();
      expect([e.located, e.exact.launched.length, launcher.launched.length]).toEqual([[ENGINE, ENGINE], 2, 0]);
    });

    it('the engine in the launch record: {id, commit} for an engine, "stock" for an entry without one (R13)', async () => {
      const fake = healthy();
      const e = engines();
      e.exact.onLaunch = (p) => {
        p.emit(LISTENING);
      };
      announceOnLaunch();
      const s = server(llamaInstalled(), fake, 5_000, () => Date.now(), { engines: e.props });
      await s.ensureServing(WITH_ENGINE, CACHED);
      await s.ensureServing({ ...ENTRY, id: 'other-model' }, CACHED);
      expect(
        logger.entries
          .filter((r) => r.event === 'model_server.launching')
          .map((r) => [r.fields['model'], r.fields['engine']]),
      ).toEqual([
        ['demo-model', { id: 'llama-cpp-1.0.0', commit: COMMIT }],
        ['other-model', 'stock'],
      ]);
    });

    it("fails a start whose locate fails as a server that did not start, the engine's reason in its detail, nothing launched", async () => {
      const runner = new FakeRunner();
      const e = engines(() =>
        Promise.reject(new EngineFailed('engine_binary_mismatch', 'bin/llama-server has sha256 x')),
      );
      const error = await server(runner, healthy(), 5_000, () => Date.now(), { engines: e.props })
        .ensureServing(WITH_ENGINE, CACHED)
        .catch((caught: unknown) => caught);
      expect(error).toStrictEqual(
        new ModelServerFailed('demo-model', 'engine_binary_mismatch: bin/llama-server has sha256 x'),
      );
      expect((error as Error).cause).toBeInstanceOf(EngineFailed);
      expect(classify(error)).toBe('model_server');
      expect([runner.lines(), launcher.launched.length, e.exact.launched.length]).toEqual([[], 0, 0]);
    });

    it("serves engines given after its construction, once (serveEngines; the lead's wiring call (b))", async () => {
      const fake = healthy();
      const e = engines();
      e.exact.onLaunch = (p) => {
        p.emit(LISTENING);
      };
      const s = server(new FakeRunner(), fake);
      s.serveEngines(e.props);
      expect(await s.ensureServing(WITH_ENGINE, CACHED)).toEqual(await endpointOf());
      expect([e.located, e.exact.launched.length]).toEqual([[ENGINE], 1]);
      expect(() => {
        s.serveEngines(e.props);
      }).toThrow(new Error('the model server was given its engines already'));
      const given = server(new FakeRunner(), fake, 5_000, () => Date.now(), { engines: e.props });
      expect(() => {
        given.serveEngines(e.props);
      }).toThrow(new Error('the model server was given its engines already'));
    });

    it('refuses an entry with an engine on a server given no engines, launching nothing', async () => {
      const runner = new FakeRunner();
      await expect(server(runner, healthy()).ensureServing(WITH_ENGINE, CACHED)).rejects.toStrictEqual(
        new ModelServerFailed(
          'demo-model',
          'it names the engine llama-cpp-1.0.0, and this model server serves no engine',
        ),
      );
      expect([runner.lines(), launcher.launched.length]).toEqual([[], 0]);
    });
  });

  it("ready bound: waits an entry's own serve.readyTimeoutMs, 600,000, and one without the server's 120,000, each named (model-builds R25, A27)", async () => {
    useFakeTimers();
    const failed: unknown[] = [];
    for (const [entry, ms] of [
      [{ ...ENTRY, serve: { ...ENTRY.serve, readyTimeoutMs: 600_000 } } as ServedEntry, 600_000],
      [ENTRY, 120_000],
    ] as const) {
      const runner = llamaInstalled();
      const fake = healthy();
      launcher.namesPid = false;
      const launched = nextLaunch((p) => {
        p.emit(LISTENING);
      });
      const failing = server(runner, fake, 120_000)
        .ensureServing(entry, CACHED)
        .catch((e: unknown) => e);
      await launched;
      await settle();
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      failed.push(await failing);
    }
    expect(failed).toStrictEqual([
      new ModelServerFailed('demo-model', `not healthy within 600000 ms:\n${LISTENING}`),
      // The second start appends to the same model's log, so its tail holds both starts' lines.
      new ModelServerFailed('demo-model', `not healthy within 120000 ms:\n${LISTENING}\n${LISTENING}`),
    ]);
  });

  it('is not ready until the watch has named the pid of the llama-server it runs (idle-shutdown R5): its deadline passes, at exactly readyTimeoutMs, with no health check polled', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    launcher.namesPid = false;
    useFakeTimers();
    const launched = nextLaunch((p) => {
      p.emit(LISTENING);
    });
    const failing = server(runner, fake, 300)
      .ensureServing(ENTRY, CACHED)
      .catch((e: unknown) => e);
    await launched;
    await settle();
    // Announced but never named: the deadline is the only timer, and nothing is polled.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(299);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
    const error = await failing;

    expect(error).toStrictEqual(new ModelServerFailed('demo-model', `not healthy within 300 ms:\n${LISTENING}`));
    expect((error as Error).message).toBe(`serving demo-model failed: not healthy within 300 ms:\n${LISTENING}`);
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [['SIGKILL']],
      requests: [],
      log: [launching()],
    });
  });

  it("keeps the host prompt store at 8,192 MiB, the owner's answer to model-server-memory (prompt-prefix R9)", () => {
    expect(CHAT_CACHE_RAM_MIB).toBe(8_192);
  });

  it("reads the port from llama.cpp 0.5.0's announcement, which changed its wording", async () => {
    // llama.cpp 0.5.0 (build 11146, commit 7fe450e19; Homebrew, 2026-09-27) prints this line, where
    // build 8130 printed LISTENING above. Before the fix, a 0.5.0 server was never seen as up.
    const runner = llamaInstalled();
    const fake = healthy();
    launcher.onLaunch = (p) => {
      p.emit('0.02.762.784 I srv  llama_server: listening on http://127.0.0.1:65298');
    };

    const endpoint = await server(runner, fake, 1_000).ensureServing(ENTRY, CACHED);

    expect(endpoint).toEqual({ ...(await endpointOf()), baseUrl: 'http://127.0.0.1:65298' });
    const p = present(launcher.launched[0], 'launcher.launched[0]');
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [[]],
      requests: ['http://127.0.0.1:65298/health'],
      log: [launching(), readyOf(p, 'demo-model', 'http://127.0.0.1:65298')],
    });
  });

  it('returns the same endpoint for a second ensureServing without launching again', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const s = server(runner, fake);

    const first = await s.ensureServing(ENTRY, CACHED);
    const second = await s.ensureServing(ENTRY, CACHED);

    expect(second).toEqual(await endpointOf());
    expect(second).toBe(first);
    const p = present(launcher.launched[0], 'launcher.launched[0]');
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [[]],
      requests: [HEALTH],
      log: [launching(), readyOf(p)],
    });
  });

  it('fails with the log tail when the process exits before becoming healthy', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    launcher.onLaunch = (p) => {
      p.emit('llama_model_load: error loading model: invalid magic');
      p.exit(1);
    };

    const error = await server(runner, fake)
      .ensureServing(ENTRY, CACHED)
      .catch((e: unknown) => e);
    await settle();

    // The log's tail, from its first line: the watch's naming the pid, then llama-server's own.
    const watchPid = present(present(launcher.launched[0], 'launcher.launched[0]').pid, 'pid');
    const detail =
      'llama-server exited (code 1, signal null) before becoming healthy:\n' +
      `asha-watch: pid ${String(watchPid + 50_000)}\n` +
      'llama_model_load: error loading model: invalid magic';
    expect(error).toStrictEqual(new ModelServerFailed('demo-model', detail));
    expect((error as Error).message).toBe(`serving demo-model failed: ${detail}`);
    // SIGKILL, though it has exited: a failed start always sends it.
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [['SIGKILL']],
      requests: [],
      log: [launching(), exitedOf(1, null)],
    });
  });

  it('kills the process with SIGKILL when it never announces: its deadline passes at exactly readyTimeoutMs', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    useFakeTimers();
    const launched = nextLaunch((p) => {
      p.emit('loading model…');
    });
    const failing = server(runner, fake, 100)
      .ensureServing(ENTRY, CACHED)
      .catch((e: unknown) => e);
    const p = await launched;
    await settle();
    expect([vi.getTimerCount(), p.signals]).toEqual([1, []]);
    await vi.advanceTimersByTimeAsync(99);
    expect([vi.getTimerCount(), p.signals]).toEqual([1, []]);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
    const error = await failing;

    const detail = `not healthy within 100 ms:\nasha-watch: pid ${String(present(p.pid, 'pid') + 50_000)}\nloading model…`;
    expect(error).toStrictEqual(new ModelServerFailed('demo-model', detail));
    expect((error as Error).message).toBe(`serving demo-model failed: ${detail}`);
    // SIGKILL, which the launcher sends to the watch's whole group: llama-server with it.
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [['SIGKILL']],
      requests: [],
      log: [launching()],
    });
  });

  it("names the poll's last check, beside the log tail, when /health stays 503 past readyTimeoutMs, and polls no more", async () => {
    // One deadline owns the wait (the s4 review R1-RELIABILITY-001): announced and polled but never healthy, the
    // timer's message carries both the last completed health check and the log tail — whichever of the poll's own
    // deadline and the timer used to win decided whether the tail was there at all.
    const runner = llamaInstalled();
    const fake = new FakeFetch(() => new Response('', { status: 503 }));
    useFakeTimers();
    const launched = nextLaunch((p) => {
      p.emit(LISTENING);
    });
    const failing = server(runner, fake, 300)
      .ensureServing(ENTRY, CACHED)
      .catch((e: unknown) => e);
    const p = await launched;
    await settle();
    // Checked at 0 and 250 ms; the deadline at 300 ms.
    await vi.advanceTimersByTimeAsync(299);
    expect([fake.requests.length, p.signals, vi.getTimerCount()]).toEqual([2, [], 2]);
    await vi.advanceTimersByTimeAsync(1);
    const error = await failing;

    // The tail runs from the watch's line naming the pid (as in the exit test above) to the announcement.
    const detail =
      `not healthy within 300 ms; last check: GET /health answered HTTP 503:\n` +
      `asha-watch: pid ${String(present(p.pid, 'pid') + 50_000)}\n${LISTENING}`;
    expect(error).toStrictEqual(new ModelServerFailed('demo-model', detail));
    expect((error as Error).message).toBe(`serving demo-model failed: ${detail}`);
    // The poll's sleep, due at 500 ms, ends with no further check: the failed start stopped it.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(vi.getTimerCount()).toBe(0);
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [['SIGKILL']],
      requests: [HEALTH, HEALTH],
      log: [launching()],
    });
  });

  it('launches again after a failed start', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    let attempt = 0;
    launcher.onLaunch = (p) => {
      attempt += 1;
      if (attempt === 1) p.exit(1);
      else p.emit(LISTENING);
    };
    const s = server(runner, fake);

    const error = await s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e);
    const failed = present(launcher.launched[0], 'launcher.launched[0]');
    const detail = `llama-server exited (code 1, signal null) before becoming healthy:\nasha-watch: pid ${String(present(failed.pid, 'pid') + 50_000)}`;
    expect(error).toStrictEqual(new ModelServerFailed('demo-model', detail));
    expect((error as Error).message).toBe(`serving demo-model failed: ${detail}`);
    await expect(s.ensureServing(ENTRY, CACHED)).resolves.toEqual(await endpointOf());
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE, PROBE],
      signals: [['SIGKILL'], []],
      requests: [HEALTH],
      log: [
        launching(),
        exitedOf(1, null),
        launching(),
        readyOf(present(launcher.launched[1], 'launcher.launched[1]')),
      ],
    });
  });

  it('requires a fresh key it writes 0600 over a leftover file, sends it only by file, and the gateway sends it (A8)', async () => {
    const leftover = 'f'.repeat(64);
    await writeFile(keyFile(), `${leftover}\n`, { mode: 0o644 });
    const runner = llamaInstalled();
    const fake = new FakeFetch((url) =>
      url.endsWith('/health') ? new Response('{"status":"ok"}', { status: 200 }) : sseResponse({ content: ['hi'] }),
    );
    announceOnLaunch();

    const endpoint = await server(runner, fake).ensureServing(ENTRY, CACHED);

    const p = present(launcher.launched[0], 'launcher.launched[0]');
    const args = p.args;
    expect(args.slice(args.indexOf('--api-key-file'), args.indexOf('--api-key-file') + 2)).toEqual([
      '--api-key-file',
      keyFile(),
    ]);
    expect(args).not.toContain('--api-key');
    expect(args.join(' ')).not.toContain(endpoint.apiKey);
    expect(((await stat(keyFile())).mode & 0o777).toString(8), 'model-server.key mode').toBe('600');
    const key = await writtenKey();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toBe(leftover);
    expect(endpoint.apiKey).toBe(key);
    // The readiness poll sends no key: llama-server leaves /health open.
    expect(fake.requests.map((r) => [r.url, new Headers(r.init?.headers).get('authorization')])).toEqual([
      [HEALTH, null],
    ]);

    await chatCompletion({
      fetch: fake.fetch,
      endpoint,
      chatDefaults: {},
      toolCallStart: '<tool_call>\n',
      hasMmproj: false,
      hasAudio: false,
      request: { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 },
    });
    const secondRequest = present(fake.requests[1], 'fake.requests[1]');
    expect(new Headers(secondRequest.init?.headers).get('authorization')).toBe(`Bearer ${key}`);
    // Neither record names the key.
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [[]],
      requests: [HEALTH, `${BASE_URL}/v1/chat/completions`],
      log: [launching(), readyOf(p)],
    });
  });

  it('shares one key across every server it starts, written to the key file, and removes the file at stopAll, which sends each SIGTERM', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const s = server(runner, fake);
    const chat = await s.ensureServing(ENTRY, CACHED);
    const other = await s.ensureServing({ ...ENTRY, id: 'other-model' }, CACHED);
    expect(other.apiKey).toBe(chat.apiKey);
    expect(await writtenKey()).toBe(chat.apiKey);

    const stopping = s.stopAll();
    expect(launcher.launched.map((p) => p.signals)).toEqual([['SIGTERM'], ['SIGTERM']]);
    for (const p of launcher.launched) p.exit(0);
    await stopping;
    await expect(stat(keyFile())).rejects.toThrow('ENOENT');
    const [first, second] = [
      present(launcher.launched[0], 'launcher.launched[0]'),
      present(launcher.launched[1], 'launcher.launched[1]'),
    ];
    expect(record(runner, fake)).toEqual({
      removals: keyRemoved(),
      commands: [PROBE, PROBE],
      signals: [['SIGTERM'], ['SIGTERM']],
      requests: [HEALTH, HEALTH],
      log: [
        launching(),
        readyOf(first),
        launching('other-model'),
        readyOf(second, 'other-model'),
        { level: 'info', event: 'model_server.stopped', fields: { model: 'demo-model' } },
        { level: 'info', event: 'model_server.stopped', fields: { model: 'other-model' } },
      ],
    });
  });

  it('stopAll sends SIGTERM, waits for the exit, and logs stopped — not an unexpected exit', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const s = server(runner, fake);
    await s.ensureServing(ENTRY, CACHED);
    const p: FakeProcess = present(launcher.launched[0], 'launcher.launched[0]');
    logger.entries.length = 0;

    let stopped = false;
    const stopping = s.stopAll().then(() => (stopped = true));
    await settle();
    // Settled, and still waiting for the exit: nothing logged, the key file not yet removed.
    expect([p.signals, stopped, logger.entries, removals.calls]).toEqual([['SIGTERM'], false, [], []]);
    p.exit(null, 'SIGTERM');
    await stopping;
    expect(stopped).toBe(true);

    expect(record(runner, fake)).toEqual({
      removals: keyRemoved(),
      commands: [PROBE],
      signals: [['SIGTERM']],
      requests: [HEALTH],
      log: [{ level: 'info', event: 'model_server.stopped', fields: { model: 'demo-model' } }],
    });
  });

  it('warns on an exit nobody asked for, and serves again by relaunching', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const s = server(runner, fake);
    await s.ensureServing(ENTRY, CACHED);
    logger.entries.length = 0;

    present(launcher.launched[0], 'launcher.launched[0]').exit(-1, 'SIGSEGV');
    await settle();

    expect(logger.entries).toEqual([exitedOf(-1, 'SIGSEGV')]);
    await expect(s.ensureServing(ENTRY, CACHED)).resolves.toEqual(await endpointOf());
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE, PROBE],
      signals: [[], []],
      requests: [HEALTH, HEALTH],
      log: [exitedOf(-1, 'SIGSEGV'), launching(), readyOf(present(launcher.launched[1], 'launcher.launched[1]'))],
    });
  });

  it('logs model_server.log_failed, not spawn_failed, when a served model ends with its log unwritten, and serves again by relaunching', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const s = server(runner, fake);
    await s.ensureServing(ENTRY, CACHED);
    logger.entries.length = 0;
    const logFile = join(logDir, 'model-server-demo-model.log');
    const failed = new LogWriteFailed(
      logFile,
      'llama-server exited (code -1, signal SIGSEGV)',
      Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }),
    );

    // The launcher's exited rejects so once the server has exited with its log unwritten.
    present(launcher.launched[0], 'launcher.launched[0]').failToStart(failed);
    await settle();

    const logFailed = {
      level: 'error',
      event: 'model_server.log_failed',
      fields: { model: 'demo-model', logFile, error: failed },
    };
    expect(logger.entries).toEqual([logFailed]);
    await expect(s.ensureServing(ENTRY, CACHED)).resolves.toEqual(await endpointOf());
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE, PROBE],
      signals: [[], []],
      requests: [HEALTH, HEALTH],
      log: [logFailed, launching(), readyOf(present(launcher.launched[1], 'launcher.launched[1]'))],
    });
  });

  // docs/plans/archive/portal-demo-stop.md R3.
  it('stopIdle stops each server no agent needs and logs stopped_idle, keeps one in use, and a later ensureServing starts it again', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const s = server(runner, fake);
    const OTHER: ServedEntry = { ...ENTRY, id: 'other-model' };
    await s.ensureServing(ENTRY, CACHED);
    await s.ensureServing(OTHER, CACHED);
    const [idle, used] = [
      present(launcher.launched[0], 'launcher.launched[0]'),
      present(launcher.launched[1], 'launcher.launched[1]'),
    ];
    logger.entries.length = 0;

    const stopping = s.stopIdle(() => new Set(['other-model']));
    await settle();
    expect(idle.signals).toEqual(['SIGTERM']);
    expect(used.signals).toEqual([]);
    idle.exit(null, 'SIGTERM');
    await expect(stopping).resolves.toEqual(['demo-model']);
    await settle();

    const stoppedIdle = { level: 'info', event: 'model_server.stopped_idle', fields: { model: 'demo-model' } };
    expect(logger.entries).toEqual([stoppedIdle]);
    await s.ensureServing(ENTRY, CACHED);
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE, PROBE, PROBE],
      signals: [['SIGTERM'], [], []],
      requests: [HEALTH, HEALTH, HEALTH],
      log: [stoppedIdle, launching(), readyOf(present(launcher.launched[2], 'launcher.launched[2]'))],
    });
  });

  it('stopIdle awaits a server still starting, then reads inUse again: one a launch took meanwhile is kept', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    const s = server(runner, fake);
    const launched = nextLaunch(() => undefined);
    const serving = s.ensureServing(ENTRY, CACHED);
    const p = await launched;
    const used = new Set<string>();

    let stopped = false;
    const stopping = s
      .stopIdle(() => used)
      .then((list) => {
        stopped = true;
        return list;
      });
    await settle();
    // Awaiting the start: not settled, nothing sent.
    expect([stopped, p.signals]).toEqual([false, []]);
    used.add('demo-model');
    p.emit(LISTENING);
    await serving;

    await expect(stopping).resolves.toEqual([]);
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [[]],
      requests: [HEALTH],
      log: [launching(), readyOf(p)],
    });
  });

  it('stopIdle awaits a server still starting that no agent needs, and stops it once it is ready (R3)', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    const s = server(runner, fake);
    const launched = nextLaunch(() => undefined);
    const serving = s.ensureServing(ENTRY, CACHED);
    const p = await launched;

    let stopped = false;
    const stopping = s
      .stopIdle(() => new Set())
      .then((list) => {
        stopped = true;
        return list;
      });
    await settle();
    // Awaiting the start: not settled, nothing sent.
    expect([stopped, p.signals]).toEqual([false, []]);
    p.emit(LISTENING);
    await serving;
    await settle();
    // Ready, and no agent needs it: stopped.
    expect([stopped, p.signals]).toEqual([false, ['SIGTERM']]);
    p.exit(null, 'SIGTERM');

    await expect(stopping).resolves.toEqual(['demo-model']);
    expect(record(runner, fake)).toEqual({
      commands: [PROBE],
      signals: [['SIGTERM']],
      requests: [HEALTH],
      log: [
        launching(),
        readyOf(p),
        { level: 'info', event: 'model_server.stopped_idle', fields: { model: 'demo-model' } },
      ],
      removals: [],
    });
  });

  it("stopIdle's server, once stopped, never takes its successor under the same id with it as it exits", async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const s = server(runner, fake);
    await s.ensureServing(ENTRY, CACHED);
    const old = present(launcher.launched[0], 'launcher.launched[0]');

    const stopping = s.stopIdle(() => new Set());
    await settle();
    expect(old.signals).toEqual(['SIGTERM']);
    // A launch asks for the model while the old server is still exiting: a new one starts.
    const successor = await s.ensureServing(ENTRY, CACHED);
    expect(launcher.launched).toHaveLength(2);
    old.exit(null, 'SIGTERM');
    await stopping;
    await settle();

    await expect(s.ensureServing(ENTRY, CACHED)).resolves.toBe(successor);
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE, PROBE],
      signals: [['SIGTERM'], []],
      requests: [HEALTH, HEALTH],
      log: [
        launching(),
        readyOf(old),
        launching(),
        readyOf(present(launcher.launched[1], 'launcher.launched[1]')),
        { level: 'info', event: 'model_server.stopped_idle', fields: { model: 'demo-model' } },
      ],
    });
  });

  /** A served model's end with its log unwritten: the rejection its launcher's exited gives. */
  const logUnwritten = () => {
    const logFile = join(logDir, 'model-server-demo-model.log');
    const error = new LogWriteFailed(
      logFile,
      'llama-server exited (code null, signal SIGTERM)',
      Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }),
    );
    return {
      error,
      logged: { level: 'error', event: 'model_server.log_failed', fields: { model: 'demo-model', logFile, error } },
    };
  };

  it('a stop whose exited rejects counts it as the exit: stopped at once, no SIGKILL, no timer left, logged stopped', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const s = server(runner, fake);
    await s.ensureServing(ENTRY, CACHED);
    const p = present(launcher.launched[0], 'launcher.launched[0]');
    logger.entries.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let stopped = false;
      const stopping = s.stopAll().then(() => (stopped = true));
      await vi.advanceTimersByTimeAsync(0);
      expect([p.signals, stopped]).toEqual([['SIGTERM'], false]);
      const { error, logged } = logUnwritten();
      p.failToStart(error);
      // No time passes: the rejection ends the wait for the exit — no SIGKILL, no grace timer left — and stopAll goes
      // on to remove the key file.
      await vi.advanceTimersByTimeAsync(0);
      expect([p.signals, vi.getTimerCount()]).toEqual([['SIGTERM'], 0]);
      await stopping;
      expect(stopped).toBe(true);
      expect(record(runner, fake)).toEqual({
        commands: [PROBE],
        signals: [['SIGTERM']],
        requests: [HEALTH],
        log: [logged, { level: 'info', event: 'model_server.stopped', fields: { model: 'demo-model' } }],
        removals: keyRemoved(),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stopIdle's server, once stopped, never takes its successor with it when its exited rejects either", async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    const s = server(runner, fake);
    await s.ensureServing(ENTRY, CACHED);
    const old = present(launcher.launched[0], 'launcher.launched[0]');

    const stopping = s.stopIdle(() => new Set());
    await settle();
    expect(old.signals).toEqual(['SIGTERM']);
    const successor = await s.ensureServing(ENTRY, CACHED);
    expect(launcher.launched).toHaveLength(2);
    const { error, logged } = logUnwritten();
    old.failToStart(error);
    await expect(stopping).resolves.toEqual(['demo-model']);
    await settle();

    // The successor is still the one served: no third launch.
    await expect(s.ensureServing(ENTRY, CACHED)).resolves.toBe(successor);
    expect(record(runner, fake)).toEqual({
      commands: [PROBE, PROBE],
      signals: [['SIGTERM'], []],
      requests: [HEALTH, HEALTH],
      log: [
        launching(),
        readyOf(old),
        launching(),
        readyOf(present(launcher.launched[1], 'launcher.launched[1]')),
        logged,
        { level: 'info', event: 'model_server.stopped_idle', fields: { model: 'demo-model' } },
      ],
      removals: [],
    });
  });

  it('runs every llama-server under the watch that ends it with its daemon (idle-shutdown R5)', async () => {
    const runner = llamaInstalled();
    const fake = healthy();
    announceOnLaunch();
    await server(runner, fake).ensureServing(ENTRY, CACHED);
    const p = present(launcher.launched[0], 'launcher.launched[0]');
    expect(p.options).toStrictEqual(launchOptions());
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE],
      signals: [[]],
      requests: [HEALTH],
      log: [launching(), readyOf(p)],
    });
  });

  describe('lease and unloadIdle (idle-shutdown R1, R2)', () => {
    /**
     * A server on a clock the test moves, one model served at t = 1,000,000; its runner and fetch kept, so each test
     * compares every probe and health check made — the start's one PROBE and HEALTH, and any a later start adds.
     */
    async function served() {
      announceOnLaunch();
      const clock = { now: 1_000_000 };
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake, 5_000, () => clock.now);
      await s.ensureServing(ENTRY, CACHED);
      logger.entries.length = 0;
      return { s, clock, runner, fake, first: present(launcher.launched[0], 'launcher.launched[0]') };
    }
    /** The record of an unload of demo-model after `idleMs` idle. */
    const unloadedIdle = (idleMs: number) => ({
      level: 'info',
      event: 'model_server.unloaded_idle',
      fields: { model: 'demo-model', idleMs },
    });
    /** The record of a lease that waited `ms` for the model it had to start. */
    const reloaded = (ms: number) => ({
      level: 'info',
      event: 'model_server.reloaded',
      fields: { model: 'demo-model', ms },
    });

    it('unloads a model idle for exactly the bound (900,000 ms) since it became ready, not 1 ms before, and logs it', async () => {
      const { s, clock, runner, fake, first } = await served();
      clock.now += 899_999;
      await expect(s.unloadIdle(900_000)).resolves.toEqual([]);
      expect(first.signals).toEqual([]);
      clock.now += 1;
      const unloading = s.unloadIdle(900_000);
      await settle();
      expect(first.signals).toEqual(['SIGTERM']);
      first.exit(143, null);
      await expect(unloading).resolves.toEqual(['demo-model']);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [['SIGTERM']],
        requests: [HEALTH],
        log: [unloadedIdle(900_000)],
      });
    });

    it('logs the idle time it measured, not the bound: a model idle 1,234,567 ms, unloaded by a 900,000 ms bound, logs idleMs 1,234,567 (R1)', async () => {
      const { s, clock, runner, fake, first } = await served();
      clock.now += 1_234_567;
      const unloading = s.unloadIdle(900_000);
      await settle();
      expect(first.signals).toEqual(['SIGTERM']);
      first.exit(143, null);
      await expect(unloading).resolves.toEqual(['demo-model']);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [['SIGTERM']],
        requests: [HEALTH],
        log: [unloadedIdle(1_234_567)],
      });
    });

    it('never unloads a model a lease holds, however long; its idle time counts from the release', async () => {
      const { s, clock, runner, fake } = await served();
      const lease = await s.lease(ENTRY, CACHED);
      expect(lease).toEqual({ endpoint: await endpointOf(), server: 1, release: expect.any(Function) as unknown });
      clock.now += 3_600_000;
      await expect(s.unloadIdle(900_000)).resolves.toEqual([]);
      lease.release();
      lease.release(); // a second release changes nothing
      clock.now += 899_999;
      await expect(s.unloadIdle(900_000)).resolves.toEqual([]);
      // The lease of a model already served probed and polled nothing more than its start did.
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [[]],
        requests: [HEALTH],
        log: [],
      });
    });

    /**
     * `call` once settled, having sent `p` no signal: an unload or idle stop that took the server would have sent its
     * SIGTERM and be waiting for an exit the fake never makes, so the test fails here rather than hanging.
     */
    const untaken = async <T>(p: FakeProcess, call: Promise<T>): Promise<T> => {
      await settle();
      expect(p.signals).toEqual([]);
      return call;
    };

    it('unloads only the idle servers among several, the busy and the recent kept, and lists them in code-unit order', async () => {
      announceOnLaunch();
      const clock = { now: 1_000_000 };
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake, 5_000, () => clock.now);
      // Served in this order, so a scan that stopped at the first busy or recent server would unload none.
      const ids = ['held-model', 'zz-idle', 'recent-model', 'Aa-idle'];
      for (const id of ids) await s.ensureServing({ ...ENTRY, id }, CACHED);
      const servers = ids.map((_, i) => present(launcher.launched[i], `launcher.launched[${String(i)}]`));
      const [zz, aa] = [present(servers[1], 'zz-idle'), present(servers[3], 'Aa-idle')];
      logger.entries.length = 0;
      await s.lease({ ...ENTRY, id: 'held-model' }, CACHED);
      clock.now += 500_000;
      (await s.lease({ ...ENTRY, id: 'recent-model' }, CACHED)).release();
      clock.now += 500_000;

      // At t = 2,000,000: the two idle 1,000,000 ms, the recent one 500,000 ms, the held one held.
      const unloading = s.unloadIdle(900_000);
      await settle();
      expect(servers.map((p) => p.signals)).toEqual([[], ['SIGTERM'], [], ['SIGTERM']]);
      zz.exit(143, null);
      await settle();
      aa.exit(143, null);
      await expect(unloading).resolves.toEqual(['Aa-idle', 'zz-idle']);
      const unloaded = (model: string) => ({
        level: 'info',
        event: 'model_server.unloaded_idle',
        fields: { model, idleMs: 1_000_000 },
      });
      expect(record(runner, fake)).toEqual({
        commands: [PROBE, PROBE, PROBE, PROBE],
        signals: [[], ['SIGTERM'], [], ['SIGTERM']],
        requests: [HEALTH, HEALTH, HEALTH, HEALTH],
        log: [unloaded('zz-idle'), unloaded('Aa-idle')],
        removals: [],
      });
    });

    it("a lease's second release does nothing: it neither ends another lease's hold nor moves the idle clock", async () => {
      const { s, clock, runner, fake, first } = await served();
      const a = await s.lease(ENTRY, CACHED);
      a.release();
      a.release();
      const b = await s.lease(ENTRY, CACHED);
      // B's hold stands, whatever A's second release did: neither an unload nor an idle stop takes the server. Each is
      // checked once settled, before it is awaited: one that took the server would have sent SIGTERM and be waiting
      // for the exit.
      clock.now += 1_000_000;
      await expect(untaken(first, s.unloadIdle(900_000))).resolves.toEqual([]);
      await expect(
        untaken(
          first,
          s.stopIdle(() => new Set()),
        ),
      ).resolves.toEqual([]);
      b.release();
      // A third release of A, 500,000 ms after B's: the idle time still counts from B's.
      clock.now += 500_000;
      a.release();
      clock.now += 399_999;
      await expect(untaken(first, s.unloadIdle(900_000))).resolves.toEqual([]);
      clock.now += 1;
      const unloading = s.unloadIdle(900_000);
      await settle();
      first.exit(143, null);
      await expect(unloading).resolves.toEqual(['demo-model']);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [['SIGTERM']],
        requests: [HEALTH],
        log: [unloadedIdle(900_000)],
      });
    });

    it('never unloads a server still starting, and counts its idle time from when it became ready, not from its launch (R1)', async () => {
      const clock = { now: 1_000_000 };
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake, 5_000, () => clock.now);
      const launched = nextLaunch(() => undefined);
      const serving = s.ensureServing(ENTRY, CACHED);
      const p = await launched;
      // Long past the bound since its launch, still starting: never idle.
      clock.now += 10_000_000;
      await expect(untaken(p, s.unloadIdle(900_000))).resolves.toEqual([]);
      expect(logger.entries).toEqual([launching()]);
      // Ready at 11,000,000: its idle time counts from there.
      p.emit(LISTENING);
      await serving;
      clock.now += 899_999;
      await expect(untaken(p, s.unloadIdle(900_000))).resolves.toEqual([]);
      clock.now += 1;
      const unloading = s.unloadIdle(900_000);
      await settle();
      p.exit(143, null);
      await expect(unloading).resolves.toEqual(['demo-model']);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [['SIGTERM']],
        requests: [HEALTH],
        log: [launching(), readyOf(p), unloadedIdle(900_000)],
      });
    });

    // The web plan cloud-connect-wake-telemetry R28 as amended 2026-12-06: the sample names what is loaded, so a model
    // is listed from its readiness until its unload, and never while it is still starting.
    it('lists a model as loaded only from its readiness until it is unloaded', async () => {
      const clock = { now: 1_000_000 };
      const s = server(llamaInstalled(), healthy(), 5_000, () => clock.now);
      const launched = nextLaunch(() => undefined);
      const serving = s.ensureServing(ENTRY, CACHED);
      const p = await launched;
      expect(s.loaded()).toEqual([]);
      p.emit(LISTENING);
      await serving;
      expect(s.loaded()).toEqual([ENTRY]);
      clock.now += 900_000;
      const unloading = s.unloadIdle(900_000);
      await settle();
      p.exit(143, null);
      await expect(unloading).resolves.toEqual(['demo-model']);
      expect(s.loaded()).toEqual([]);
    });

    it("counts a lease's hold in the turn it is asked for, before any await: an unload or idle stop begun in that turn leaves its server running (R1)", async () => {
      const { s, clock, runner, fake, first } = await served();
      clock.now += 900_000;
      const leasing = s.lease(ENTRY, CACHED);
      const unloading = s.unloadIdle(900_000);
      const stopping = s.stopIdle(() => new Set());
      // An unload that saw no hold would have sent SIGTERM already, in this same turn.
      expect(first.signals).toEqual([]);
      await expect(Promise.all([unloading, stopping])).resolves.toEqual([[], []]);
      const lease = await leasing;
      expect(lease).toEqual({ endpoint: await endpointOf(), server: 1, release: expect.any(Function) as unknown });
      lease.release();
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [[]],
        requests: [HEALTH],
        log: [],
      });
    });

    it('a lease after an unload starts the model again on a new server, and the old one is never handed out', async () => {
      const { s, clock, runner, fake, first } = await served();
      clock.now += 900_000;
      const unloading = s.unloadIdle(900_000);
      await settle();
      const leasing = s.lease(ENTRY, CACHED);
      first.exit(143, null);
      await unloading;
      const lease = await leasing;
      const second = present(launcher.launched[1], 'launcher.launched[1]');
      expect(lease).toEqual({ endpoint: await endpointOf(), server: 2, release: expect.any(Function) as unknown });
      lease.release();
      // The restart probed for llama-server once more and polled /health once more.
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE, PROBE],
        signals: [['SIGTERM'], []],
        requests: [HEALTH, HEALTH],
        // The launch follows its admission's turn, so it is logged after the old server's exit (resource-scheduler R6).
        log: [unloadedIdle(900_000), launching(), readyOf(second), reloaded(0)],
      });
    });

    it('logs model_server.reloaded with how long a lease waited for the model it had to start', async () => {
      const { s, clock, runner, fake, first } = await served();
      clock.now += 900_000;
      const unloading = s.unloadIdle(900_000);
      first.exit(143, null);
      await unloading;
      logger.entries.length = 0;
      const launched = nextLaunch(() => undefined);
      const leasing = s.lease(ENTRY, CACHED);
      const second = await launched;
      clock.now += 4_000;
      second.emit(LISTENING);
      const lease = await leasing;
      expect(logger.entries).toEqual([launching(), readyOf(second), reloaded(4_000)]);
      // A lease of a model already served waits for nothing, and says so by logging nothing — nor probes or polls.
      logger.entries.length = 0;
      lease.release();
      (await s.lease(ENTRY, CACHED)).release();
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE, PROBE],
        signals: [['SIGTERM'], []],
        requests: [HEALTH, HEALTH],
        log: [],
      });
    });

    it('holdServer holds the server named only while it is the one serving, and never starts one', async () => {
      const { s, clock, runner, fake, first } = await served();
      const firstLease = await s.lease(ENTRY, CACHED);
      firstLease.release();
      const held = present(s.holdServer('demo-model', firstLease.server), 'a hold on the serving server');
      expect(held).toEqual({ endpoint: await endpointOf(), server: 1, release: expect.any(Function) as unknown });
      expect(firstLease.server).toBe(1);
      // Held: never unloaded.
      clock.now += 900_000;
      await expect(s.unloadIdle(900_000)).resolves.toEqual([]);
      held.release();
      clock.now += 900_000;
      const unloading = s.unloadIdle(900_000);
      first.exit(143, null);
      await expect(unloading).resolves.toEqual(['demo-model']);
      // Unloaded: no hold, and no server started for one — nothing probed, launched or polled.
      expect(s.holdServer('demo-model', firstLease.server)).toBeUndefined();
      expect([runner.lines(), launcher.launched.length, fake.requests.length]).toEqual([[PROBE], 1, 1]);
      // Started again: a new server, number 2, which the old one's hold does not name.
      const second = await s.lease(ENTRY, CACHED);
      expect(second.server).toBe(2);
      expect(s.holdServer('demo-model', firstLease.server)).toBeUndefined();
      expect(s.holdServer('demo-model', second.server)).toEqual({
        endpoint: await endpointOf(),
        server: 2,
        release: expect.any(Function) as unknown,
      });
      expect(s.holdServer('other-model', second.server)).toBeUndefined();
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE, PROBE],
        signals: [['SIGTERM'], []],
        requests: [HEALTH, HEALTH],
        log: [
          unloadedIdle(900_000),
          launching(),
          readyOf(present(launcher.launched[1], 'launcher.launched[1]')),
          reloaded(0),
        ],
      });
    });

    it('holdServer refuses a server still starting', async () => {
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake);
      const launched = nextLaunch(() => undefined);
      const serving = s.ensureServing(ENTRY, CACHED);
      const p = await launched;
      // The first server this instance launches is number 1.
      expect(s.holdServer('demo-model', 1)).toBeUndefined();
      p.emit(LISTENING);
      await serving;
      expect(s.holdServer('demo-model', 1)).toEqual({
        endpoint: await endpointOf(),
        server: 1,
        release: expect.any(Function) as unknown,
      });
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [[]],
        requests: [HEALTH],
        log: [launching(), readyOf(p)],
      });
    });

    it('stopIdle never stops a server a lease holds; once released, it does', async () => {
      const { s, runner, fake, first } = await served();
      const lease = await s.lease(ENTRY, CACHED);
      await expect(s.stopIdle(() => new Set())).resolves.toEqual([]);
      expect([first.signals, logger.entries]).toEqual([[], []]);
      lease.release();
      const stopping = s.stopIdle(() => new Set());
      await settle();
      expect(first.signals).toEqual(['SIGTERM']);
      first.exit(143, null);
      await expect(stopping).resolves.toEqual(['demo-model']);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [['SIGTERM']],
        requests: [HEALTH],
        log: [{ level: 'info', event: 'model_server.stopped_idle', fields: { model: 'demo-model' } }],
      });
    });

    it('stopAll waits for an idle unload already under way: it removes the key file, and resolves, only once that server has exited', async () => {
      const { s, clock, runner, fake, first } = await served();
      clock.now += 900_000;
      const unloading = s.unloadIdle(900_000);
      await settle();
      expect(first.signals).toEqual(['SIGTERM']);
      let stopped = false;
      const stopping = s.stopAll().then(() => (stopped = true));
      // Its own work — the key file it waits for was written long ago — is promise callbacks only up to the key
      // file's removal, which one turn of the event loop runs: had it not waited for the unload, rm would be called.
      await settle();
      expect([removals.calls, stopped, first.signals]).toEqual([[], false, ['SIGTERM']]);
      first.exit(143, null);
      await stopping;
      await expect(unloading).resolves.toEqual(['demo-model']);
      expect([removals.calls, await stat(keyFile()).catch((e: unknown) => (e as NodeJS.ErrnoException).code)]).toEqual([
        [[keyFile(), { force: true }]],
        'ENOENT',
      ]);
      expect(record(runner, fake)).toEqual({
        removals: keyRemoved(),
        commands: [PROBE],
        signals: [['SIGTERM']],
        requests: [HEALTH],
        log: [unloadedIdle(900_000)],
      });
    });
  });

  describe('start-up corners (the unit-tests review R1-COV-002)', () => {
    it("returns the racer's ready promise, and launches nothing, when a concurrent call served the model while its key file was written", async () => {
      const runner = llamaInstalled();
      const fake = healthy();
      // Two concurrent ensureServing calls of one model on one instance (the daemon can issue them): the first probes
      // and waits on the instance's one key write, held back here; the second waits for the first's start, which is
      // one at a time per model (resource-scheduler R6; the short review's R1-SEMANTIC-002), so it probes nothing.
      let release: (() => void) | undefined;
      const deferred = new Promise<void>((resolve) => {
        release = resolve;
      });
      const writes: [string, string][] = [];
      const deferOnce = async (path: string, data: string): Promise<void> => {
        writes.push([path, data]);
        if (writes.length === 1) await deferred;
        await writePrivateFile(path, data);
      };
      const s = server(runner, fake, 5_000, () => Date.now(), { writeKeyFile: deferOnce });
      announceOnLaunch();
      const a = s.ensureServing(ENTRY, CACHED);
      const b = s.ensureServing(ENTRY, CACHED);
      await settle();
      release?.();
      const [ea, eb] = await Promise.all([a, b]);
      // Both got the same endpoint, one launch was made, and the key file was written once, naming the key.
      expect(ea).toBe(eb);
      expect(ea).toEqual(await endpointOf());
      expect(writes).toEqual([[keyFile(), `${ea.apiKey}\n`]]);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [[]],
        requests: [HEALTH],
        log: [launching(), readyOf(present(launcher.launched[0], 'launcher.launched[0]'))],
      });
    });

    it('a key file that cannot be written fails the start with that error, launching nothing and forgetting the key; the next start makes a new key, writes it and serves', async () => {
      const runner = llamaInstalled();
      const fake = healthy();
      const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      // Each write's path and content, and the key apiKeyMade names as it is written.
      const writes: [string, string, string | undefined][] = [];
      const failOnce = async (path: string, data: string): Promise<void> => {
        writes.push([path, data, s.apiKeyMade()]);
        if (writes.length === 1) throw full;
        await writePrivateFile(path, data);
      };
      const s = server(runner, fake, 5_000, () => Date.now(), { writeKeyFile: failOnce });
      announceOnLaunch();

      const error = await s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e);
      expect(error).toBe(full);
      const unwritten = present(writes[0], 'the first write')[2];
      expect([
        launcher.launched.length,
        s.apiKeyMade(),
        await stat(keyFile()).catch((e: unknown) => (e as NodeJS.ErrnoException).code),
      ]).toEqual([0, undefined, 'ENOENT']);

      const endpoint = await s.ensureServing(ENTRY, CACHED);
      const key = await writtenKey();
      expect(endpoint).toEqual(await endpointOf());
      expect(key).not.toBe(unwritten);
      expect(writes).toEqual([
        [keyFile(), `${String(unwritten)}\n`, unwritten],
        [keyFile(), `${key}\n`, key],
      ]);
      expect(s.apiKeyMade()).toBe(key);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE, PROBE],
        signals: [[]],
        requests: [HEALTH],
        log: [launching(), readyOf(present(launcher.launched[0], 'launcher.launched[0]'))],
      });
    });

    // R2-DOCS-018: a rejected exit fails the start as ModelServerFailed, as an exit does — wire reason model_server.
    const ENOSPC = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    const EMFILE = Object.assign(new Error('spawn /bin/dash EMFILE'), { code: 'EMFILE' });
    it.each([
      [
        'its log could not be written',
        new LogWriteFailed('/logs/model-server-demo-model.log', 'llama-server exited (code 1, signal null)', ENOSPC),
        'model_server.log_failed',
      ],
      ["the watch's shell is not there", new CommandNotFound('/bin/dash'), 'model_server.spawn_failed'],
      [
        'it could not be started',
        new Error('/bin/dash failed to start: spawn /bin/dash EMFILE', { cause: EMFILE }),
        'model_server.spawn_failed',
      ],
    ])(
      'a launch whose exited rejects before it is healthy — %s — fails the start as ModelServerFailed (wire reason model_server), that error its cause, logged once, its record removed',
      async (_, failure, event) => {
        const runner = llamaInstalled();
        const fake = healthy();
        launcher.onLaunch = (p) => {
          p.failToStart(failure);
        };
        const s = server(runner, fake, 5_000, () => 0);

        const error = await s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e);
        await settle();

        expect(error).toEqual(
          new ModelServerFailed('demo-model', `its launch failed before it became healthy: ${failure.message}`, {
            cause: failure,
          }),
        );
        expect([(error as Error).message, (error as Error).cause, classify(error)]).toEqual([
          `serving demo-model failed: its launch failed before it became healthy: ${failure.message}`,
          failure,
          'model_server',
        ]);
        expect((error as Error).cause).toBe(failure);
        // Logged once, at error, by the exited handler; no exit warning beside it.
        const logged =
          failure instanceof LogWriteFailed
            ? { model: 'demo-model', logFile: failure.logFile, error: failure }
            : { model: 'demo-model', error: failure };
        expect(logger.entries).toEqual([launching(), { level: 'error', event, fields: logged }]);
        expect(present(launcher.launched[0], 'launcher.launched[0]').signals).toEqual(['SIGKILL']);
        // A later lease starts the model again (the failure left no record behind).
        announceOnLaunch();
        await expect(s.lease(ENTRY, CACHED)).resolves.toEqual({
          endpoint: await endpointOf(),
          server: 2,
          release: expect.any(Function) as unknown,
        });
        expect(record(runner, fake)).toEqual({
          removals: [],
          commands: [PROBE, PROBE],
          signals: [['SIGKILL'], []],
          requests: [HEALTH],
          log: [
            launching(),
            { level: 'error', event, fields: logged },
            launching(),
            readyOf(present(launcher.launched[1], 'launcher.launched[1]')),
            { level: 'info', event: 'model_server.reloaded', fields: { model: 'demo-model', ms: 0 } },
          ],
        });
      },
    );

    it('a lease whose start is healthy but gone from serving by the time it re-reads reports the server gone', async () => {
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake);
      // A lease with nothing served starts the model itself; the fake exits the moment it announces. The health
      // poll wins the race, but the exited handler has taken the record out of `serving` before the lease reads it.
      launcher.onLaunch = (p) => {
        p.emit(LISTENING);
        p.exit(0);
      };
      const error = await s.lease(ENTRY, CACHED).catch((e: unknown) => e);
      expect(error).toStrictEqual(new ModelServerFailed('demo-model', 'its server stopped as soon as it was ready'));
      expect((error as Error).message).toBe('serving demo-model failed: its server stopped as soon as it was ready');
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [[]],
        requests: [HEALTH],
        log: [launching(), exitedOf(0, null), readyOf(present(launcher.launched[0], 'launcher.launched[0]'))],
      });
    });

    it('the health poll rides out a fetch that throws (connection refused) and counts it as the last check', async () => {
      const runner = llamaInstalled();
      const fake = new FakeFetch(() => {
        throw new TypeError('fetch failed: ECONNREFUSED');
      });
      useFakeTimers();
      const launched = nextLaunch((p) => {
        p.emit(LISTENING);
      });
      const failing = server(runner, fake, 200)
        .ensureServing(ENTRY, CACHED)
        .catch((e: unknown) => e);
      const p = await launched;
      await settle();
      // Refused at 0 ms, the next check due at 250: the deadline, at 200, comes first.
      await vi.advanceTimersByTimeAsync(199);
      expect([fake.requests.length, p.signals, vi.getTimerCount()]).toEqual([1, [], 2]);
      await vi.advanceTimersByTimeAsync(1);
      const error = await failing;

      const detail =
        'not healthy within 200 ms; last check: GET /health failed: fetch failed: ECONNREFUSED:\n' +
        `asha-watch: pid ${String(present(p.pid, 'pid') + 50_000)}\n${LISTENING}`;
      expect(error).toStrictEqual(new ModelServerFailed('demo-model', detail));
      expect((error as Error).message).toBe(`serving demo-model failed: ${detail}`);
      await vi.advanceTimersByTimeAsync(50);
      expect(vi.getTimerCount()).toBe(0);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [['SIGKILL']],
        requests: [HEALTH],
        log: [launching()],
      });
    });

    it('the ready log names watchPid null when the watch has no pid to name', async () => {
      // The watch line was emitted before the fake's pid left; the ready log records the watch's own undefined as
      // null (`child.pid ?? null`).
      const runner = llamaInstalled();
      const fake = healthy();
      let watchPid: number | undefined;
      launcher.onLaunch = (p) => {
        watchPid = p.pid;
        p.pid = undefined;
        p.emit(LISTENING);
      };

      await server(runner, fake).ensureServing(ENTRY, CACHED);

      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [[]],
        requests: [HEALTH],
        log: [
          launching(),
          {
            level: 'info',
            event: 'model_server.ready',
            fields: {
              model: 'demo-model',
              baseUrl: BASE_URL,
              pid: present(watchPid, 'watchPid') + 50_000,
              watchPid: null,
            },
          },
        ],
      });
    });

    it('the timeout names the log it could not read when none was ever written', async () => {
      // Never announced and the watch's first log line is the only content: with the log file never created the
      // tail's readFile fails and names it.
      const runner = llamaInstalled();
      const fake = new FakeFetch(() => new Response('', { status: 503 }));
      const tailless = new FakeLauncher();
      tailless.namesPid = false;
      useFakeTimers();
      const launched = nextLaunch((p) => {
        (p as unknown as { options: { logFile: string | null } }).options.logFile = null;
      }, tailless);
      const failing = server(runner, fake, 100, () => Date.now(), { launcher: tailless })
        .ensureServing(ENTRY, CACHED)
        .catch((e: unknown) => e);
      await launched;
      await settle();
      await vi.advanceTimersByTimeAsync(99);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const error = await failing;

      const logPath = join(logDir, 'model-server-demo-model.log');
      const detail = `not healthy within 100 ms:\n(could not read ${logPath}: ENOENT: no such file or directory, open '${logPath}')`;
      expect(error).toStrictEqual(new ModelServerFailed('demo-model', detail));
      expect((error as Error).message).toBe(`serving demo-model failed: ${detail}`);
      expect(record(runner, fake, tailless)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [['SIGKILL']],
        requests: [],
        log: [launching()],
      });
    });
  });

  it('installs llama.cpp with Homebrew when llama-server is missing', async () => {
    const runner = new FakeRunner()
      .on(PROBE, 'not-found', ok('version: 6000'))
      .on('brew --version', ok('Homebrew 6'))
      .on('brew install llama.cpp', ok());
    const fake = healthy();
    announceOnLaunch();

    const endpoint = await server(runner, fake).ensureServing(ENTRY, CACHED);

    expect(endpoint).toEqual(await endpointOf());
    expect(record(runner, fake)).toEqual({
      removals: [],
      commands: [PROBE, 'brew --version', 'brew install llama.cpp', PROBE],
      signals: [[]],
      requests: [HEALTH],
      log: [
        { level: 'info', event: 'host_tool.installing', fields: { tool: 'llama-server', formula: 'llama.cpp' } },
        { level: 'info', event: 'host_tool.installed', fields: { tool: 'llama-server', formula: 'llama.cpp' } },
        launching(),
        readyOf(present(launcher.launched[0], 'launcher.launched[0]')),
      ],
    });
  });

  // R2-DESIGN-013: a stop's wait for the exit is bounded, STOP_KILL_MS (5 s) after its SIGKILL.
  describe('a stop whose exit never comes ends STOP_KILL_MS after its SIGKILL, logged model_server.stop_failed', () => {
    /** The error stop_failed logs for the first server launched, whose watch names llama-server's pid as its own + 50,000. */
    function stopFailed(): { level: string; event: string; fields: Record<string, unknown> } {
      const watchPid = present(present(launcher.launched[0], 'launcher.launched[0]').pid, 'pid');
      const pid = watchPid + 50_000;
      return {
        level: 'error',
        event: 'model_server.stop_failed',
        fields: {
          model: 'demo-model',
          pid,
          watchPid,
          error: new Error(
            `llama-server (pid ${String(pid)}, its watch's ${String(watchPid)}) not seen to exit 5000 ms after SIGKILL`,
          ),
        },
      };
    }

    it('stopAll: SIGTERM, SIGKILL at 10,000 ms, then at 15,000 ms the failure logged and the stop done, the key file removed; a later exit is no warning', async () => {
      announceOnLaunch();
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake);
      await s.ensureServing(ENTRY, CACHED);
      const p = present(launcher.launched[0], 'launcher.launched[0]');
      logger.entries.length = 0;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let stopped = false;
        const stopping = s.stopAll().then(() => (stopped = true));
        await vi.advanceTimersByTimeAsync(9_999);
        expect([p.signals, logger.entries]).toEqual([['SIGTERM'], []]);
        await vi.advanceTimersByTimeAsync(1);
        expect([p.signals, logger.entries]).toEqual([['SIGTERM', 'SIGKILL'], []]);
        await vi.advanceTimersByTimeAsync(4_999);
        expect([p.signals, logger.entries, stopped]).toEqual([['SIGTERM', 'SIGKILL'], [], false]);
        await vi.advanceTimersByTimeAsync(1);
        await stopping;

        expect([p.signals, logger.entries, vi.getTimerCount()]).toEqual([['SIGTERM', 'SIGKILL'], [stopFailed()], 0]);
        await expect(stat(join(logDir, 'model-server.key'))).rejects.toThrow('ENOENT');
        // Its exit, however late, was asked for.
        p.exit(null, 'SIGKILL');
        await settle();
        expect(record(runner, fake)).toEqual({
          removals: keyRemoved(),
          commands: [PROBE],
          signals: [['SIGTERM', 'SIGKILL']],
          requests: [HEALTH],
          log: [stopFailed()],
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('an exit that comes after the SIGKILL, within the bound, is logged stopped', async () => {
      announceOnLaunch();
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake);
      await s.ensureServing(ENTRY, CACHED);
      const p = present(launcher.launched[0], 'launcher.launched[0]');
      logger.entries.length = 0;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const stopping = s.stopAll();
        await vi.advanceTimersByTimeAsync(14_999);
        p.exit(null, 'SIGKILL');
        await stopping;

        expect(vi.getTimerCount()).toBe(0);
        expect(record(runner, fake)).toEqual({
          removals: keyRemoved(),
          commands: [PROBE],
          signals: [['SIGTERM', 'SIGKILL']],
          requests: [HEALTH],
          log: [{ level: 'info', event: 'model_server.stopped', fields: { model: 'demo-model' } }],
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('unloadIdle does not count it unloaded, and stopAll, begun while it is under way, waits for it only that long', async () => {
      announceOnLaunch();
      const clock = { now: 1_000_000 };
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake, 5_000, () => clock.now);
      await s.ensureServing(ENTRY, CACHED);
      logger.entries.length = 0;
      clock.now += 900_000;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const settled: string[] = [];
        const unloading = s.unloadIdle(900_000).then((unloaded) => {
          settled.push('unloadIdle');
          return unloaded;
        });
        const stopping = s.stopAll().then(() => settled.push('stopAll'));
        // stopAll waits for the unload under way: at 14,999 ms neither has settled, nor is the key file removed.
        await vi.advanceTimersByTimeAsync(14_999);
        expect([settled, removals.calls]).toEqual([[], []]);
        await vi.advanceTimersByTimeAsync(1);

        await expect(unloading).resolves.toEqual([]);
        await stopping;
        expect(settled).toEqual(['unloadIdle', 'stopAll']);
        expect(record(runner, fake)).toEqual({
          removals: keyRemoved(),
          commands: [PROBE],
          signals: [['SIGTERM', 'SIGKILL']],
          requests: [HEALTH],
          log: [stopFailed()],
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('stopIdle does not count it stopped', async () => {
      announceOnLaunch();
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake);
      await s.ensureServing(ENTRY, CACHED);
      logger.entries.length = 0;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const stopping = s.stopIdle(() => new Set());
        await vi.advanceTimersByTimeAsync(15_000);

        await expect(stopping).resolves.toEqual([]);
        expect(record(runner, fake)).toEqual({
          removals: [],
          commands: [PROBE],
          signals: [['SIGTERM', 'SIGKILL']],
          requests: [HEALTH],
          log: [stopFailed()],
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("once stopAll has begun no server starts, and no key file is left (the cleanup review's R2-DESIGN-010)", () => {
    const REFUSED = new ModelServerFailed('demo-model', 'the model servers are being stopped');

    /** The key file's state: its text, or the code its read failed with. */
    async function keyFileNow(): Promise<string> {
      return readFile(join(logDir, 'model-server.key'), 'utf8').catch((e: unknown) =>
        String((e as NodeJS.ErrnoException).code),
      );
    }

    /** A gate a held step waits at: `reached` once the step arrives, `open` lets it go on. */
    function gate(): { readonly reached: Promise<void>; arrive(): Promise<void>; open(): void } {
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return {
        reached,
        arrive: () => {
          reach();
          return opened;
        },
        open,
      };
    }

    it('an ensureServing, or a lease that must start its model, after stopAll is refused: nothing probed or launched, no key file written', async () => {
      announceOnLaunch();
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake);
      await s.stopAll();

      expect(await s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e)).toStrictEqual(REFUSED);
      expect(await s.lease(ENTRY, CACHED).catch((e: unknown) => e)).toStrictEqual(REFUSED);

      expect(await keyFileNow()).toBe('ENOENT');
      expect(record(runner, fake)).toEqual({
        removals: keyRemoved(),
        commands: [],
        signals: [],
        requests: [],
        log: [],
      });
    });

    it('one still probing for llama.cpp when stopAll begins launches nothing and writes no key file', async () => {
      announceOnLaunch();
      const runner = llamaInstalled();
      const run = runner.run.bind(runner);
      const probe = gate();
      runner.run = async (command, args, options) => {
        await probe.arrive();
        return run(command, args, options);
      };
      const fake = healthy();
      const s = server(runner, fake);
      const serving = s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e);
      await probe.reached;
      await s.stopAll();

      probe.open();

      expect(await serving).toStrictEqual(REFUSED);
      expect(await keyFileNow()).toBe('ENOENT');
      expect(record(runner, fake)).toEqual({
        removals: keyRemoved(),
        commands: [PROBE],
        signals: [],
        requests: [],
        log: [],
      });
    });

    it('one writing the key file when stopAll begins launches nothing, and stopAll waits for the write to remove the file', async () => {
      announceOnLaunch();
      const write = gate();
      const runner = llamaInstalled();
      const fake = healthy();
      const writes: [string, string][] = [];
      const s = server(runner, fake, 5_000, () => Date.now(), {
        writeKeyFile: async (path, data) => {
          writes.push([path, data]);
          await write.arrive();
          await writePrivateFile(path, data);
        },
      });
      const serving = s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e);
      await write.reached;
      // One write: the key made, with its newline, to the key file.
      expect(writes).toEqual([[keyFile(), `${present(s.apiKeyMade(), 'the key made')}\n`]]);
      let stopped = false;
      const stopping = s.stopAll().then(() => (stopped = true));
      await settle();
      expect(stopped).toBe(false);

      write.open();

      expect(await serving).toStrictEqual(REFUSED);
      await stopping;
      expect([await keyFileNow(), writes.length]).toEqual(['ENOENT', 1]);
      expect(record(runner, fake)).toEqual({
        removals: keyRemoved(),
        commands: [PROBE],
        signals: [],
        requests: [],
        log: [],
      });
    });
  });

  describe('a server still starting when stopIdle, a lease or stopAll reaches it (the unit-tests review R1-SEM-050)', () => {
    /** The error a start fails with when `p` exits with `code` and `signal` before it is healthy: the log tail is the watch's line. */
    const exitedBeforeHealthy = (p: FakeProcess, code: number | null, signal: NodeJS.Signals | null) =>
      new ModelServerFailed(
        'demo-model',
        `llama-server exited (code ${String(code)}, signal ${String(signal)}) before becoming healthy:\n` +
          `asha-watch: pid ${String(present(p.pid, 'pid') + 50_000)}`,
      );

    it('stopIdle awaits a start that then fails: it neither stops that server nor lists it, and logs no stopped_idle (R3)', async () => {
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake);
      const launched = nextLaunch(() => undefined);
      const serving = s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e);
      const p = await launched;

      let stopped = false;
      const stopping = s
        .stopIdle(() => new Set())
        .then((list) => {
          stopped = true;
          return list;
        });
      await settle();
      // Awaiting the start: not settled, nothing sent yet.
      expect([stopped, p.signals]).toEqual([false, []]);
      p.exit(1);

      await expect(stopping).resolves.toEqual([]);
      expect(await serving).toStrictEqual(exitedBeforeHealthy(p, 1, null));
      // The failed start's own SIGKILL only; its exit warned of, as one nobody asked for.
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE],
        signals: [['SIGKILL']],
        requests: [],
        log: [launching(), exitedOf(1, null)],
      });
    });

    it("leases that join a start which then fails reject with that start's error; the next lease starts server 2, which an unload once released stops", async () => {
      const runner = llamaInstalled();
      const fake = healthy();
      const clock = { now: 1_000_000 };
      const s = server(runner, fake, 5_000, () => clock.now);
      const launched = nextLaunch(() => undefined);
      const serving = s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e);
      const p = await launched;
      const leases = [s.lease(ENTRY, CACHED), s.lease(ENTRY, CACHED)].map((l) => l.catch((e: unknown) => e));
      p.exit(1);

      const failure = await serving;
      expect(failure).toStrictEqual(exitedBeforeHealthy(p, 1, null));
      const [one, two] = await Promise.all(leases);
      expect([one, two]).toEqual([failure, failure]);
      expect([one === failure, two === failure]).toEqual([true, true]);

      announceOnLaunch();
      const lease = await s.lease(ENTRY, CACHED);
      expect(lease).toEqual({ endpoint: await endpointOf(), server: 2, release: expect.any(Function) as unknown });
      lease.release();
      clock.now += 900_000;
      const second = present(launcher.launched[1], 'launcher.launched[1]');
      const unloading = s.unloadIdle(900_000);
      await settle();
      second.exit(143, null);
      await expect(unloading).resolves.toEqual(['demo-model']);
      expect(record(runner, fake)).toEqual({
        removals: [],
        commands: [PROBE, PROBE],
        signals: [['SIGKILL'], ['SIGTERM']],
        requests: [HEALTH],
        log: [
          launching(),
          exitedOf(1, null),
          launching(),
          readyOf(second),
          { level: 'info', event: 'model_server.reloaded', fields: { model: 'demo-model', ms: 0 } },
          { level: 'info', event: 'model_server.unloaded_idle', fields: { model: 'demo-model', idleMs: 900_000 } },
        ],
      });
    });

    it('stopAll stops a server still starting: SIGTERM, its start fails with that exit and sends SIGKILL, it is logged stopped, and the key file is removed', async () => {
      const runner = llamaInstalled();
      const fake = healthy();
      const s = server(runner, fake);
      const launched = nextLaunch(() => undefined);
      const serving = s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e);
      const p = await launched;
      expect(await writtenKey()).toBe(s.apiKeyMade());

      let stopped = false;
      const stopping = s.stopAll().then(() => (stopped = true));
      await settle();
      // Settled, and still waiting for the starting server's exit: not done, the key file not yet removed.
      expect([p.signals, stopped, removals.calls]).toEqual([['SIGTERM'], false, []]);
      p.exit(null, 'SIGTERM');

      expect(await serving).toStrictEqual(exitedBeforeHealthy(p, null, 'SIGTERM'));
      await stopping;
      expect(await stat(keyFile()).catch((e: unknown) => (e as NodeJS.ErrnoException).code)).toBe('ENOENT');
      // Asked for: logged stopped, never warned of as an exit nobody asked for.
      expect(record(runner, fake)).toEqual({
        removals: keyRemoved(),
        commands: [PROBE],
        signals: [['SIGTERM', 'SIGKILL']],
        requests: [],
        log: [launching(), { level: 'info', event: 'model_server.stopped', fields: { model: 'demo-model' } }],
      });
    });

    it("stopAll waits for a key file write that then fails before it removes the file: the start fails with the write's error and launches nothing", async () => {
      const runner = llamaInstalled();
      const fake = healthy();
      const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      let fail!: () => void;
      const failing = new Promise<void>((resolve) => (fail = resolve));
      const writes: [string, string][] = [];
      const s = server(runner, fake, 5_000, () => Date.now(), {
        writeKeyFile: async (path, data) => {
          writes.push([path, data]);
          reach();
          await failing;
          throw full;
        },
      });
      const serving = s.ensureServing(ENTRY, CACHED).catch((e: unknown) => e);
      await reached;
      // One write: the key made, with its newline, to the key file.
      expect(writes).toEqual([[keyFile(), `${present(s.apiKeyMade(), 'the key made')}\n`]]);
      let stopped = false;
      const stopping = s.stopAll().then(() => (stopped = true));
      await settle();
      // Waiting on the write: nothing removed yet.
      expect([stopped, removals.calls]).toEqual([false, []]);

      fail();

      expect(await serving).toBe(full);
      await stopping;
      expect([
        removals.calls,
        await stat(keyFile()).catch((e: unknown) => (e as NodeJS.ErrnoException).code),
        s.apiKeyMade(),
      ]).toEqual([[[keyFile(), { force: true }]], 'ENOENT', undefined]);
      expect(writes).toHaveLength(1);
      expect(record(runner, fake)).toEqual({
        removals: keyRemoved(),
        commands: [PROBE],
        signals: [],
        requests: [],
        log: [],
      });
    });
  });

  describe('admission (resource-scheduler R6, R8, R37; A6)', () => {
    const PEAKED: ChatModelEntry = { ...ENTRY, serve: { contextSize: 4096, residentPeakGiB: 41 } };

    it('admit: a refused admission launches no process, from ensureServing and from a lease alike', async () => {
      admitting.refusal = 'insufficient resources: demo-model needs 41 GiB and 10.0 GiB is free (…)';
      const s = server(llamaInstalled(), healthy());
      const refused = await s.ensureServing(PEAKED, CACHED).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(ModelServerRefused);
      expect(refused).toBeInstanceOf(ModelServerFailed);
      expect((refused as ModelServerRefused).message).toBe(admitting.refusal);
      expect((refused as ModelServerRefused).detail).toBe(admitting.refusal);
      await expect(s.lease(PEAKED, CACHED)).rejects.toThrow(admitting.refusal);
      expect(launcher.launched).toEqual([]);
      expect(admitting.calls).toEqual(['admit model demo-model 41', 'admit model demo-model 41']);
    });

    it('admit: one holder at the peak, its process named, in use while leased and idle after, released at its exit', async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      await s.ensureServing(PEAKED, CACHED);
      await settle();
      const first = present(launcher.launched[0], 'launched');
      const pid = present(first.pid, 'pid') + 50_000;
      expect(admitting.calls).toEqual([
        'admit model demo-model 41',
        `setProcess ${String(pid)} Wed Nov 25 17:06:02 2026`,
        'inUse false',
      ]);
      const lease = await s.lease(PEAKED, CACHED);
      lease.release();
      lease.release();
      first.exit(1, null);
      await settle();
      expect(admitting.calls.slice(3)).toEqual(['inUse true', 'inUse false', 'release']);
    });

    it('admit: two concurrent starts of one model are one admission and one server, the second sharing the first (R1-SEMANTIC-002)', async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      // A scheduler with room for one 41 GiB server: a second admission while the first holds is refused, as R7 does.
      let held = 0;
      const decided: string[] = [];
      let grant: (() => void) | undefined;
      s.admitWith({
        admit: async (request) => {
          decided.push(`admit ${request.kind} ${request.name} ${String(request.needGiB)}`);
          if (held > 0)
            return {
              ok: false,
              reason: 'insufficient_resources',
              detail: 'insufficient resources: demo-model needs 41 GiB',
            };
          held += request.needGiB;
          await new Promise<void>((resolve) => (grant = resolve));
          return admitting.scheduler.admit(request);
        },
        startedAtOf: () => Promise.resolve('Wed Nov 25 17:06:02 2026'),
      });
      const first = s.ensureServing(PEAKED, CACHED);
      const second = s.ensureServing(PEAKED, CACHED);
      await vi.waitFor(() => {
        expect(grant).toBeDefined();
      });
      await settle();
      present(grant, 'the first admission')();
      const [a, b] = await Promise.all([first, second]);
      expect(a).toEqual(await endpointOf());
      expect(b).toEqual(a);
      expect(decided).toEqual(['admit model demo-model 41']);
      expect(launcher.launched).toHaveLength(1);
    });

    describe("a remote caller's lease, evict: false (cloud-connect-inference R40, A19)", () => {
      it('asks the start with evict: false; refused, it launches nothing and throws ModelServerRefused', async () => {
        admitting.refusal = 'insufficient resources: demo-model needs 41 GiB and 10.0 GiB is free (…)';
        const s = server(llamaInstalled(), healthy());
        const refused = await s.lease(PEAKED, CACHED, { evict: false }).catch((e: unknown) => e);
        expect(refused).toBeInstanceOf(ModelServerRefused);
        expect((refused as ModelServerRefused).detail).toBe(admitting.refusal);
        expect(admitting.requests).toEqual([{ kind: 'model', name: 'demo-model', needGiB: 41, evict: false }]);
        expect(launcher.launched).toEqual([]);
      });

      it("an agent's lease asks with no evict field at all, as before", async () => {
        announceOnLaunch();
        const s = server(llamaInstalled(), healthy());
        (await s.lease(PEAKED, CACHED)).release();
        expect(admitting.requests).toEqual([{ kind: 'model', name: 'demo-model', needGiB: 41 }]);
      });

      it('leases a model already serving with no admission, as any call does', async () => {
        announceOnLaunch();
        const s = server(llamaInstalled(), healthy());
        await s.ensureServing(PEAKED, CACHED);
        await settle();
        const asked = admitting.requests.length;
        const lease = await s.lease(PEAKED, CACHED, { evict: false });
        expect(lease.endpoint).toEqual(await endpointOf());
        lease.release();
        expect(admitting.requests).toHaveLength(asked);
        expect(launcher.launched).toHaveLength(1);
      });

      /** A scheduler whose answers wait on `grant`, refusing a request with `evict: false`. */
      function gated(s: LlamaCppServer): { readonly grants: (() => void)[]; readonly asked: unknown[] } {
        const grants: (() => void)[] = [];
        const asked: unknown[] = [];
        s.admitWith({
          admit: async (request) => {
            asked.push(request);
            await new Promise<void>((resolve) => grants.push(resolve));
            if (request.evict === false)
              return { ok: false, reason: 'insufficient_resources', detail: 'insufficient resources: remote' };
            return admitting.scheduler.admit(request);
          },
          startedAtOf: () => Promise.resolve('Wed Nov 25 17:06:02 2026'),
        });
        return { grants, asked };
      }

      it("an agent joining a remote caller's start that is refused asks again, evictions allowed, and is served", async () => {
        announceOnLaunch();
        const s = server(llamaInstalled(), healthy());
        const gate = gated(s);
        const remote = s.lease(PEAKED, CACHED, { evict: false }).catch((e: unknown) => e);
        await vi.waitFor(() => {
          expect(gate.grants).toHaveLength(1);
        });
        const agent = s.lease(PEAKED, CACHED);
        await settle();
        present(gate.grants[0], 'the remote admission')();
        expect(await remote).toBeInstanceOf(ModelServerRefused);
        await vi.waitFor(() => {
          expect(gate.grants).toHaveLength(2);
        });
        present(gate.grants[1], "the agent's admission")();
        (await agent).release();
        expect(gate.asked).toEqual([
          { kind: 'model', name: 'demo-model', needGiB: 41, evict: false },
          { kind: 'model', name: 'demo-model', needGiB: 41 },
        ]);
        expect(launcher.launched).toHaveLength(1);
      });

      it("a remote caller joining an agent's start shares it: one admission, the agent's, and one server", async () => {
        announceOnLaunch();
        const s = server(llamaInstalled(), healthy());
        const gate = gated(s);
        const agent = s.lease(PEAKED, CACHED);
        await vi.waitFor(() => {
          expect(gate.grants).toHaveLength(1);
        });
        const remote = s.lease(PEAKED, CACHED, { evict: false });
        await settle();
        present(gate.grants[0], "the agent's admission")();
        const [a, r] = await Promise.all([agent, remote]);
        expect(r.server).toBe(a.server);
        a.release();
        r.release();
        expect(gate.asked).toEqual([{ kind: 'model', name: 'demo-model', needGiB: 41 }]);
        expect(launcher.launched).toHaveLength(1);
      });
    });

    it('admit: a server given no scheduler refuses every start, launching nothing', async () => {
      const bare = new LlamaCppServer({
        now: () => Date.now(),
        runner: llamaInstalled(),
        launcher,
        logger,
        fetch: healthy().fetch,
        logDir,
        readyTimeoutMs: 5_000,
        keyFile: keyFile(),
        writeKeyFile: writePrivateFile,
        orphans: realOrphanSweep,
      });
      await expect(bare.ensureServing(PEAKED, CACHED)).rejects.toThrow(
        'serving demo-model failed: no scheduler admits its start (resource-scheduler R6)',
      );
      expect(launcher.launched).toEqual([]);
    });

    it("admit: an embedding model's start is admitted for its entry's peak (resource-scheduler R6, Answered 14)", async () => {
      announceOnLaunch();
      const embedding: ServedEntry = {
        ...ENTRY,
        kind: 'embedding',
        id: 'demo-embed',
        serve: { contextSize: 8192, pooling: 'last', residentPeakGiB: 1.2 },
        embed: { dimensions: 1024, queryTemplate: 'Q:{text}' },
      };
      await server(llamaInstalled(), healthy()).ensureServing(embedding, CACHED);
      expect(admitting.calls[0]).toBe('admit model demo-embed 1.2');
    });

    it("admit: a chat model's start is admitted at its entry's peak, and no line of admitStart admits 0 GiB (A29)", async () => {
      announceOnLaunch();
      await server(llamaInstalled(), healthy()).ensureServing(ENTRY, CACHED);
      expect(admitting.calls[0]).toBe('admit model demo-model 3.5');
      const source = await readFile('src/daemon/model-server/index.ts', 'utf8');
      const body = present(/private async admitStart\([^]*?\n {2}\}\n/.exec(source), 'admitStart')[0];
      expect(body).toContain('needGiB: entry.serve.residentPeakGiB,');
      expect(body).not.toMatch(/\?\?\s*0\b|needGiB:\s*0\b/);
    });

    it('admit: a launch that throws releases its holder', async () => {
      const failing = new FakeLauncher();
      failing.launch = () => {
        throw new Error('spawn EACCES');
      };
      const s = server(llamaInstalled(), healthy(), 5_000, () => Date.now(), { launcher: failing });
      await expect(s.ensureServing(PEAKED, CACHED)).rejects.toThrow('spawn EACCES');
      expect(admitting.calls).toEqual(['admit model demo-model 41', 'release']);
    });

    it('admit: a server not healthy at its bound is stopped, its holder released once its exit is seen', async () => {
      useFakeTimers();
      const s = server(llamaInstalled(), healthy(), 1_800_000);
      const started = nextLaunch(() => undefined);
      const serving = s.ensureServing(PEAKED, CACHED).catch((e: unknown) => e);
      const child = await started;
      await vi.advanceTimersByTimeAsync(1_799_999);
      expect(admitting.calls.filter((c) => c === 'release')).toEqual([]);
      await vi.advanceTimersByTimeAsync(2);
      expect(await serving).toBeInstanceOf(ModelServerFailed);
      expect(child.signals).toEqual(['SIGKILL']);
      expect(admitting.calls.filter((c) => c === 'release')).toEqual([]);
      child.exit(null, 'SIGKILL');
      await settle();
      expect(admitting.calls.at(-1)).toBe('release');
    });

    describe('through the one real scheduler, 100 GiB free (A6)', () => {
      const model = (id: string, residentPeakGiB: number): ChatModelEntry => ({
        ...ENTRY,
        id,
        serve: { contextSize: 4096, residentPeakGiB, readyTimeoutMs: 1_800_000 },
      });
      /** The names each admission asked for, in order. */
      let asked: string[] = [];
      /** Each admission's ask, as it is made: a start's own file work (its key file's real write) runs before it. */
      let askMade: ((name: string) => void) | undefined;
      /**
       * The next admission asked for, awaited as the event itself, never by counting turns: the key file's write is
       * real I/O, so how many turns pass before the ask depends on the machine's load (the case failed under load
       * when it polled 1,000 turns).
       */
      const nextAsk = (): Promise<string> =>
        new Promise((resolve) => {
          askMade = resolve;
        });
      /** The server, admitted by `real`'s scheduler as the composition root admits it. */
      const realServer = (real: RealScheduler, readyTimeoutMs = 5_000) => {
        asked = [];
        const s = server(llamaInstalled(), healthy(), readyTimeoutMs);
        s.admitWith({
          admit: (request) => {
            asked.push(request.name);
            // Asked synchronously: the scheduler's 60,000 ms timer is armed before the ask is announced.
            const admitted = real.scheduler.admit(request);
            askMade?.(request.name);
            return admitted;
          },
          startedAtOf: () => Promise.resolve('Wed Nov 25 17:06:02 2026'),
        });
        return s;
      };

      it("admit: two 60 GiB models started together grant one and refuse the other with R7's detail, launching nothing for it", async () => {
        announceOnLaunch();
        const real = machineScheduler();
        try {
          const s = realServer(real);
          const [a, b] = await Promise.all([
            s.ensureServing(model('model-a', 60), CACHED).catch((e: unknown) => e),
            s.ensureServing(model('model-b', 60), CACHED).catch((e: unknown) => e),
          ]);
          expect(a).toEqual(await endpointOf('model-a'));
          expect(b).toBeInstanceOf(ModelServerRefused);
          expect((b as ModelServerRefused).detail).toBe(
            "insufficient resources: model-b needs 60 GiB and 40.0 GiB is free (168 GiB less the system's 4, colima's 64, model-a 60.0 GiB; 108.0 GiB measured available)",
          );
          expect(launcher.launched).toHaveLength(1);
          expect([real.scheduler.heldGiB('model-a'), real.scheduler.heldGiB('model-b')]).toEqual([60, 0]);
        } finally {
          await real.scheduler.stop();
        }
      });

      it('admit: a start still waiting 60,000 ms behind the decision ahead of it is refused naming that one, launching nothing', async () => {
        useFakeTimers();
        // The first decision's reading never answers: the second waits behind it.
        const real = machineScheduler({ read: (index) => (index === 0 ? new Promise(() => undefined) : undefined) });
        try {
          const s = realServer(real);
          const firstAsked = nextAsk();
          const first = s.ensureServing(model('model-a', 10), CACHED).catch((e: unknown) => e);
          expect(await firstAsked).toBe('model-a');
          const secondAsked = nextAsk();
          const second = s.ensureServing(model('model-b', 10), CACHED).catch((e: unknown) => e);
          expect(await secondAsked).toBe('model-b');
          expect(asked).toEqual(['model-a', 'model-b']);
          await vi.advanceTimersByTimeAsync(60_000);
          const [a, b] = await Promise.all([first, second]);
          expect([(a as ModelServerRefused).detail, (b as ModelServerRefused).detail]).toEqual([
            'insufficient resources: model-a was not decided in 60,000 ms',
            'insufficient resources: model-b was not decided in 60,000 ms (behind model-a)',
          ]);
          expect(launcher.launched).toEqual([]);
        } finally {
          await real.scheduler.stop();
        }
      });

      it('admit: a model whose entry gives readyTimeoutMs 1,800,000 keeps one holder while it loads, a request at 61,000 ms is decided at once counting it, and it is served healthy at 1,700,000 ms', async () => {
        useFakeTimers();
        const real = machineScheduler();
        try {
          const s = realServer(real);
          const started = nextLaunch(() => undefined);
          const serving = s.ensureServing(model('model-a', 60), CACHED).catch((e: unknown) => e);
          const child = await started;
          await vi.advanceTimersByTimeAsync(61_000);
          // Decided at once, without the start ahead of it ending: the loading server's 60 GiB counted.
          const refused = await s.ensureServing(model('model-b', 41), CACHED).catch((e: unknown) => e);
          expect((refused as ModelServerRefused).detail).toBe(
            "insufficient resources: model-b needs 41 GiB and 40.0 GiB is free (168 GiB less the system's 4, colima's 64, model-a 60.0 GiB; 108.0 GiB measured available)",
          );
          expect([launcher.launched.length, real.scheduler.heldGiB('model-a')]).toEqual([1, 60]);
          await vi.advanceTimersByTimeAsync(1_700_000 - 61_000);
          child.emit(LISTENING);
          expect(await serving).toEqual(await endpointOf('model-a'));
          expect([
            launcher.launched.length,
            real.scheduler.heldGiB('model-a'),
            real.scheduler.heldGiB('model-b'),
          ]).toEqual([1, 60, 0]);
        } finally {
          await real.scheduler.stop();
        }
      });

      it('admit: the same model not healthy at 1,800,001 ms is stopped, its holder kept until its exit is seen and then released', async () => {
        useFakeTimers();
        const real = machineScheduler();
        try {
          const s = realServer(real);
          const started = nextLaunch(() => undefined);
          const serving = s.ensureServing(model('model-a', 60), CACHED).catch((e: unknown) => e);
          const child = await started;
          await vi.advanceTimersByTimeAsync(1_800_000);
          expect([child.signals, real.scheduler.heldGiB('model-a')]).toEqual([[], 60]);
          await vi.advanceTimersByTimeAsync(1);
          expect(await serving).toStrictEqual(
            new ModelServerFailed(
              'model-a',
              `not healthy within 1800000 ms:\nasha-watch: pid ${String(present(child.pid, 'pid') + 50_000)}`,
            ),
          );
          expect([child.signals, real.scheduler.heldGiB('model-a')]).toEqual([['SIGKILL'], 60]);
          child.exit(null, 'SIGKILL');
          await settle();
          expect(real.scheduler.heldGiB('model-a')).toBe(0);
        } finally {
          await real.scheduler.stop();
        }
      });
    });

    it('a start time that cannot be read is logged resources.read_failed and the holder keeps no process', async () => {
      announceOnLaunch();
      const failure = new Error('ps -o lstart= -p 1: exited 2');
      const s = server(
        llamaInstalled(),
        healthy(),
        5_000,
        () => Date.now(),
        {},
        () => Promise.reject(failure),
      );
      await s.ensureServing(PEAKED, CACHED);
      await settle();
      const pid = present(present(launcher.launched[0], 'launched').pid, 'pid') + 50_000;
      expect(logger.entries.filter((e) => e.event === 'resources.read_failed')).toEqual([
        {
          level: 'error',
          event: 'resources.read_failed',
          fields: { command: `ps -o lstart= -p ${String(pid)}`, error: failure },
        },
      ]);
      expect(admitting.calls.filter((c) => c.startsWith('setProcess'))).toEqual([]);
    });

    it('evict: unloadNow stops an idle model at once and answers true; a leased one, one starting and one not served false', async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      await expect(s.unloadNow('demo-model')).resolves.toBe(false);
      await s.ensureServing(PEAKED, CACHED);
      const first = present(launcher.launched[0], 'launched');
      const lease = await s.lease(PEAKED, CACHED);
      await expect(s.unloadNow('demo-model')).resolves.toBe(false);
      expect(first.signals).toEqual([]);
      lease.release();
      const unloading = s.unloadNow('demo-model');
      await settle();
      expect(first.signals).toEqual(['SIGTERM']);
      first.exit(143, null);
      await expect(unloading).resolves.toBe(true);
      expect(logger.entries.filter((e) => e.event === 'model_server.unloaded_now')).toEqual([
        { level: 'info', event: 'model_server.unloaded_now', fields: { model: 'demo-model' } },
      ]);
      expect(admitting.calls.slice(-2)).toEqual(['stopping', 'release']);
      // A server still starting is never evicted (R6: its memory is never granted to another).
      launcher.onLaunch = () => undefined;
      const starting = s.ensureServing(PEAKED, CACHED).catch((e: unknown) => e);
      await settle();
      await expect(s.unloadNow('demo-model')).resolves.toBe(false);
      void starting;
    });

    it('evict: an unload whose exit is never seen answers false at 15,000 fake ms and keeps the holder stopping', async () => {
      announceOnLaunch();
      useFakeTimers();
      const s = server(llamaInstalled(), healthy());
      await s.ensureServing(PEAKED, CACHED);
      const first = present(launcher.launched[0], 'launched');
      const unloading = s.unloadNow('demo-model');
      await vi.advanceTimersByTimeAsync(14_999);
      expect(first.signals).toEqual(['SIGTERM', 'SIGKILL']);
      await vi.advanceTimersByTimeAsync(1);
      await expect(unloading).resolves.toBe(false);
      expect(admitting.calls.slice(-1)).toEqual(['stopping']);
    });
  });

  // resource-scheduler R39 (A27): a run's own file served as a model holder, on its path inside the sealed out/.
  describe('a run file (resource-scheduler R39; A27)', () => {
    const JOB = '9f3c2a7b1d4e5f60';
    const FILE_SHA = 'c'.repeat(64);
    const NAME = `job ${JOB}/model-q8_0.gguf`;
    const ALIAS = `run-${JOB}-${'c'.repeat(16)}`;
    const BASE: ChatModelEntry = {
      ...ENTRY,
      id: 'qwen3-8b-q8_0',
      serve: { contextSize: 4096, residentPeakGiB: 17.9 },
    };
    let sealed: string;
    let file: string;

    beforeEach(async () => {
      sealed = join(await mkdtemp(join(tmpdir(), 'mt7-sealed-')), 'out');
      await mkdir(sealed);
      // Its bytes' sha256 is not FILE_SHA: it is served all the same, since R39 hashes nothing at the start.
      await writeFile(join(sealed, 'model-q8_0.gguf'), 'GGUF-bytes');
      file = join(await realpath(sealed), 'model-q8_0.gguf');
    });

    const job = (changes: Partial<JobRecord> = {}): JobRecord => ({
      schema: 1,
      id: JOB,
      channel: 'main',
      module: 'model_training',
      env: 'train',
      command: 'quantise',
      startedBy: { recipe: 'director', handle: 'director-1' },
      argumentsSha256: 'd'.repeat(64),
      peakGiB: 60,
      gpu: true,
      floorGiB: 24,
      timeoutMs: 7_200_000,
      attempt: 1,
      daemon: 'x',
      pid: null,
      pidStartedAt: null,
      state: 'succeeded',
      stopAsked: null,
      startedAt: '2026-11-26T00:00:00.000Z',
      endedAt: '2026-11-26T01:00:00.000Z',
      progress: null,
      result: null,
      failure: null,
      outputs: [{ path: 'model-q8_0.gguf', size: 10, sha256: FILE_SHA }],
      discarded: false,
      ...changes,
    });
    const request = (changes: Partial<RunFileRequest> = {}): RunFileRequest => ({
      job: job(),
      sealed,
      path: 'model-q8_0.gguf',
      sha256: FILE_SHA,
      size: 10,
      base: BASE,
      declaredGiB: 17.9,
      ...changes,
    });

    it("starts one server on the file inside the sealed out/, held as job <id>/<path> at its base's 17.9 GiB, its alias and log run-<id>-<16 hex>", async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      const endpoint = await s.ensureServingRunFile(request());
      const p = present(launcher.launched[0], 'launched');
      expect(launcher.launched).toHaveLength(1);
      expect(p.args.slice(0, 4)).toEqual(['--model', file, '--alias', ALIAS]);
      expect(p.options.logFile).toBe(join(logDir, `${ALIAS}.log`));
      expect(endpoint).toEqual({ baseUrl: BASE_URL, model: ALIAS, apiKey: await writtenKey() });
      expect(admitting.calls[0]).toBe(`admit model ${NAME} 17.9`);
      // A second request for the file it serves answers the same server and admits nothing.
      await s.ensureServingRunFile(request());
      expect([launcher.launched.length, admitting.calls.filter((c) => c.startsWith('admit'))]).toEqual([
        1,
        [`admit model ${NAME} 17.9`],
      ]);
    });

    // The web plan cloud-connect-wake-telemetry R28 as amended 2026-12-06 (review UT-M2 of 00b42c194): a run file is
    // named `job <id>/<path>`, a path the sample never carries, so `loaded()` leaves it out while it is served.
    it('leaves a served run file out of the loaded models', async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      await s.ensureServingRunFile(request());
      expect([s.servedRunFile(JOB), s.loaded()]).toEqual([NAME, []]);
    });

    it("is started with the harness's own arguments, then R37's list alone, and no LLAMA_ARG_ variable (model-training-team R37; A40)", async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      await s.ensureServingRunFile(request({ base: { ...BASE, serve: { contextSize: 8192, residentPeakGiB: 17.9 } } }));
      const p = present(launcher.launched[0], 'launched');
      expect(p.args).toEqual([
        '--model',
        file,
        '--alias',
        ALIAS,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--api-key-file',
        keyFile(),
        ...'--parallel 1 --ctx-size 8192 --jinja --skip-chat-parsing --no-prefill-assistant --no-cache-prompt --cache-ram 0 --no-cache-idle-slots --cache-reuse 0 --slot-prompt-similarity 0 --no-context-shift --cache-type-k f16 --cache-type-v f16 --samplers top_k --top-k 1 --temp 0 --seed 1 --repeat-penalty 1 --presence-penalty 0 --frequency-penalty 0 --dry-multiplier 0 --xtc-probability 0 --typical 1 --top-nsigma -1 --mirostat 0'.split(
          ' ',
        ),
      ]);
      expect([p.options.env, p.options.removeEnvPrefixes]).toEqual([{ LLAMA_API_KEY: '' }, ['LLAMA_ARG_']]);
    });

    it('is refused as R7 refuses when it does not fit, and starts nothing', async () => {
      admitting.refusal = `insufficient resources: ${NAME} needs 17.9 GiB and 10.0 GiB is free (…)`;
      const s = server(llamaInstalled(), healthy());
      const refused = await s.ensureServingRunFile(request()).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(ModelServerRefused);
      expect((refused as ModelServerRefused).detail).toBe(admitting.refusal);
      expect(launcher.launched).toEqual([]);
    });

    it('idle, it is evicted by name and started again by its next request', async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      await s.ensureServingRunFile(request());
      const first = present(launcher.launched[0], 'launched');
      const unloading = s.unloadNow(NAME);
      await settle();
      first.exit(143, null);
      await expect(unloading).resolves.toBe(true);
      await s.ensureServingRunFile(request());
      expect(launcher.launched.map((l) => l.args[1])).toEqual([file, file]);
    });

    it('a lease on it holds it in use, never evicted, until released; the lease names its server (model-training-team R33)', async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      const lease = await s.leaseRunFile(request());
      expect([lease.server, lease.endpoint.model, launcher.launched.length]).toEqual([1, ALIAS, 1]);
      await expect(s.unloadNow(NAME)).resolves.toBe(false);
      expect(present(launcher.launched[0], 'launched').signals).toEqual([]);
      lease.release();
      const unloading = s.unloadNow(NAME);
      await settle();
      present(launcher.launched[0], 'launched').exit(143, null);
      await expect(unloading).resolves.toBe(true);
    });

    it("a DELETE whose server's exit is not seen in 15,000 fake ms answers unavailable and leaves the holder stopping (model-training-team A36)", async () => {
      announceOnLaunch();
      useFakeTimers();
      const s = server(llamaInstalled(), healthy());
      const header = {
        architecture: 'qwen3',
        blockCount: 36,
        embeddingLength: 4096,
        fileType: 7,
        tokenCount: 151_936,
        chatTemplateSha256: 'a'.repeat(64),
      };
      const service = new RunModelService({
        checks: {
          job: () => Promise.resolve(job()),
          base: () => Promise.resolve({ peakGiB: 17.9, weightsFile: '/models/base.gguf' }),
          outputFile: (_job, path) => join(sealed, path),
          header: () => Promise.resolve(header),
          size: () => Promise.resolve(10),
        },
        sealed: () => sealed,
        baseEntry: () => Promise.resolve(BASE),
        lease: (run) => s.leaseRunFile(run),
        unload: (name) => s.unloadNow(name),
        live: (name, number) => {
          const hold = s.holdServer(name, number);
          hold?.release();
          return hold !== undefined;
        },
        logger,
      });
      const director = {
        channel: 'main',
        module: 'model_training',
        member: 'director',
        grant: { member: 'director', commands: ['quantise'], bases: [BASE.id] },
      };
      const posted = await service.post(director, {
        job: JOB,
        path: 'model-q8_0.gguf',
        sha256: FILE_SHA,
        size: 10,
        base: BASE.id,
        peakGiB: 17.9,
        chatTemplateSha256: 'a'.repeat(64),
      });
      expect(posted).toEqual({ ok: true, model: NAME, server: 1 });
      const first = present(launcher.launched[0], 'launched');
      let answered: unknown;
      const deleting = service.delete(director, { model: NAME }).then((a) => (answered = a));
      await vi.advanceTimersByTimeAsync(14_999);
      expect([first.signals, answered]).toEqual([['SIGTERM', 'SIGKILL'], undefined]);
      await vi.advanceTimersByTimeAsync(1);
      await deleting;
      expect(answered).toEqual({
        ok: false,
        reason: 'unavailable',
        detail: `${NAME}'s server was not seen to stop within its bound: it is left stopping`,
      });
      expect([admitting.calls.slice(-1), service.held('main')]).toEqual([['stopping'], []]);
      // A call after the delete is refused: the channel holds it no more.
      expect(await service.delete(director, { model: NAME })).toEqual({
        ok: false,
        reason: 'invalid_arguments',
        field: 'model',
        detail: `${NAME} is no run model of this channel`,
      });
    });

    it('through the real scheduler: held, it is never evicted to let a model in; once its stop is seen its 17.9 GiB are free at once (model-training-team A36)', async () => {
      announceOnLaunch();
      const real = machineScheduler({
        evictors: {
          model: { evict: (name) => s.unloadNow(name) },
          environment: { evict: () => Promise.resolve(false) },
        },
      });
      const s = server(llamaInstalled(), healthy());
      s.admitWith({
        admit: (asked) => real.scheduler.admit(asked),
        startedAtOf: () => Promise.resolve('Wed Nov 25 17:06:02 2026'),
      });
      // 100 GiB free less the run model's 17.9 leaves 82.1: an 82.2 GiB model fits only if the run model is evicted.
      const other: ChatModelEntry = {
        ...ENTRY,
        id: 'model-b',
        serve: { contextSize: 4096, residentPeakGiB: 82.2, readyTimeoutMs: 1_800_000 },
      };
      try {
        const lease = await s.leaseRunFile(request());
        const held = present(launcher.launched[0], 'the run model');
        const refused = await s.ensureServing(other, CACHED).catch((e: unknown) => e);
        expect(refused).toBeInstanceOf(ModelServerRefused);
        expect((refused as ModelServerRefused).detail).toMatch(/^insufficient resources: model-b needs 82\.2 GiB/);
        expect([held.signals, launcher.launched.length, real.scheduler.heldGiB(NAME)]).toEqual([[], 1, 17.9]);
        // Its DELETE: the lease released, then the server's stop, answered once its exit is seen.
        lease.release();
        const unloading = s.unloadNow(NAME);
        await settle();
        held.exit(143, null);
        await expect(unloading).resolves.toBe(true);
        // The admission asked straight after finds the 17.9 GiB free: the 82.2 GiB model is served beside nothing.
        expect(real.scheduler.heldGiB(NAME)).toBe(0);
        expect(await s.ensureServing(other, CACHED)).toEqual(await endpointOf('model-b'));
        expect([launcher.launched.length, real.scheduler.heldGiB('model-b')]).toEqual([2, 82.2]);
      } finally {
        await real.scheduler.stop();
      }
    });

    it('names the file it holds for its job while the holder exists, and none once evicted (R30, R39)', async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      expect(s.servedRunFile(JOB)).toBeUndefined();
      await s.ensureServingRunFile(request());
      expect([s.servedRunFile(JOB), s.servedRunFile('0123456789abcdef')]).toEqual([NAME, undefined]);
      const unloading = s.unloadNow(NAME);
      await settle();
      present(launcher.launched[0], 'launched').exit(143, null);
      await expect(unloading).resolves.toBe(true);
      expect(s.servedRunFile(JOB)).toBeUndefined();
    });

    it('a discard of that job while the holder exists is refused naming the model, its record and sealed out/ kept', async () => {
      announceOnLaunch();
      const s = server(llamaInstalled(), healthy());
      await s.ensureServingRunFile(request());
      const home = await mkdtemp(join(tmpdir(), 'mt7-discard-'));
      const store = new JobStore({ home, logger });
      await store.write(job());
      const out = join(store.recordDir('main', JOB), 'out');
      await mkdir(out);
      await writeFile(join(out, 'model-q8_0.gguf'), 'GGUF-bytes');
      const unused = (): never => {
        throw new Error('a discard uses only the store, the logger and servedRunFile');
      };
      const jobs = new JobRunner({
        launcher: { launch: unused },
        store,
        scheduler: { admit: unused, freeBeside: unused },
        verify: unused,
        renderEntitlements: unused,
        freeBytes: unused,
        startedAtOf: unused,
        redactTail: unused,
        identify: unused,
        orphans: { signal: unused, watch: unused } as unknown as JobRunnerProps['orphans'],
        logsDir: home,
        daemonId: 'x',
        now: () => 0,
        logger,
        servedRunFile: (id) => s.servedRunFile(id),
      });
      expect(await jobs.discard('main', JOB)).toEqual({
        ok: false,
        reason: 'invalid_arguments',
        detail: `job ${JOB}'s file is served as the model ${NAME}: stop it first`,
      });
      expect([
        (await store.read('main', JOB))?.discarded,
        await readFile(join(out, 'model-q8_0.gguf'), 'utf8'),
      ]).toEqual([false, 'GGUF-bytes']);
    });

    it.each([
      ['a sha256 other than the record', { sha256: 'f'.repeat(64) }, 'sha256'],
      ['a size other than the record', { size: 11 }, 'size'],
      ['a path not in outputs', { path: 'other.gguf' }, 'path'],
      ['a declared GiB other than the base peak', { declaredGiB: 17.8 }, 'peakGiB'],
    ] as const)('refuses %s, invalid_arguments naming %s, and starts nothing', async (_what, changes, field) => {
      const s = server(llamaInstalled(), healthy());
      const refused = await s.ensureServingRunFile(request(changes)).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(RunFileInvalid);
      expect([(refused as RunFileInvalid).reason, (refused as RunFileInvalid).field]).toEqual([
        'invalid_arguments',
        field,
      ]);
      expect([launcher.launched, admitting.calls]).toEqual([[], []]);
    });

    it('refuses a job that is discarded or not succeeded, naming job, and starts nothing', async () => {
      const s = server(llamaInstalled(), healthy());
      for (const [changes, detail] of [
        [{ discarded: true }, `job ${JOB} is discarded, not succeeded and kept`],
        [{ state: 'failed' as const }, `job ${JOB} is failed, not succeeded and kept`],
      ] as const) {
        const refused = await s.ensureServingRunFile(request({ job: job(changes) })).catch((e: unknown) => e);
        expect(refused).toEqual(new RunFileInvalid('job', detail));
      }
      expect([launcher.launched, admitting.calls]).toEqual([[], []]);
    });

    it.skipIf(skipOffMacOS('noFollowAny'))('refuses a file reached through a link, and starts nothing', async () => {
      await rename(join(sealed, 'model-q8_0.gguf'), join(sealed, 'real.gguf'));
      await symlink(join(sealed, 'real.gguf'), join(sealed, 'model-q8_0.gguf'));
      const s = server(llamaInstalled(), healthy());
      const refused = await s.ensureServingRunFile(request()).catch((e: unknown) => e);
      expect(refused).toEqual(new JobFolderRefused(file, 'is reached through a link'));
      expect([launcher.launched, admitting.calls]).toEqual([[], []]);
    });
  });
});
