// Run models (docs/plans/archive/model-training-team.md R33; A36): a pack's manifest may grant one scripted member of its own team
// the right to have asha serve files its job commands wrote, as one of its listed chat bases. This file holds the
// manifest's shape that `parseModuleManifest` checks, the load's checks against the team, its images and the catalogue,
// the install summary's lines, and the five checks a request passes, with the channel's bound of two. The routes and the
// measurement call are step 7's later pieces.

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { DefinitionError, UnknownImage } from '../../src/daemon/definitions/index.js';
import { installSummary } from '../../src/daemon/modules/install.js';
import type { JobRecord } from '../../src/daemon/jobs/record.js';
import type { GgufHeader } from '../../src/daemon/run-models/gguf-header.js';
import { GgufHeaderInvalid } from '../../src/daemon/run-models/gguf-header.js';
import {
  checkRunModelRequest,
  loadRunModels,
  parseRunModelRequest,
  runModelsSummaryLines,
  RunModelSlots,
  RunModelsRefused,
  type RunModelChecks,
  type RunModelRequest,
} from '../../src/daemon/run-models/index.js';
import { present } from '../../src/shared/assert-present.js';
import { ManifestInvalid, parseModuleManifest } from '../../src/shared/modules.js';

type Raw = Record<string, unknown>;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const FILES = [
  'team.json',
  'python/train/requirements.lock',
  'python/train/licences.json',
  'python/train/serve.py',
  'python/train/job.py',
];

/** The build notes' runModels: the director may have asha serve what `quantise` writes, as the two servedAs entries. */
const RUN_MODELS = {
  member: 'director',
  commands: ['quantise'],
  bases: ['ministral-3-8b-instruct-2512-q8_0', 'qwen3.5-2b-q8_0'],
};

function pack(): Raw {
  const command = (name: string, job: boolean): Raw => ({
    name,
    env: 'train',
    description: `${name}.`,
    classes: [],
    timeoutMs: 7_200_000,
    prefix: [],
    fixed: [],
    ...(job ? { job: { gpu: true, resumable: false, diskGiB: 40, floorGiB: 24, peakGiB: 60.0 } } : {}),
    arguments: {},
  });
  return {
    id: 'model_training',
    kind: 'TeamPack',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-26' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [
      {
        id: 'train',
        mode: 'host',
        python: '3.14',
        lock: 'python/train/requirements.lock',
        licences: 'python/train/licences.json',
        memoryGiB: 4,
        serve: { entry: 'python/train/serve.py' },
        job: { entry: 'python/train/job.py' },
      },
    ],
    commands: [
      command('quantise', true),
      command('fuse', true),
      command('train', true),
      command('lab', true),
      command('inspect', true),
    ],
    files: Object.fromEntries(FILES.map((path) => [path, sha256(path)])),
    runModels: RUN_MODELS,
  };
}

function refusal(runModels: unknown, change: (raw: Raw) => void = () => undefined): string {
  const raw = pack();
  raw['runModels'] = runModels;
  change(raw);
  try {
    parseModuleManifest(raw, 'module.json');
  } catch (error) {
    if (error instanceof ManifestInvalid) return error.message;
    throw error;
  }
  throw new Error('the manifest parsed');
}

describe("a pack manifest's runModels (model-training-team R33, A36's manifest half)", () => {
  it("parses the build notes' runModels, and leaves it absent when the manifest names none", () => {
    const manifest = parseModuleManifest(pack(), 'module.json');
    if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
    expect(manifest.runModels).toEqual(RUN_MODELS);
    const bare = pack();
    delete bare['runModels'];
    const plain = parseModuleManifest(bare, 'module.json');
    expect('runModels' in plain).toBe(false);
  });

  it('refuses a value that is not an object, an unknown field and a missing one, naming the field', () => {
    expect(refusal(['director'])).toBe('module model_training: runModels: must be an object');
    expect(refusal({ ...RUN_MODELS, model: 'x' })).toBe('module model_training: runModels.model: unknown field');
    expect(refusal({ member: 'director', commands: ['quantise'] })).toBe(
      'module model_training: runModels.bases: missing',
    );
  });

  it('refuses a member that is no member name', () => {
    expect(refusal({ ...RUN_MODELS, member: 'Director' })).toBe(
      'module model_training: runModels.member: "Director" does not match /^[a-z][a-z0-9-]{0,31}$/',
    );
  });

  it('refuses no command, five, one named twice, a command the manifest lacks and one that is no job', () => {
    const rule = 'module model_training: runModels.commands: must be a list of 1 to 4 command names, none twice';
    expect(refusal({ ...RUN_MODELS, commands: [] })).toBe(rule);
    expect(refusal({ ...RUN_MODELS, commands: ['quantise', 'fuse', 'train', 'lab', 'inspect'] })).toBe(rule);
    expect(refusal({ ...RUN_MODELS, commands: ['quantise', 'quantise'] })).toBe(rule);
    expect(refusal({ ...RUN_MODELS, commands: ['serve'] })).toBe(
      'module model_training: runModels.commands[0]: "serve" is not one of the manifest\'s commands',
    );
    expect(
      refusal(RUN_MODELS, (raw) => {
        delete present((raw['commands'] as Raw[])[0], 'quantise')['job'];
      }),
    ).toBe(
      'module model_training: runModels.commands[0]: "quantise" is no job command: only a job\'s sealed output is served (R33)',
    );
  });

  it('refuses no base, nine, one named twice and one that is no catalogue id', () => {
    const rule =
      'module model_training: runModels.bases: must be a list of 1 to 8 catalogue ids matching /^[a-z0-9][a-z0-9._-]*$/, none twice';
    expect(refusal({ ...RUN_MODELS, bases: [] })).toBe(rule);
    expect(refusal({ ...RUN_MODELS, bases: Array.from({ length: 9 }, (_, i) => `b${String(i)}`) })).toBe(rule);
    expect(refusal({ ...RUN_MODELS, bases: ['qwen3.5-2b-q8_0', 'qwen3.5-2b-q8_0'] })).toBe(rule);
    expect(refusal({ ...RUN_MODELS, bases: ['Qwen'] })).toBe(rule);
  });
});

// R33's five checks before anything starts (A36's check half), against a fake job store, catalogue and header reader,
// each call recorded so that a refusal shows which checks ran.
describe('checkRunModelRequest (model-training-team R33, A36)', () => {
  const JOB = '9f3c2a7b1d4e5f60';
  const FILE_SHA = 'c'.repeat(64);
  const TEMPLATE_SHA = sha256('{{ messages }}');
  const BASE_SIZE = 1_000_000;
  const OUT = '/asha-home/jobs/main/9f3c2a7b1d4e5f60/out/model-q8_0.gguf';
  const BASE: GgufHeader = {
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
      { path: 'model-q8_0.gguf', size: 1_009_000, sha256: FILE_SHA },
      { path: 'notes.txt', size: 3, sha256: 'e'.repeat(64) },
    ],
    discarded: false,
    ...changes,
  });

  const REQUEST: RunModelRequest = {
    job: JOB,
    path: 'model-q8_0.gguf',
    sha256: FILE_SHA,
    size: 1_009_000,
    base: 'qwen3-8b-q8_0',
    peakGiB: 17.9,
    chatTemplateSha256: TEMPLATE_SHA,
  };

  interface World {
    /** The daemon's job records, of every channel; the one good record of `main` by default. */
    jobs?: readonly JobRecord[];
    file?: GgufHeader | Error;
    baseFile?: GgufHeader | Error;
    /** The base's weights file is not in the model cache (Answered 37). */
    baseMissing?: boolean;
    held?: readonly string[];
    slots?: RunModelSlots;
  }

  /** The checks over `world`, each call recorded in `calls` in the order made. */
  function checks(world: World = {}): RunModelChecks & { calls: string[] } {
    const calls: string[] = [];
    const answer = <V>(v: V | Error): Promise<V> => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v));
    return {
      calls,
      channel: 'main',
      module: 'model_training',
      grant: { commands: ['quantise'], bases: ['qwen3-8b-q8_0', 'tiny'] },
      job: (channel, id) => {
        calls.push(`job ${channel} ${id}`);
        return Promise.resolve((world.jobs ?? [record()]).find((j) => j.channel === channel && j.id === id));
      },
      base: (id) => {
        calls.push(`base ${id}`);
        return Promise.resolve(
          id === 'qwen3-8b-q8_0'
            ? {
                peakGiB: 17.9,
                weightsFile: '/cache/qwen3-8b.gguf',
                ...(world.baseMissing === true ? { missing: true as const } : {}),
              }
            : undefined,
        );
      },
      outputFile: (job, path) => `/asha-home/jobs/${job.channel}/${job.id}/out/${path}`,
      header: (file) => {
        calls.push(`header ${file}`);
        return answer(file === '/cache/qwen3-8b.gguf' ? (world.baseFile ?? BASE) : (world.file ?? BASE));
      },
      size: (file) => {
        calls.push(`size ${file}`);
        return Promise.resolve(BASE_SIZE);
      },
      held: (channel) => {
        calls.push(`held ${channel}`);
        return world.held ?? [];
      },
      slots: world.slots ?? new RunModelSlots(),
    };
  }

  const JOB_CALL = 'job main 9f3c2a7b1d4e5f60';
  const BASE_CALL = 'base qwen3-8b-q8_0';
  const ALL_CALLS = ['held main', JOB_CALL, BASE_CALL, `header ${OUT}`, 'header /cache/qwen3-8b.gguf'];
  const WHOLE = [...ALL_CALLS, 'size /cache/qwen3-8b.gguf'];

  /** The refusal, its reason checked, and the calls made: what a check refused after, and nothing past it. */
  async function refused(
    request: Partial<RunModelRequest>,
    world: World = {},
  ): Promise<{ field: string; detail: string; calls: string[] }> {
    const c = checks(world);
    const answer = await checkRunModelRequest({ ...REQUEST, ...request }, c);
    if (answer.ok) throw new Error('accepted');
    expect(answer).toEqual({ ok: false, reason: 'invalid_arguments', field: answer.field, detail: answer.detail });
    return { field: answer.field, detail: answer.detail, calls: c.calls };
  }

  it("accepts a file 1.009 times its base's size with equal fields, as job <id>/<path> at the base's peak", async () => {
    const c = checks();
    const answer = await checkRunModelRequest(REQUEST, c);
    expect(answer).toEqual({
      ok: true,
      plan: {
        name: 'job 9f3c2a7b1d4e5f60/model-q8_0.gguf',
        alias: `run-9f3c2a7b1d4e5f60-${'c'.repeat(16)}`,
        file: OUT,
        base: 'qwen3-8b-q8_0',
        peakGiB: 17.9,
      },
      slot: { release: expect.any(Function) as unknown },
    });
    expect(c.calls).toEqual(WHOLE);
  });

  it('refuses a job of another channel, of another pack, of a command runModels does not list, not succeeded, or discarded', async () => {
    // The daemon holds job 9f3c… in another channel: the caller's channel finds none.
    expect(await refused({}, { jobs: [record({ channel: 'other' })] })).toEqual({
      field: 'job',
      detail: 'no job 9f3c2a7b1d4e5f60 in this channel',
      calls: ['held main', JOB_CALL],
    });
    const of = async (changes: Partial<JobRecord>) => refused({}, { jobs: [record(changes)] });
    const only = ['held main', JOB_CALL];
    expect(await of({ module: 'other' })).toEqual({
      field: 'job',
      detail: 'job 9f3c2a7b1d4e5f60 is of module other, not model_training',
      calls: only,
    });
    expect(await of({ command: 'fuse' })).toEqual({
      field: 'job',
      detail: 'job 9f3c2a7b1d4e5f60 is of command fuse, which runModels does not list',
      calls: only,
    });
    expect(await of({ state: 'failed' })).toEqual({
      field: 'job',
      detail: 'job 9f3c2a7b1d4e5f60 is failed, not succeeded and kept',
      calls: only,
    });
    expect(await of({ discarded: true })).toEqual({
      field: 'job',
      detail: 'job 9f3c2a7b1d4e5f60 is discarded, not succeeded and kept',
      calls: only,
    });
  });

  it('refuses a path not in the outputs, one not ending .gguf, and a sha256 or size that differs from the outputs', async () => {
    const only = ['held main', JOB_CALL];
    expect(await refused({ path: 'other.gguf' })).toEqual({
      field: 'path',
      detail: '"other.gguf" is not one of job 9f3c2a7b1d4e5f60\'s outputs',
      calls: only,
    });
    expect(await refused({ path: 'notes.txt' })).toEqual({
      field: 'path',
      detail: '"notes.txt" does not end .gguf',
      calls: only,
    });
    expect(await refused({ sha256: 'f'.repeat(64) })).toEqual({
      field: 'sha256',
      detail: `is not model-q8_0.gguf's, which job 9f3c2a7b1d4e5f60's outputs record as ${FILE_SHA}`,
      calls: only,
    });
    expect(await refused({ size: 1_008_999 })).toEqual({
      field: 'size',
      detail: "1008999 is not model-q8_0.gguf's, which job 9f3c2a7b1d4e5f60's outputs record as 1009000",
      calls: only,
    });
  });

  // model-training-team Answered 37: a launch downloads the pack's bases; a base file still missing is refused, never a 500.
  it('refuses a base whose weights file is not in the model cache, naming the base, before any header is read', async () => {
    expect(await refused({}, { baseMissing: true })).toEqual({
      field: 'base',
      detail: "qwen3-8b-q8_0's weights file is not in the model cache: a launch of the team downloads it",
      calls: ['held main', JOB_CALL, BASE_CALL],
    });
  });

  it('refuses a base runModels does not list, one that is no chat entry with a peak, and a peakGiB of 17.8 for 17.9', async () => {
    expect(await refused({ base: 'qwen3-14b' })).toEqual({
      field: 'base',
      detail: '"qwen3-14b" is not one of runModels\' bases',
      calls: ['held main', JOB_CALL],
    });
    expect(await refused({ base: 'tiny' })).toEqual({
      field: 'base',
      detail: '"tiny" is no chat entry with a recorded peak',
      calls: ['held main', JOB_CALL, 'base tiny'],
    });
    expect(await refused({ peakGiB: 17.8 })).toEqual({
      field: 'peakGiB',
      detail: "17.8 is not qwen3-8b-q8_0's serve.residentPeakGiB, 17.9",
      calls: ['held main', JOB_CALL, BASE_CALL],
    });
  });

  it.each([
    ['architecture', 'llama', 'general.architecture "llama" is not its base\'s "qwen3"'],
    ['blockCount', 40, "qwen3.block_count 40 is not its base's 36"],
    ['embeddingLength', 5120, "qwen3.embedding_length 5120 is not its base's 4096"],
    ['fileType', 15, "general.file_type 15 is not its base's 7"],
    ['tokenCount', 151_000, "the count of tokenizer.ggml.tokens 151000 is not its base's 151936"],
  ])("refuses a file whose header gives another %s than its base's", async (key, value, detail) => {
    expect(await refused({}, { file: { ...BASE, [key]: value } })).toEqual({
      field: 'path',
      detail: `its ${detail}`,
      calls: WHOLE,
    });
  });

  it("refuses a file 1.011 times its base's size, and a header that does not read; a base's that does not read is no refusal", async () => {
    const big = record({ outputs: [{ path: 'model-q8_0.gguf', size: 1_011_000, sha256: FILE_SHA }] });
    expect(await refused({ size: 1_011_000 }, { jobs: [big] })).toEqual({
      field: 'size',
      detail: "1011000 bytes is more than 1 % over its base's weights file, 1000000 bytes",
      calls: WHOLE,
    });
    expect(await refused({}, { file: new GgufHeaderInvalid(OUT, 'no GGUF magic') })).toEqual({
      field: 'path',
      detail: 'no GGUF magic',
      calls: ['held main', JOB_CALL, BASE_CALL, `header ${OUT}`],
    });
    // A read failure of the run's file is no refusal of the request, and nor is any failure of the base's own file,
    // which the cache verified: each reaches the caller, and the slot is released.
    const slots = new RunModelSlots();
    await expect(checkRunModelRequest(REQUEST, checks({ file: new Error('EIO'), slots }))).rejects.toThrow('EIO');
    const unreadable = new GgufHeaderInvalid('/cache/qwen3-8b.gguf', 'no GGUF magic');
    await expect(checkRunModelRequest(REQUEST, checks({ baseFile: unreadable, slots }))).rejects.toBe(unreadable);
    expect(slots.reserve('main', 'a', ['b'])).not.toHaveProperty('ok');
  });

  it('refuses a template of another sha256, holding both, and a file with no template', async () => {
    const other = sha256('{{ other }}');
    expect(await refused({}, { file: { ...BASE, chatTemplateSha256: other } })).toEqual({
      field: 'chatTemplateSha256',
      detail: `the file's tokenizer.chat_template is ${other}; the request names ${TEMPLATE_SHA}`,
      calls: WHOLE,
    });
    expect(await refused({}, { file: { ...BASE, chatTemplateSha256: undefined } })).toEqual({
      field: 'chatTemplateSha256',
      detail: `the file has no tokenizer.chat_template; the request names ${TEMPLATE_SHA}`,
      calls: WHOLE,
    });
  });

  it('refuses a third run model for a channel that has two, after the five checks, and passes a request for one it holds', async () => {
    const full = "this channel holds 2 run models already, the most it may (the base's and one iteration's)";
    expect(await refused({}, { held: ['job aaaaaaaaaaaaaaaa/a.gguf', 'job bbbbbbbbbbbbbbbb/b.gguf'] })).toEqual({
      field: 'job',
      detail: full,
      calls: WHOLE,
    });
    // The five checks come first: a full channel's request for a job it has not gives check (1)'s reason.
    expect(
      await refused({}, { jobs: [], held: ['job aaaaaaaaaaaaaaaa/a.gguf', 'job bbbbbbbbbbbbbbbb/b.gguf'] }),
    ).toMatchObject({ field: 'job', detail: 'no job 9f3c2a7b1d4e5f60 in this channel' });
    const again = await checkRunModelRequest(
      REQUEST,
      checks({ held: ['job aaaaaaaaaaaaaaaa/a.gguf', 'job 9f3c2a7b1d4e5f60/model-q8_0.gguf'] }),
    );
    expect(again).toMatchObject({ ok: true, plan: { name: 'job 9f3c2a7b1d4e5f60/model-q8_0.gguf' } });
  });

  it('takes the slot before the first await: of two requests checked at once beside one held, the second is refused', async () => {
    const slots = new RunModelSlots();
    const other = '0123456789abcdef';
    const jobs = [record(), record({ id: other })];
    const held = ['job ffffffffffffffff/base.gguf'];
    const [first, second] = await Promise.all([
      checkRunModelRequest(REQUEST, checks({ jobs, held, slots })),
      checkRunModelRequest({ ...REQUEST, job: other }, checks({ jobs, held, slots })),
    ]);
    expect(first).toMatchObject({ ok: true, plan: { name: 'job 9f3c2a7b1d4e5f60/model-q8_0.gguf' } });
    expect(second).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'job',
      detail: "this channel holds 2 run models already, the most it may (the base's and one iteration's)",
    });
    // A third for the first's own file shares its slot; once the first's slot is released, the other passes.
    const third = await checkRunModelRequest(REQUEST, checks({ jobs, held, slots }));
    if (!first.ok || !third.ok) throw new Error('refused');
    first.slot.release();
    first.slot.release(); // a second release frees no other request's slot: the third's still holds the file
    expect(await checkRunModelRequest({ ...REQUEST, job: other }, checks({ jobs, held, slots }))).toMatchObject({
      ok: false,
    });
    third.slot.release();
    expect(await checkRunModelRequest({ ...REQUEST, job: other }, checks({ jobs, held, slots }))).toMatchObject({
      ok: true,
    });
  });

  it('releases the slot of every refused request, so that refusals never fill a channel', async () => {
    const slots = new RunModelSlots();
    // Each for a file of its own, so that a slot left held would count.
    const requests = [
      { path: 'notes.txt' },
      { path: 'other.gguf' },
      { job: 'aaaaaaaaaaaaaaaa' },
      { job: 'bbbbbbbbbbbbbbbb' },
    ];
    for (const request of requests)
      expect(await checkRunModelRequest({ ...REQUEST, ...request }, checks({ slots }))).toMatchObject({ ok: false });
    expect(await checkRunModelRequest(REQUEST, checks({ slots, held: ['job x/a.gguf'] }))).toMatchObject({ ok: true });
    // That accepted request's slot is held: with one other held, the channel is full for a third file.
    expect(slots.reserve('main', 'job y/b.gguf', ['job x/a.gguf'])).toMatchObject({ ok: false, field: 'job' });
    expect(slots.reserve('other', 'job y/b.gguf', ['job x/a.gguf'])).not.toHaveProperty('ok');
  });

  it('parses the body as a closed object of its seven fields, naming the first that is wrong and why', () => {
    expect(parseRunModelRequest(REQUEST)).toEqual(REQUEST);
    const wrong = (body: unknown): [string, string] => {
      const r = parseRunModelRequest(body);
      if (!('ok' in r)) throw new Error('parsed');
      expect(r.reason).toBe('invalid_arguments');
      return [r.field, r.detail];
    };
    expect(wrong([])).toEqual([
      'body',
      'must be an object {job, path, sha256, size, base, peakGiB, chatTemplateSha256}',
    ]);
    expect(wrong({ ...REQUEST, temperature: 0 })).toEqual(['temperature', 'is not a field of this request']);
    expect(wrong({ ...REQUEST, job: '9F3C2A7B1D4E5F60' })).toEqual(['job', 'must be a job id']);
    expect(wrong({ ...REQUEST, path: '' })).toEqual(['path', 'must be a non-empty string']);
    expect(wrong({ ...REQUEST, size: 1.5 })).toEqual(['size', 'must be a whole number of bytes from 1']);
    expect(wrong({ ...REQUEST, sha256: 'C'.repeat(64) })).toEqual(['sha256', 'must be 64 lower-case hex']);
    expect(wrong({ ...REQUEST, base: '' })).toEqual(['base', 'must be a non-empty string']);
    expect(wrong({ ...REQUEST, peakGiB: '17.9' })).toEqual(['peakGiB', 'must be a number']);
    expect(wrong({ ...REQUEST, chatTemplateSha256: undefined })).toEqual([
      'chatTemplateSha256',
      'must be 64 lower-case hex',
    ]);
  });
});

// The load's half of "Who may ask" (A36): the member the pack's own and a scripted image of the pack's own, each base a
// chat entry with a recorded peak; and the install summary's line for each base.
describe('loadRunModels and the summary line (model-training-team R33, A36)', () => {
  const GRANT = { member: 'director', commands: ['quantise'], bases: ['ministral-q8_0', 'qwen3.5-2b-q8_0'] };
  const PACK_DIR = '/asha-home/modules/model_training';
  const PACK = {
    dir: PACK_DIR,
    team: {
      members: [
        { name: 'director', recipe: { image: 'model-training-director' } },
        { name: 'strategist', recipe: { image: 'agent' } },
        { name: 'borrower', recipe: { image: 'video-generation-crew' } },
        { name: 'ghost', recipe: { image: 'no-such-image' } },
        { name: 'twice', recipe: { image: 'twice' } },
        { name: 'tree-director', recipe: { image: 'model-training-director-of-the-tree' } },
      ],
    },
  };
  const DEFINITIONS = {
    image: (name: string) => {
      if (name === 'model-training-director')
        return Promise.resolve({ dir: `${PACK_DIR}/images/${name}`, manifest: { scripted: true as const } });
      // The tree's scripted image, which another team's recipe names: scripted, and no image of this pack.
      if (name === 'video-generation-crew')
        return Promise.resolve({ dir: `/tree/images/${name}`, manifest: { scripted: true as const } });
      // The tree's director image, which says it may be given the routes (Answered 60): any pack may name it.
      if (name === 'model-training-director-of-the-tree')
        return Promise.resolve({
          dir: `/tree/images/${name}`,
          manifest: { scripted: true as const, runModels: true as const },
        });
      if (name === 'agent') return Promise.resolve({ dir: `${PACK_DIR}/images/agent`, manifest: {} });
      if (name === 'twice')
        return Promise.reject(new DefinitionError('/tree/images/twice/Dockerfile', 'image "twice" is defined twice'));
      if (name === 'broken') return Promise.reject(new Error('EACCES'));
      return Promise.reject(new UnknownImage(name));
    },
    chatModel: (id: string) => {
      if (id === 'ministral-q8_0') return Promise.resolve({ serve: { residentPeakGiB: 17.9 } });
      if (id === 'qwen3.5-2b-q8_0') return Promise.resolve({ serve: { residentPeakGiB: 4.2 } });
      if (id === 'broken') return Promise.reject(new Error('EIO'));
      return Promise.reject(new DefinitionError(`catalogue/${id}.json`, `catalogue entry "${id}" does not exist`));
    },
  };

  async function refusal(grant: typeof GRANT): Promise<[string, string]> {
    const error = await loadRunModels(grant, PACK, DEFINITIONS).catch((e: unknown) => e);
    if (!(error instanceof RunModelsRefused)) throw new Error(`not refused: ${String(error)}`);
    return [error.field, error.detail];
  }

  it('loads the director with each base at its peak, and prints one summary line for each base', async () => {
    const loaded = await loadRunModels(GRANT, PACK, DEFINITIONS);
    expect(loaded).toEqual({
      member: 'director',
      commands: ['quantise'],
      bases: [
        { id: 'ministral-q8_0', peakGiB: 17.9 },
        { id: 'qwen3.5-2b-q8_0', peakGiB: 4.2 },
      ],
    });
    expect(runModelsSummaryLines(loaded)).toEqual([
      '  run models: director may have asha serve files its command quantise writes, as ministral-q8_0 (17.9 GiB)',
      '  run models: director may have asha serve files its command quantise writes, as qwen3.5-2b-q8_0 (4.2 GiB)',
    ]);
  });

  it("puts the lines in the pack's install summary, after its commands", async () => {
    const manifest = parseModuleManifest(pack(), 'module.json');
    const loaded = await loadRunModels(GRANT, PACK, DEFINITIONS);
    const summary = installSummary(manifest, { members: [], catalogue: [], runModels: loaded });
    const lines = summary.split('\n');
    const at = lines.indexOf(present(runModelsSummaryLines(loaded)[0], 'the first line'));
    expect(lines.slice(at, at + 2)).toEqual(runModelsSummaryLines(loaded));
    expect(lines.findIndex((l) => l.startsWith('  command model_training/inspect'))).toBeLessThan(at);
    expect(installSummary(manifest, { members: [], catalogue: [] })).not.toContain('run models:');
  });

  it("refuses another pack's member and a model member, naming runModels.member", async () => {
    expect(await refusal({ ...GRANT, member: 'producer' })).toEqual([
      'runModels.member',
      '"producer" is not a member of the pack\'s own team',
    ]);
    expect(await refusal({ ...GRANT, member: 'strategist' })).toEqual([
      'runModels.member',
      '"strategist" runs image "agent", which is not scripted: no model is given the run-model routes',
    ]);
  });

  it("refuses a member whose scripted image is the tree's, not the pack's own (R33: a scripted image of that pack)", async () => {
    expect(await refusal({ ...GRANT, member: 'borrower' })).toEqual([
      'runModels.member',
      '"borrower" runs image "video-generation-crew" of /tree/images/video-generation-crew, neither one of the pack\'s own images nor one whose image.json says "runModels": true',
    ]);
  });

  it('loads a member whose scripted tree image says "runModels": true (Answered 60: the director at images/)', async () => {
    expect(await loadRunModels({ ...GRANT, member: 'tree-director' }, PACK, DEFINITIONS)).toEqual({
      member: 'tree-director',
      commands: ['quantise'],
      bases: [
        { id: 'ministral-q8_0', peakGiB: 17.9 },
        { id: 'qwen3.5-2b-q8_0', peakGiB: 4.2 },
      ],
    });
  });

  it('refuses an image no root has, or two have, naming runModels.member; another failure is not a refusal', async () => {
    expect(await refusal({ ...GRANT, member: 'ghost' })).toEqual([
      'runModels.member',
      '"ghost" runs image "no-such-image": no image named "no-such-image" (no images/no-such-image/Dockerfile)',
    ]);
    expect(await refusal({ ...GRANT, member: 'twice' })).toEqual([
      'runModels.member',
      '"twice" runs image "twice": /tree/images/twice/Dockerfile: image "twice" is defined twice',
    ]);
    const broken = { ...PACK, team: { members: [{ name: 'director', recipe: { image: 'broken' } }] } };
    await expect(loadRunModels(GRANT, broken, DEFINITIONS)).rejects.toThrow(new Error('EACCES'));
  });

  it('refuses a base that is no chat entry, naming the base; a read failure is not a refusal', async () => {
    expect(await refusal({ ...GRANT, bases: ['ministral-q8_0', 'gone'] })).toEqual([
      'runModels.bases[1]',
      '"gone" is no chat entry of the pack or the tree: catalogue/gone.json: catalogue entry "gone" does not exist',
    ]);
    await expect(loadRunModels({ ...GRANT, bases: ['broken'] }, PACK, DEFINITIONS)).rejects.toThrow(new Error('EIO'));
  });
});
