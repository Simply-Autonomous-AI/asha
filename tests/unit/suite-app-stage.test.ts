// The stage suite's stub team (the web repository's plan stage-e2e.md, R12; step 3), without a daemon: the pack
// modules/suite_app_stage as the repo's own parser reads it, its job script run by the host's Python 3.14 with its
// sleep counted rather than waited, the member's turn (images/suite-app-stage/src/stage.ts) over fakes, every call
// compared whole and in order; the placement over modules/image_generation in a copy of the tree
// (tools/stage-e2e/place-stub.mts) is in the internal twin, tests/unit/suite-app-stage-tree.test.ts. The relay's
// integration test that runs the stub through a real daemon, tests/integration/cloud-relay-paths.test.ts, is internal
// too: the public export leaves it out with the pack (debt D355).

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentJobs, JobView } from '../../src/agent-sdk/jobs.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { lockLicencesProblem, parseLock } from '../../src/shared/python-lock.js';
import {
  JOB_WAIT_MS,
  STAGE_PICTURE,
  STAGE_PICTURE_FILE,
  STAGE_TEXT,
  STAGE_TEXT_FILE,
  packOf,
  stageTurn,
  type StageTurn,
} from '../../images/suite-app-stage/src/stage.js';
import { hostPython314 } from '../helpers/host-platform.js';
import { STAGE_PLACED_ID, STAGE_STUB_ID } from '../helpers/stage-stub.js';

const run = promisify(execFile);
const REPO = join(import.meta.dirname, '..', '..');
/**
 * The stub's id and the pack it stands in for, whose commands the member's turn is granted (tools/stage-e2e/place-stub.mts,
 * which the public export leaves out with the pack: its internal twin, suite-app-stage-tree.test.ts, places it and
 * asserts these ids equal its own).
 */
const STUB_ID = STAGE_STUB_ID;
const PLACED_ID = STAGE_PLACED_ID;
const PACK_DIR = join(REPO, 'modules', STUB_ID);
const JOB_PY = join(PACK_DIR, 'python', 'jobs', 'job.py');
const ID = '5c0ffee15ba5e000';
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const json = async (path: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** Every file under `dir`, relative to it, in code-unit order. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort(byCodeUnit);
}

/** The job's settings, both commands alike: no GPU, not resumable, the least room. */
const JOB = { gpu: false, resumable: false, diskGiB: 0, floorGiB: 1, peakGiB: 0.5 };

describe('modules/suite_app_stage: the pack (R12)', () => {
  it('parses as one job-only host environment with two jobs, ok and fail, and no app; its files map is exactly its files', async () => {
    const manifest = parseModuleManifest(await json(join(PACK_DIR, 'module.json')), 'module.json', STUB_ID);
    if (manifest.kind !== 'TeamPack') throw new Error(`${STUB_ID} is a ${manifest.kind}`);
    expect(manifest.python).toEqual([
      {
        id: 'jobs',
        mode: 'host',
        python: '3.14',
        lock: 'python/jobs/requirements.lock',
        licences: 'python/jobs/licences.json',
        job: { entry: 'python/jobs/job.py' },
      },
    ]);
    expect(manifest.commands.map((c) => [c.name, c.env, c.timeoutMs, c.job, c.arguments, c.required])).toEqual([
      ['ok', 'jobs', 60_000, JOB, {}, []],
      ['fail', 'jobs', 60_000, JOB, {}, []],
    ]);
    expect([manifest.app, manifest.hosts, manifest.secrets]).toEqual([undefined, [], []]);
    const onDisk = (await filesUnder(PACK_DIR)).filter((path) => path !== 'module.json');
    expect(Object.keys(manifest.files)).toEqual(onDisk);
    const hashes = await Promise.all(onDisk.map(async (path) => sha256(await readFile(join(PACK_DIR, path)))));
    expect(Object.values(manifest.files)).toEqual(hashes);
  });

  it('pins nothing: its lock holds no package and its licences none', async () => {
    const lock = await readFile(join(PACK_DIR, 'python', 'jobs', 'requirements.lock'), 'utf8');
    const licences: unknown = JSON.parse(await readFile(join(PACK_DIR, 'python', 'jobs', 'licences.json'), 'utf8'));
    expect([parseLock(lock), licences, lockLicencesProblem([], licences)]).toEqual([
      { distributions: [] },
      [],
      undefined,
    ]);
  });

  it('is one member, stage, on the test-only scripted image, granted ok and fail, naming no model (stage-e2e G3)', async () => {
    expect(await json(join(PACK_DIR, 'team.json'))).toMatchObject({
      id: STUB_ID,
      entry: 'stage',
      members: [{ name: 'stage', recipe: 'stage.json' }],
    });
    const recipe = await json(join(PACK_DIR, 'stage.json'));
    expect(recipe).toMatchObject({
      id: 'stage',
      image: 'suite-app-stage',
      tools: ['reply_with_files'],
      modules: ['suite_app_stage/ok', 'suite_app_stage/fail'],
    });
    expect(['model' in recipe, 'modelLadder' in recipe, 'embeddingModel' in recipe]).toEqual([false, false, false]);
    expect(await json(join(REPO, 'images', 'suite-app-stage', 'image.json'))).toEqual({ tools: [], scripted: true });
  });
});

/** Runs job.py as R17 runs it, in a fresh job folder, with time.sleep counted and not waited. */
async function runJob(
  command: 'ok' | 'fail',
): Promise<{ dir: string; code: number; stderr: string[]; sleeps: number[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-suite-app-stage-'));
  made.push(dir);
  const script = [
    'import importlib.util, json, sys',
    `spec = importlib.util.spec_from_file_location("job", ${JSON.stringify(JOB_PY)})`,
    'job = importlib.util.module_from_spec(spec); spec.loader.exec_module(job)',
    'sleeps = []',
    'job.time.sleep = sleeps.append',
    'code = job.main(sys.argv[1:])',
    'print(json.dumps({"code": code, "sleeps": sleeps}))',
  ].join('\n');
  const { stdout, stderr } = await run(
    hostPython314(),
    ['-I', '-B', '-c', script, '--job', ID, '--command', command, '--dir', dir, '--attempt', '1'],
    { timeout: 30_000 },
  );
  const { code, sleeps } = JSON.parse(stdout) as { code: number; sleeps: number[] };
  return { dir, code, stderr: stderr.trimEnd().split('\n'), sleeps };
}

const STEP_LINES = ['jobs server: step 1/3', 'jobs server: step 2/3', 'jobs server: step 3/3'];

describe("the pack's job (S10)", () => {
  it('ok counts three steps a second apart, writes out/result.json and exits 0', async () => {
    const job = await runJob('ok');
    expect([job.code, job.sleeps, job.stderr]).toEqual([0, [1, 1, 1], STEP_LINES]);
    expect(await readdir(join(job.dir, 'out'))).toEqual(['result.json']);
    expect(await readFile(join(job.dir, 'out', 'result.json'), 'utf8')).toBe(
      '{"attempt": 1, "command": "ok", "steps": 3}\n',
    );
  });

  it('fail counts the same three steps, says why, writes nothing and exits 1', async () => {
    const job = await runJob('fail');
    expect([job.code, job.sleeps, job.stderr]).toEqual([
      1,
      [1, 1, 1],
      [...STEP_LINES, `job ${ID}: fails on purpose after step 3`],
    ]);
    expect(await readdir(job.dir)).toEqual([]);
  });
});

/** A job's view as `wait` answers it at its end. */
function ended(id: string, command: string, state: JobView['state']): JobView {
  return {
    id,
    module: PLACED_ID,
    command,
    state,
    attempt: 1,
    progress: { step: 3, of: 3, at: '2026-12-05T06:00:03.000Z' },
    startedAt: '2026-12-05T06:00:00.000Z',
    endedAt: '2026-12-05T06:00:03.100Z',
    result: null,
    failure: null,
    outputs: null,
    discarded: false,
  };
}

/** A turn over fakes, recording every call in order. */
function fakeTurn(overrides: { start?: AgentJobs['start']; replyWithFiles?: StageTurn['replyWithFiles'] } = {}): {
  turn: StageTurn;
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  const turn: StageTurn = {
    pack: PLACED_ID,
    jobs: {
      start: (request) => {
        calls.push(['start', request]);
        return overrides.start === undefined
          ? Promise.resolve({ ok: true, job: request.command === 'ok' ? 'job-ok' : 'job-fail' })
          : overrides.start(request);
      },
      wait: (id, waitMs) => {
        calls.push(['wait', id, waitMs]);
        return Promise.resolve(ended(id, id === 'job-ok' ? 'ok' : 'fail', id === 'job-ok' ? 'succeeded' : 'failed'));
      },
    },
    writeFile: (name, bytes) => {
      calls.push(['write', name, sha256(bytes)]);
      return Promise.resolve();
    },
    reply: (text) => {
      calls.push(['reply', text]);
      return Promise.resolve();
    },
    replyWithFiles: (text, files) => {
      calls.push(['files', text, files]);
      return overrides.replyWithFiles === undefined
        ? Promise.resolve({ ok: true })
        : overrides.replyWithFiles(text, files);
    },
  };
  return { turn, calls };
}

const WRITES = [
  ['write', STAGE_TEXT_FILE, sha256(STAGE_TEXT)],
  ['write', STAGE_PICTURE_FILE, sha256(STAGE_PICTURE)],
];
const RETURNED = ['files', 'stage files', ['/channel/stage.txt', '/channel/stage.png']];

describe("the member's turn (S5, S6, S9, S10)", () => {
  it('writes its two files, streams five outputs naming the upload, returns the files, and replies how each job ended', async () => {
    const { turn, calls } = fakeTurn();
    await stageTurn(turn, [{ path: '/channel/upload-0123456789abcdef/in.txt', sha256: 'ab'.repeat(32) }]);
    expect(calls).toEqual([
      ...WRITES,
      ['reply', `stage 1 of 5; attached /channel/upload-0123456789abcdef/in.txt ${'ab'.repeat(32)}`],
      ['reply', 'stage 2 of 5'],
      ['reply', 'stage 3 of 5'],
      ['reply', 'stage 4 of 5'],
      ['reply', 'stage 5 of 5'],
      RETURNED,
      ['start', { module: PLACED_ID, command: 'ok', arguments: {} }],
      ['start', { module: PLACED_ID, command: 'fail', arguments: {} }],
      ['wait', 'job-ok', JOB_WAIT_MS],
      ['wait', 'job-fail', JOB_WAIT_MS],
      ['reply', 'jobs ok succeeded, fail failed'],
    ]);
    expect([JOB_WAIT_MS, STAGE_TEXT_FILE, STAGE_PICTURE_FILE, STAGE_PICTURE.subarray(1, 4).toString('latin1')]).toEqual(
      [60_000, 'stage.txt', 'stage.png', 'PNG'],
    );
  });

  it('without an upload, the first output is its place alone', async () => {
    const { turn, calls } = fakeTurn();
    await stageTurn(turn, []);
    expect(calls[2]).toEqual(['reply', 'stage 1 of 5']);
  });

  it('a refused reply with files ends the turn, saying why, before any job', async () => {
    const { turn, calls } = fakeTurn({ replyWithFiles: () => Promise.resolve({ ok: false, reason: 'file_refused' }) });
    await stageTurn(turn, []);
    expect(calls.slice(-2)).toEqual([RETURNED, ['reply', 'refused files file_refused']]);
  });

  it('a refused start ends the turn, saying why, with no wait', async () => {
    const { turn, calls } = fakeTurn({
      start: () => Promise.resolve({ ok: false, reason: 'module_forbidden', detail: 'not granted' }),
    });
    await stageTurn(turn, []);
    expect(calls.slice(-2)).toEqual([
      ['start', { module: PLACED_ID, command: 'ok', arguments: {} }],
      ['reply', 'refused start module_forbidden: not granted'],
    ]);
  });
});

describe('the pack a member was granted (packOf)', () => {
  it('reads it from the <pack>__ok tool, under either name', () => {
    expect([
      packOf([{ name: 'suite_app_stage__fail' }, { name: 'suite_app_stage__ok' }]),
      packOf([{ name: 'image_generation__ok' }]),
    ]).toEqual(['suite_app_stage', 'image_generation']);
  });

  it('throws, naming the tools, when none is <pack>__ok', () => {
    expect(() => packOf([{ name: 'image_generation__generate' }])).toThrow(
      new Error('no granted tool ends __ok: image_generation__generate'),
    );
    expect(() => packOf([])).toThrow(new Error('no granted tool ends __ok: none'));
  });
});
