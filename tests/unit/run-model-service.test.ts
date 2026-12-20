// The run-model routes' service (docs/plans/archive/model-training-team.md R33; A36's route half): the caller check, the five
// checks through checkRunModelRequest, the lease that holds a run model in use from the POST's answer until its
// DELETE, the channel's bound of two, and the removal of a channel's run models.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DefinitionError, type ChatModelEntry } from '../../src/daemon/definitions/index.js';
import { openSealedFile } from '../../src/daemon/jobs/folder.js';
import type { JobRecord } from '../../src/daemon/jobs/record.js';
import {
  ModelServerFailed,
  ModelServerRefused,
  type ModelLease,
  type RunFileRequest,
} from '../../src/daemon/model-server/index.js';
import type { GgufFile, GgufHeader } from '../../src/daemon/run-models/gguf-header.js';
import { GgufHeaderInvalid } from '../../src/daemon/run-models/gguf-header.js';
import { RunModelService, runModelServiceProps, type RunModelCaller } from '../../src/daemon/run-models/service.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes } from '../../src/shared/protocol.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { ggufBytes, qwenPairs } from '../helpers/gguf.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { until } from '../helpers/until.js';
import { skipOffMacOS } from '../helpers/host-platform.js';

const JOB = '9f3c2a7b1d4e5f60';
const LAB_JOB = '0a1b2c3d4e5f6071';
const FILE_SHA = 'c'.repeat(64);
const TEMPLATE = '{{ messages }}';
const TEMPLATE_SHA = createHash('sha256').update(TEMPLATE, 'utf8').digest('hex');
const NAME = `job ${JOB}/model-q8_0.gguf`;
const BASE = 'qwen3-8b-q8_0';
const HEADER: GgufHeader = {
  architecture: 'qwen3',
  blockCount: 36,
  embeddingLength: 4096,
  fileType: 7,
  tokenCount: 151_936,
  chatTemplateSha256: TEMPLATE_SHA,
};

const record = (changes: Partial<JobRecord> = {}): JobRecord => ({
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
  outputs: [
    { path: 'model-q8_0.gguf', size: 1000, sha256: FILE_SHA },
    { path: 'other-q8_0.gguf', size: 1000, sha256: 'e'.repeat(64) },
    { path: 'third-q8_0.gguf', size: 1000, sha256: 'f'.repeat(64) },
  ],
  discarded: false,
  ...changes,
});

const body = (changes: Record<string, unknown> = {}) => ({
  job: JOB,
  path: 'model-q8_0.gguf',
  sha256: FILE_SHA,
  size: 1000,
  base: BASE,
  peakGiB: 17.9,
  chatTemplateSha256: TEMPLATE_SHA,
  ...changes,
});

const DIRECTOR: RunModelCaller = {
  channel: 'main',
  module: 'model_training',
  member: 'director',
  grant: { member: 'director', commands: ['quantise'], bases: [BASE] },
};

function harness(
  options: {
    lease?: (run: RunFileRequest) => Promise<ModelLease>;
    unload?: (name: string) => Promise<boolean>;
    job?: (channel: string, id: string) => Promise<JobRecord | undefined>;
  } = {},
) {
  /** The servers whose process has ended, as `<name> <server>`. */
  const ended = new Set<string>();
  const calls: string[] = [];
  const released: string[] = [];
  let servers = 0;
  const logger = new RecordingLogger();
  const service = new RunModelService({
    checks: {
      job:
        options.job ??
        ((channel, id) => {
          if (channel === 'main' && id === JOB) return Promise.resolve(record());
          return Promise.resolve(
            channel === 'lab' && id === LAB_JOB ? record({ id: LAB_JOB, channel: 'lab' }) : undefined,
          );
        }),
      base: (id) => Promise.resolve(id === BASE ? { peakGiB: 17.9, weightsFile: '/models/base.gguf' } : undefined),
      outputFile: (job, path) => `/asha-home/jobs/${job.channel}/${job.id}/out/${path}`,
      header: () => Promise.resolve(HEADER),
      size: () => Promise.resolve(1000),
    },
    sealed: (channel, id) => `/asha-home/jobs/${channel}/${id}/out`,
    baseEntry: (id) => Promise.resolve({ id, serve: { contextSize: 4096, residentPeakGiB: 17.9 } } as ChatModelEntry),
    lease:
      options.lease ??
      ((run) => {
        calls.push(`lease job ${run.job.id}/${run.path} ${run.sealed} ${String(run.declaredGiB)}`);
        const server = ++servers;
        return Promise.resolve({
          endpoint: { baseUrl: 'http://127.0.0.1:1', model: `run-${run.job.id}`, apiKey: 'k' },
          server,
          release: () => released.push(`job ${run.job.id}/${run.path} ${String(server)}`),
        });
      }),
    unload:
      options.unload ??
      ((name) => {
        calls.push(`unload ${name}`);
        return Promise.resolve(true);
      }),
    live: (name, server) => !ended.has(`${name} ${String(server)}`),
    logger,
  });
  return { service, calls, released, logger, ended };
}

describe('POST /agent/v1/run-models (R33)', () => {
  it('answers {ok, model, server} once leased, from the sealed output at the base peak, holding it until its DELETE', async () => {
    const h = harness();
    expect(await h.service.post(DIRECTOR, body())).toEqual({ ok: true, model: NAME, server: 1 });
    expect(h.calls).toEqual([`lease ${NAME} /asha-home/jobs/main/${JOB}/out 17.9`]);
    expect([h.released, h.service.held('main')]).toEqual([[], [NAME]]);
    expect(h.logger.entries).toEqual([
      { level: 'info', event: 'run_model.served', fields: { channel: 'main', model: NAME, server: 1 } },
    ]);
  });

  it('a second POST for the file it serves answers the same server, leasing nothing more', async () => {
    const h = harness();
    await h.service.post(DIRECTOR, body());
    expect(await h.service.post(DIRECTOR, body())).toEqual({ ok: true, model: NAME, server: 1 });
    expect(h.calls).toHaveLength(1);
  });

  it('two POSTs at once for one file both answer the first server; the second lease is released', async () => {
    const h = harness();
    expect(await Promise.all([h.service.post(DIRECTOR, body()), h.service.post(DIRECTOR, body())])).toEqual([
      { ok: true, model: NAME, server: 1 },
      { ok: true, model: NAME, server: 1 },
    ]);
    expect([h.released, h.service.held('main')]).toEqual([[`${NAME} 2`], [NAME]]);
  });

  it.each([
    ['another member', { ...DIRECTOR, member: 'intake' }],
    ['a member of a pack with no runModels', { ...DIRECTOR, grant: undefined }],
    ['an agent of no team', { ...DIRECTOR, member: null, grant: undefined }],
  ] as const)('refuses %s, naming the caller, and leases nothing', async (_what, caller) => {
    const h = harness();
    expect(await h.service.post(caller, body())).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'caller',
      detail: "only the member its pack's runModels names may serve a run's file",
    });
    expect(h.calls).toEqual([]);
  });

  it('a request the five checks refuse is answered as they refuse it, and leases nothing', async () => {
    const h = harness();
    expect(await h.service.post(DIRECTOR, body({ peakGiB: 17.8 }))).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'peakGiB',
      detail: `17.8 is not ${BASE}'s serve.residentPeakGiB, 17.9`,
    });
    expect(await h.service.post(DIRECTOR, { ...body(), extra: 1 })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'extra',
      detail: 'is not a field of this request',
    });
    expect(h.calls).toEqual([]);
  });

  it('a third run model for the channel is refused naming job; after a DELETE it is served', async () => {
    const h = harness();
    await h.service.post(DIRECTOR, body());
    await h.service.post(DIRECTOR, body({ path: 'other-q8_0.gguf', sha256: 'e'.repeat(64) }));
    const third = body({ path: 'third-q8_0.gguf', sha256: 'f'.repeat(64) });
    expect(await h.service.post(DIRECTOR, third)).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'job',
      detail: "this channel holds 2 run models already, the most it may (the base's and one iteration's)",
    });
    expect(await h.service.delete(DIRECTOR, { model: NAME })).toEqual({ ok: true });
    expect(await h.service.post(DIRECTOR, third)).toEqual({ ok: true, model: `job ${JOB}/third-q8_0.gguf`, server: 3 });
  });

  it('a job a reset removes between the checks and the start is refused naming job, leasing nothing', async () => {
    let reads = 0;
    const h = harness({
      job: () => {
        reads += 1;
        return Promise.resolve(reads === 1 ? record() : undefined);
      },
    });
    expect(await h.service.post(DIRECTOR, body())).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'job',
      detail: `no job ${JOB} in this channel`,
    });
    expect([reads, h.calls, h.service.held('main'), h.logger.entries]).toEqual([2, [], [], []]);
  });

  it.each([
    [
      'refused for memory',
      new ModelServerRefused(NAME, 'insufficient resources: …'),
      'insufficient_resources',
      'insufficient resources: …',
    ],
    ['failed', new ModelServerFailed(NAME, 'it exited 1'), 'unavailable', `serving ${NAME} failed: it exited 1`],
  ] as const)(
    'a start %s is answered as a model call is, holding nothing, its slot freed',
    async (_what, error, reason, detail) => {
      let leases = 0;
      const h = harness({
        lease: (run) => {
          leases += 1;
          if (leases === 1) return Promise.reject(error);
          return Promise.resolve({
            endpoint: { baseUrl: 'http://127.0.0.1:1', model: `run-${run.job.id}`, apiKey: 'k' },
            server: leases,
            release: () => undefined,
          });
        },
      });
      expect(await h.service.post(DIRECTOR, body())).toEqual({ ok: false, reason, detail });
      expect(h.service.held('main')).toEqual([]);
      expect(h.logger.entries).toEqual([
        { level: 'error', event: 'run_model.start_failed', fields: { channel: 'main', model: NAME, error } },
      ]);
      // Its slot freed: two other files of the channel are each served, which a slot still held would refuse.
      const other = body({ path: 'other-q8_0.gguf', sha256: 'e'.repeat(64) });
      const third = body({ path: 'third-q8_0.gguf', sha256: 'f'.repeat(64) });
      expect([await h.service.post(DIRECTOR, other), await h.service.post(DIRECTOR, third)]).toEqual([
        { ok: true, model: `job ${JOB}/other-q8_0.gguf`, server: 2 },
        { ok: true, model: `job ${JOB}/third-q8_0.gguf`, server: 3 },
      ]);
    },
  );
});

describe('a run model served for its member\'s calls (R33 "The call", R37)', () => {
  it("names its endpoint, server and base entry to its pack's runModels member, of its own channel, while it is held", async () => {
    const h = harness();
    await h.service.post(DIRECTOR, body());
    expect(h.service.served(DIRECTOR, NAME)).toEqual({
      ok: true,
      endpoint: { baseUrl: 'http://127.0.0.1:1', model: `run-${JOB}`, apiKey: 'k' },
      server: 1,
      base: { id: BASE, serve: { contextSize: 4096, residentPeakGiB: 17.9 } },
    });
    expect([
      h.service.served({ ...DIRECTOR, member: 'intake' }, NAME),
      h.service.served({ ...DIRECTOR, grant: undefined }, NAME),
      h.service.served({ ...DIRECTOR, channel: 'lab' }, NAME),
      h.service.served(DIRECTOR, `job ${JOB}/other-q8_0.gguf`),
    ]).toEqual([undefined, undefined, undefined, undefined]);
    await h.service.delete(DIRECTOR, { model: NAME });
    expect(h.service.served(DIRECTOR, NAME)).toBeUndefined();
  });
});

describe("a run model whose server's process has ended (R33)", () => {
  it('answers its next call unavailable, released and forgotten, and a later POST serves it afresh', async () => {
    const h = harness();
    await h.service.post(DIRECTOR, body());
    h.ended.add(`${NAME} 1`);
    expect(h.service.served(DIRECTOR, NAME)).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: `${NAME}'s server 1 has ended: it is released, and is no run model now`,
    });
    expect([h.released, h.service.held('main'), h.service.served(DIRECTOR, NAME)]).toEqual([
      [`${NAME} 1`],
      [],
      undefined,
    ]);
    expect(h.logger.entries.at(-1)).toEqual({
      level: 'warn',
      event: 'run_model.ended',
      fields: { channel: 'main', model: NAME, server: 1 },
    });
    expect(await h.service.post(DIRECTOR, body())).toEqual({ ok: true, model: NAME, server: 2 });
    expect(h.calls).toHaveLength(2);
  });

  it('a POST for the file it held serves it afresh, the ended one released', async () => {
    const h = harness();
    await h.service.post(DIRECTOR, body());
    h.ended.add(`${NAME} 1`);
    expect(await h.service.post(DIRECTOR, body())).toEqual({ ok: true, model: NAME, server: 2 });
    expect([h.released, h.service.held('main')]).toEqual([[`${NAME} 1`], [NAME]]);
  });
});

describe("a POST in flight when its channel's run models are removed (R33)", () => {
  it.each([
    ['its channel removed', (s: RunModelService) => s.removeChannel('main')],
    ['every channel removed', (s: RunModelService) => s.removeAll()],
    [
      "every lease released at the daemon's stop",
      (s: RunModelService) => {
        s.releaseAll();
        return Promise.resolve();
      },
    ],
  ] as const)(
    'keeps nothing once %s: its lease released, its server stopped, answered unavailable',
    async (_what, remove) => {
      let leased: ((lease: ModelLease) => void) | undefined;
      const released: string[] = [];
      const h = harness({
        lease: () =>
          new Promise((resolve) => {
            leased = resolve;
          }),
      });
      const posted = h.service.post(DIRECTOR, body());
      await until(() => {
        expect(leased).toBeDefined();
      });
      await remove(h.service);
      present(
        leased,
        'the lease',
      )({
        endpoint: { baseUrl: 'http://127.0.0.1:1', model: 'm', apiKey: 'k' },
        server: 7,
        release: () => released.push('7'),
      });
      expect(await posted).toEqual({
        ok: false,
        reason: 'unavailable',
        detail: `the channel's run models were removed while ${NAME} started: it is stopped`,
      });
      expect([released, h.calls, h.service.held('main')]).toEqual([['7'], [`unload ${NAME}`], []]);
      expect(h.logger.entries.at(-1)).toEqual({
        level: 'warn',
        event: 'run_model.removed_while_starting',
        fields: { channel: 'main', model: NAME, server: 7, stopped: true },
      });
    },
  );

  it("another channel's removal leaves it kept", async () => {
    let leased: ((lease: ModelLease) => void) | undefined;
    const h = harness({
      lease: () =>
        new Promise((resolve) => {
          leased = resolve;
        }),
    });
    const posted = h.service.post(DIRECTOR, body());
    await until(() => {
      expect(leased).toBeDefined();
    });
    await h.service.removeChannel('lab');
    present(
      leased,
      'the lease',
    )({
      endpoint: { baseUrl: 'http://127.0.0.1:1', model: 'm', apiKey: 'k' },
      server: 7,
      release: () => undefined,
    });
    expect(await posted).toEqual({ ok: true, model: NAME, server: 7 });
    expect(h.service.held('main')).toEqual([NAME]);
  });
});

describe('DELETE /agent/v1/run-models (R33)', () => {
  it("releases its lease and answers only once its server's stop is seen", async () => {
    let stopped: ((ok: boolean) => void) | undefined;
    const h = harness({ unload: () => new Promise((resolve) => (stopped = resolve)) });
    await h.service.post(DIRECTOR, body());
    let answered: unknown;
    const deleting = (async () => {
      answered = await h.service.delete(DIRECTOR, { model: NAME });
    })();
    await Promise.resolve();
    expect([answered, h.released]).toEqual([undefined, [`${NAME} 1`]]);
    stopped?.(true);
    await deleting;
    expect([answered, h.service.held('main')]).toEqual([{ ok: true }, []]);
  });

  it('a server not seen to stop is answered unavailable, the run model gone from the channel', async () => {
    const h = harness({ unload: () => Promise.resolve(false) });
    await h.service.post(DIRECTOR, body());
    expect(await h.service.delete(DIRECTOR, { model: NAME })).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: `${NAME}'s server was not seen to stop within its bound: it is left stopping`,
    });
    expect(h.service.held('main')).toEqual([]);
  });

  it('refuses another member, a body that is not {model}, and a model the channel does not hold', async () => {
    const h = harness();
    await h.service.post(DIRECTOR, body());
    expect(await h.service.delete({ ...DIRECTOR, member: 'intake' }, { model: NAME })).toMatchObject({
      field: 'caller',
    });
    expect(await h.service.delete(DIRECTOR, { model: 1 })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'model',
      detail: 'must be a run model name',
    });
    expect(await h.service.delete({ ...DIRECTOR, channel: 'lab' }, { model: NAME })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'model',
      detail: `${NAME} is no run model of this channel`,
    });
    expect(h.service.held('main')).toEqual([NAME]);
  });
});

describe("a channel's removal (R33)", () => {
  it('releases and stops every run model of the channel, and no other', async () => {
    const h = harness();
    await h.service.post(DIRECTOR, body());
    await h.service.post({ ...DIRECTOR, channel: 'lab' }, body()).catch(() => undefined);
    await h.service.removeChannel('main');
    expect([h.released, h.calls.filter((c) => c.startsWith('unload')), h.service.held('main')]).toEqual([
      [`${NAME} 1`],
      [`unload ${NAME}`],
      [],
    ]);
  });

  it('a stop not seen is logged run_model.stop_failed and the removal goes on', async () => {
    const h = harness({ unload: () => Promise.resolve(false) });
    await h.service.post(DIRECTOR, body());
    await h.service.removeChannel('main');
    expect(h.logger.entries.at(-1)).toEqual({
      level: 'error',
      event: 'run_model.stop_failed',
      fields: {
        channel: 'main',
        model: NAME,
        error: new Error(`${NAME}'s server was not seen to stop within its bound`),
      },
    });
    expect(h.service.held('main')).toEqual([]);
  });
});

describe("every channel's removal (R33: a reset of all, the daemon's stop)", () => {
  const LAB: RunModelCaller = { ...DIRECTOR, channel: 'lab' };
  const LAB_NAME = `job ${LAB_JOB}/model-q8_0.gguf`;

  it('removeAll stops every run model of every channel, each channel in the order it first served one', async () => {
    const h = harness();
    await h.service.post(DIRECTOR, body());
    await h.service.post(LAB, body({ job: LAB_JOB }));
    await h.service.post(DIRECTOR, body({ path: 'other-q8_0.gguf', sha256: 'e'.repeat(64) }));
    await h.service.removeAll();
    expect([h.released, h.calls.filter((c) => c.startsWith('unload'))]).toEqual([
      [`${NAME} 1`, `job ${JOB}/other-q8_0.gguf 3`, `${LAB_NAME} 2`],
      [`unload ${NAME}`, `unload job ${JOB}/other-q8_0.gguf`, `unload ${LAB_NAME}`],
    ]);
    expect([h.service.held('main'), h.service.held('lab')]).toEqual([[], []]);
  });

  it("releaseAll releases every lease of every channel and forgets them, stopping none: the model server's stopAll does", async () => {
    const h = harness();
    await h.service.post(DIRECTOR, body());
    await h.service.post(LAB, body({ job: LAB_JOB }));
    h.service.releaseAll();
    expect([h.released, h.calls.filter((c) => c.startsWith('unload'))]).toEqual([[`${NAME} 1`, `${LAB_NAME} 2`], []]);
    expect([h.service.held('main'), h.service.held('lab')]).toEqual([[], []]);
  });
});

describe("the daemon's wiring of the service (runModelServiceProps)", () => {
  let home: string | undefined;
  afterEach(async () => {
    if (home !== undefined) await rm(home, { recursive: true, force: true });
    home = undefined;
  });

  const ENTRY = {
    id: BASE,
    kind: 'chat',
    files: [{ path: 'qwen3-8b-q8_0.gguf', sha256: 'a'.repeat(64), size: 1000 }],
    weights: 'qwen3-8b-q8_0.gguf',
    serve: { contextSize: 4096, residentPeakGiB: 17.9 },
  } as unknown as ChatModelEntry;
  /** sha256 over "qwen3-8b-q8_0.gguf\0<64 a>\n", the entry's one file: its folder in the model cache. */
  const ENTRY_LINE = 'qwen3-8b-q8_0.gguf\0' + 'a'.repeat(64) + '\n';
  const ENTRY_DIR = `sha256-${createHash('sha256').update(ENTRY_LINE).digest('hex')}`;

  async function wired(
    chatModel: (id: string) => Promise<ChatModelEntry> = () => Promise.resolve(ENTRY),
    openSealed: (sealed: string, path: string) => Promise<GgufFile> = openSealedFile,
  ) {
    home = await realpath(await mkdtemp(join(tmpdir(), 'asha-run-models-')));
    const root = home;
    const calls: unknown[][] = [];
    const logger = new RecordingLogger();
    const props = runModelServiceProps({
      recordDir: (channel, id) => join(root, 'jobs', channel, id),
      modelsDir: join(root, 'models'),
      jobs: {
        find: (channel, id) => {
          calls.push(['find', channel, id]);
          return Promise.resolve(record());
        },
      },
      definitions: { chatModel },
      openSealed,
      modelServer: {
        leaseRunFile: (run) => {
          calls.push(['leaseRunFile', run.path]);
          return Promise.reject(new Error('not leased in this test'));
        },
        unloadNow: (name) => {
          calls.push(['unloadNow', name]);
          return Promise.resolve(true);
        },
        // Server 1 of NAME runs; any other server is not the model's now.
        holdServer: (name, server) => {
          calls.push(['holdServer', name, server]);
          return name === NAME && server === 1
            ? {
                endpoint: { baseUrl: 'http://127.0.0.1:1', model: 'm', apiKey: 'k' },
                server,
                release: () => calls.push(['release', server]),
              }
            : undefined;
        },
      },
      logger,
    });
    return { props, calls, root, logger };
  }

  it("names a job's sealed output, finds its record by the runner's find, and leases and unloads by the model server", async () => {
    const { props, calls, root } = await wired();
    expect(props.sealed('main', JOB)).toBe(join(root, 'jobs', 'main', JOB, 'out'));
    expect(props.checks.outputFile(record(), 'model-q8_0.gguf')).toBe(
      join(root, 'jobs', 'main', JOB, 'out', 'model-q8_0.gguf'),
    );
    expect(await props.checks.job('main', JOB)).toEqual(record());
    await expect(props.lease({ path: 'model-q8_0.gguf' } as RunFileRequest)).rejects.toThrow('not leased');
    expect(await props.unload(NAME)).toBe(true);
    expect(await props.baseEntry(BASE)).toBe(ENTRY);
    // A server is live while it is the model's: asked by a hold released at once, starting nothing.
    expect([props.live(NAME, 1), props.live(NAME, 2)]).toEqual([true, false]);
    expect(calls).toEqual([
      ['find', 'main', JOB],
      ['leaseRunFile', 'model-q8_0.gguf'],
      ['unloadNow', NAME],
      ['holdServer', NAME, 1],
      ['release', 1],
      ['holdServer', NAME, 2],
    ]);
  });

  it("a base is a chat entry's recorded peak and its weights file in the model cache, which is never downloaded; a file not there is marked missing (Answered 37)", async () => {
    const { props, root } = await wired();
    const weightsFile = join(root, 'models', ENTRY_DIR, 'qwen3-8b-q8_0.gguf');
    // The launch downloads a pack's bases; the request only looks.
    expect(await props.checks.base(BASE)).toEqual({ peakGiB: 17.9, weightsFile, missing: true });
    await mkdir(join(root, 'models', ENTRY_DIR), { recursive: true });
    await writeFile(weightsFile, 'w');
    expect(await props.checks.base(BASE)).toEqual({ peakGiB: 17.9, weightsFile });
  });

  // Every chat entry records its peak, the definitions refusing one that does not (resource-scheduler R6).
  it('a base that is no chat entry is none; any other failure of the catalogue is thrown', async () => {
    const definitionError = new DefinitionError('catalogue/x.json', '"x" is an embedding model, not a chat model');
    expect(await (await wired(() => Promise.reject(definitionError))).props.checks.base('x')).toBeUndefined();
    const broken = new Error('EIO');
    await expect((await wired(() => Promise.reject(broken))).props.checks.base(BASE)).rejects.toBe(broken);
  });

  it("reads a sealed file's header and a base's, and a size, from disk", async () => {
    const { props, root } = await wired();
    const out = join(root, 'jobs', 'main', JOB, 'out');
    await mkdir(out, { recursive: true });
    await writeFile(join(out, 'model-q8_0.gguf'), ggufBytes(qwenPairs(TEMPLATE)));
    const weights = join(root, 'models', ENTRY_DIR, 'qwen3-8b-q8_0.gguf');
    await mkdir(join(root, 'models', ENTRY_DIR), { recursive: true });
    await writeFile(weights, ggufBytes(qwenPairs(TEMPLATE), { tensorBytes: 100 }));
    const header = {
      architecture: 'qwen3',
      blockCount: 36,
      embeddingLength: 4096,
      fileType: 15,
      tokenCount: 5,
      chatTemplateSha256: TEMPLATE_SHA,
    };
    expect(await props.checks.header(props.checks.outputFile(record(), 'model-q8_0.gguf'))).toEqual(header);
    expect(await props.checks.header(weights)).toEqual(header);
    expect(await props.checks.size(weights)).toBe(ggufBytes(qwenPairs(TEMPLATE)).length + 100);
  });

  it.skipIf(skipOffMacOS('noFollowAny'))(
    'a sealed file reached through a link is refused as a header R33 cannot read, naming the link',
    async () => {
      const { props, root } = await wired();
      const out = join(root, 'jobs', 'main', JOB, 'out');
      await mkdir(out, { recursive: true });
      await writeFile(join(root, 'elsewhere.gguf'), ggufBytes(qwenPairs(TEMPLATE)));
      await symlink(join(root, 'elsewhere.gguf'), join(out, 'model-q8_0.gguf'));
      const file = props.checks.outputFile(record(), 'model-q8_0.gguf');
      const refused = await props.checks.header(file).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(GgufHeaderInvalid);
      expect(refused).toMatchObject({
        path: file,
        reason: `${file} is reached through a link: a job's folder is never followed through a link (R18)`,
      });
    },
  );

  it("bounds a sealed file's header read at 5,000 ms (R33 (4)), and logs a failure that settles after it", async () => {
    const failures: ((error: Error) => void)[] = [];
    const opens: string[][] = [];
    // A sealed open that never settles until the test fails it, after the bound has refused the read.
    const never = (sealed: string, path: string) => {
      opens.push([sealed, path]);
      return new Promise<GgufFile>((_resolve, reject) => {
        failures.push(reject);
      });
    };
    const { props, root, logger } = await wired(undefined, never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const file = props.checks.outputFile(record(), 'model-q8_0.gguf');
      const state = { settled: false };
      const reading = props.checks.header(file).catch((error: unknown) => {
        state.settled = true;
        return error;
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const refused = await reading;
      expect(refused).toBeInstanceOf(GgufHeaderInvalid);
      expect(refused).toMatchObject({ path: file, reason: 'its metadata was not read in time' });
      expect(opens).toEqual([[join(root, 'jobs', 'main', JOB, 'out'), 'model-q8_0.gguf']]);
      expect(logger.entries).toEqual([]);
      const late = new Error('EIO, after the bound');
      present(failures[0], "the sealed open's rejection")(late);
      await vi.advanceTimersByTimeAsync(0);
      expect(logger.entries).toEqual([
        { level: 'error', event: 'run_model.header_stray_failure', fields: { file, error: late } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the two routes on the real server (R33)', () => {
  let server: ServerHarness | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });
  const TOKEN = 'a'.repeat(64);

  async function routed() {
    const asked: unknown[][] = [];
    server = await serverHarness(
      {
        isAgentToken: (token) => token === TOKEN,
        runModelCaller: (token) => {
          asked.push(['caller', token]);
          return Promise.resolve(DIRECTOR);
        },
      },
      {
        runModels: {
          post: (caller, body) => {
            asked.push(['post', caller, body]);
            return Promise.resolve({ ok: true, model: NAME, server: 1 });
          },
          delete: (caller, body) => {
            asked.push(['delete', caller, body]);
            return Promise.resolve({ ok: false, reason: 'unavailable', detail: 'not seen to stop' });
          },
        },
      },
    );
    const send = (method: string, raw: string) =>
      present(server, 'server').request(Routes.agentRunModels, {
        method,
        headers: { authorization: `Bearer ${TOKEN}` },
        body: raw,
      });
    return { asked, send };
  }

  it("POST hands the body and the token's caller to the service and answers its answer as JSON 200", async () => {
    const { asked, send } = await routed();
    const response = await send('POST', JSON.stringify(body()));
    expect([response.status, await response.json()]).toEqual([200, { ok: true, model: NAME, server: 1 }]);
    expect(asked).toEqual([
      ['caller', TOKEN],
      ['post', DIRECTOR, body()],
    ]);
  });

  it("DELETE answers the service's answer, a refusal or a failure included, as JSON 200", async () => {
    const { asked, send } = await routed();
    const response = await send('DELETE', JSON.stringify({ model: NAME }));
    expect([response.status, await response.json()]).toEqual([
      200,
      { ok: false, reason: 'unavailable', detail: 'not seen to stop' },
    ]);
    expect(asked).toEqual([
      ['caller', TOKEN],
      ['delete', DIRECTOR, { model: NAME }],
    ]);
  });

  it('a body that is not JSON is a 400, the service not asked', async () => {
    const { asked, send } = await routed();
    const response = await send('POST', '{');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'body is not valid JSON', reason: 'bad_request' });
    expect(asked).toEqual([]);
  });

  it('a request with no agent token is refused 401, the service not asked; GET is no route', async () => {
    const { asked } = await routed();
    const refused = await fetch(`${present(server, 'server').base}${Routes.agentRunModels}`, {
      method: 'POST',
      body: JSON.stringify(body()),
    });
    const get = await fetch(`${present(server, 'server').base}${Routes.agentRunModels}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect([refused.status, get.status, asked]).toEqual([401, 404, []]);
  });
});
