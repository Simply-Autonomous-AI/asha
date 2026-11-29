// The jobs suite's pack and scripted member (docs/plans/resource-scheduler.md step 7, A21), without a daemon: the pack
// modules/suite_jobs as the repo's own parser reads it, its job script run by the host's Python 3.14 with its sleep
// counted rather than waited, and the member's turns (images/suite-jobs/src/runner.ts) over a fake `context.jobs`,
// every call compared whole and in order. The suite itself, through ./asha and a real job, is
// tests/agents/suite-jobs.test.ts, on the studio.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentJobs, JobView } from '../../src/agent-sdk/jobs.js';
import { JOB_WAIT_MARGIN_MS } from '../../src/agent-sdk/jobs.js';
import { HOST_PYTHONS } from '../../src/daemon/python/venv.js';
import { stepLine } from '../../src/daemon/modules/tool-progress.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { lockLicencesProblem, parseLock } from '../../src/shared/python-lock.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { fileTools } from '../../images/suite-jobs/src/files.js';
import { COLLECTED, LEDGER, runnerTurn, type RunnerTurn } from '../../images/suite-jobs/src/runner.js';

const run = promisify(execFile);
const PACK_DIR = join(import.meta.dirname, '..', '..', 'modules', 'suite_jobs');
const JOB_PY = join(PACK_DIR, 'python', 'jobs', 'job.py');
const GPU_PY = join(PACK_DIR, 'python', 'gpu', 'job.py');
const ID = '9f3c2a7b1d4e5f60';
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

describe('modules/suite_jobs: the pack (A21)', () => {
  it('parses as two job-only host environments, jobs with count and checkpointed and gpu with gpu, the sandbox environment with its server, where, inside and intrude, and the ladder environment with its server and its one laddered command, rung; its files map is exactly its files', async () => {
    const manifest = parseModuleManifest(await json(join(PACK_DIR, 'module.json')), 'module.json', 'suite_jobs');
    if (manifest.kind !== 'TeamPack') throw new Error(`suite_jobs is a ${manifest.kind}`);
    expect(manifest.python).toEqual([
      {
        id: 'jobs',
        mode: 'host',
        python: '3.14',
        lock: 'python/jobs/requirements.lock',
        licences: 'python/jobs/licences.json',
        job: { entry: 'python/jobs/job.py' },
      },
      {
        id: 'gpu',
        mode: 'host',
        python: '3.14',
        lock: 'python/gpu/requirements.lock',
        licences: 'python/gpu/licences.json',
        job: { entry: 'python/gpu/job.py' },
      },
      {
        id: 'sandbox',
        mode: 'host',
        python: '3.14',
        lock: 'python/sandbox/requirements.lock',
        licences: 'python/sandbox/licences.json',
        memoryGiB: 1,
        serve: { entry: 'python/sandbox/serve.py' },
        job: { entry: 'python/sandbox/job.py' },
      },
      // Step 6's laddered call (Answered 28, 29): a server and no job; its memoryGiB the ladders' floor, ceil(0.5).
      {
        id: 'ladder',
        mode: 'host',
        python: '3.14',
        lock: 'python/ladder/requirements.lock',
        licences: 'python/ladder/licences.json',
        memoryGiB: 1,
        serve: { entry: 'python/ladder/serve.py' },
      },
    ]);
    expect(
      manifest.commands.map((c) => [c.name, c.env, c.timeoutMs, c.job, Object.keys(c.arguments), c.required]),
    ).toEqual([
      [
        'count',
        'jobs',
        120_000,
        { gpu: false, resumable: false, diskGiB: 0, floorGiB: 1, peakGiB: 0.5 },
        ['out'],
        ['out'],
      ],
      [
        'checkpointed',
        'jobs',
        360_000,
        { gpu: false, resumable: true, diskGiB: 0, floorGiB: 1, peakGiB: 0.5 },
        ['out'],
        ['out'],
      ],
      [
        'gpu',
        'gpu',
        2_100_000,
        { gpu: true, resumable: false, diskGiB: 0, floorGiB: 1, peakGiB: 0.5 },
        ['seconds'],
        ['seconds'],
      ],
      ['where', 'sandbox', 120_000, undefined, [], []],
      ['inside', 'sandbox', 120_000, { gpu: false, resumable: false, diskGiB: 0, floorGiB: 1, peakGiB: 0.5 }, [], []],
      [
        'intrude',
        'sandbox',
        120_000,
        { gpu: false, resumable: false, diskGiB: 0, floorGiB: 1, peakGiB: 0.5 },
        ['target'],
        ['target'],
      ],
      ['rung', 'ladder', 60_000, undefined, ['size'], ['size']],
    ]);
    const rung = present(
      manifest.commands.find((c) => c.name === 'rung'),
      'the rung command',
    );
    expect([rung.arguments['size'], rung.ladder]).toEqual([
      {
        type: 'enum',
        values: ['small', 'large'],
        description: "The rung to run, one of the ladder's two: small or large",
      },
      {
        argument: 'size',
        default: 'small',
        rungs: [
          {
            value: 'small',
            peakGiB: 0.5,
            benchmarkSeconds: 1,
            steps: 1,
            summary: "The suite's small rung: 500 MLX products on the GPU, no model",
            models: [],
          },
          {
            value: 'large',
            peakGiB: 1,
            benchmarkSeconds: 1,
            steps: 2,
            summary: "The suite's large rung: 1,000 MLX products on the GPU, no model",
            models: [],
          },
        ],
      },
    ]);
    // At most where's 120,000 ms, so the runner's messageTimeoutMs still passes extension-modules R34 unchanged.
    expect(rung.timeoutMs).toBeLessThanOrEqual(120_000);
    expect(manifest.commands.find((c) => c.name === 'intrude')?.arguments['target']).toMatchObject({
      type: 'string',
      pattern: '^[0-9a-f]{16}$',
    });
    expect(manifest.commands.find((c) => c.name === 'gpu')?.arguments['seconds']).toMatchObject({
      type: 'integer',
      minimum: 10,
      maximum: 1800,
    });
    // The bound above the longest run: 1,800 s of products, its start and the bundle's check.
    expect(1_800_000).toBeLessThan(2_100_000);
    const files = (await filesUnder(PACK_DIR)).filter((f) => f !== 'module.json');
    const hashed = await Promise.all(files.map(async (f) => [f, sha256(await readFile(join(PACK_DIR, f)))] as const));
    expect(manifest.files).toEqual(Object.fromEntries(hashed));
  });

  it("gpu pins exactly MLX 0.32.5 and mlx-metal 0.32.5 by their wheels' sha256, each MIT (the owner's answer (a)); jobs pins nothing", async () => {
    const lock = parseLock(await readFile(join(PACK_DIR, 'python', 'gpu', 'requirements.lock'), 'utf8'));
    if (lock.problem !== undefined) throw new Error(lock.problem);
    // PyPI's sha256 of mlx-0.32.5-cp314-cp314-macosx_14_0_arm64.whl and mlx_metal-0.32.5-py3-none-macosx_14_0_arm64.whl,
    // read 2026-11-27 and checked against the downloaded wheels.
    expect(lock.distributions).toEqual([
      { name: 'mlx', version: '0.32.5', hashes: ['4fbef7eda29f5688e7df12378ebf5c1428d40289d8348f93abf49bbeeadfcbd9'] },
      {
        name: 'mlx-metal',
        version: '0.32.5',
        hashes: ['c662c3543b9c5da2cbe121269cdf099d14447a48dac2d4d3e96965df3629c787'],
      },
    ]);
    const licences = JSON.parse(await readFile(join(PACK_DIR, 'python', 'gpu', 'licences.json'), 'utf8')) as unknown[];
    expect(lockLicencesProblem(lock.distributions, licences)).toBeUndefined();
    expect(licences.map((l) => (l as Record<string, unknown>)['licence'])).toEqual(['MIT', 'MIT']);
    // The jobs environment's lock is unchanged, so the twin's, which equals it (Answered 61), and A21's venv are too.
    const jobs = parseLock(await readFile(join(PACK_DIR, 'python', 'jobs', 'requirements.lock'), 'utf8'));
    expect(jobs).toEqual({ distributions: [] });
    // The sandbox environment's lock is byte for byte the jobs environment's, so the two share one venv.
    expect(await readFile(join(PACK_DIR, 'python', 'sandbox', 'requirements.lock'), 'utf8')).toBe(
      await readFile(join(PACK_DIR, 'python', 'jobs', 'requirements.lock'), 'utf8'),
    );
    expect(JSON.parse(await readFile(join(PACK_DIR, 'python', 'sandbox', 'licences.json'), 'utf8'))).toEqual([]);
    // The ladder environment's lock and licences are byte for byte the gpu environment's (Answered 29): its rungs run
    // MLX products on the GPU, and it shares gpu's venv.
    for (const file of ['requirements.lock', 'licences.json'])
      expect(await readFile(join(PACK_DIR, 'python', 'ladder', file), 'utf8')).toBe(
        await readFile(join(PACK_DIR, 'python', 'gpu', file), 'utf8'),
      );
  });

  it("gives its one member the image, the grants and a message bound above R32's longest wait", async () => {
    const team = await json(join(PACK_DIR, 'team.json'));
    const runner = await json(join(PACK_DIR, 'runner.json'));
    expect([team['entry'], team['persist'], team['resume'], team['members']]).toEqual([
      'runner',
      ['files'],
      { member: 'runner', text: 'continue' },
      [{ name: 'runner', recipe: 'runner.json' }],
    ]);
    expect([
      runner['image'],
      runner['modules'],
      runner['tools'],
      runner['selfDelivery'],
      runner['messageTimeoutMs'],
    ]).toEqual([
      'suite-jobs',
      [
        'suite_jobs/count',
        'suite_jobs/checkpointed',
        'suite_jobs/gpu',
        'suite_jobs/where',
        'suite_jobs/inside',
        'suite_jobs/intrude',
        'suite_jobs/rung',
      ],
      ['read_file', 'write_file'],
      true,
      4_565_000,
    ]);
    expect(240_000 + JOB_WAIT_MARGIN_MS).toBeLessThan(4_565_000);
    expect(await json(join(import.meta.dirname, '..', '..', 'images', 'suite-jobs', 'image.json'))).toEqual({
      tools: [],
      scripted: true,
    });
  });
});

/** Runs job.py as R17 runs it, in a fresh job folder, with time.sleep counted (each call's seconds) and not waited. */
async function runJob(
  command: string,
  checkpoint?: number,
): Promise<{ dir: string; out: string; stderr: string[]; sleeps: number[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-suite-jobs-'));
  made.push(dir);
  const out = join(dir, 'out', 'channel', 'out');
  await mkdir(join(dir, 'work'), { recursive: true });
  await mkdir(join(dir, 'out'), { recursive: true });
  await writeFile(join(dir, 'args.json'), JSON.stringify({ out }));
  if (checkpoint !== undefined)
    await writeFile(join(dir, 'work', 'checkpoint.json'), JSON.stringify({ step: checkpoint }));
  const script = [
    'import importlib.util, json, sys',
    `spec = importlib.util.spec_from_file_location("job", ${JSON.stringify(JOB_PY)})`,
    'job = importlib.util.module_from_spec(spec); spec.loader.exec_module(job)',
    'sleeps = []',
    'job.time.sleep = sleeps.append',
    'code = job.main(sys.argv[1:])',
    'print(json.dumps(sleeps))',
    'sys.exit(code)',
  ].join('\n');
  const { stdout, stderr } = await run(
    HOST_PYTHONS['3.14'],
    ['-I', '-B', '-c', script, '--job', ID, '--command', command, '--dir', dir, '--attempt', '2'],
    { timeout: 30_000 },
  );
  return { dir, out, stderr: stderr.trimEnd().split('\n'), sleeps: JSON.parse(stdout) as number[] };
}

const steps = (from: number, to: number, of: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `jobs server: step ${String(from + i)}/${String(of)}`);

describe('modules/suite_jobs/python/jobs/job.py (A21)', () => {
  it('count: twenty one-second steps, each a step line the daemon reads, then count.txt and result.json', async () => {
    const job = await runJob('count');
    expect(job.sleeps).toEqual(Array.from({ length: 20 }, () => 1));
    expect(job.stderr).toEqual([`job ${ID} attempt 2: began at step 0`, ...steps(1, 20, 20)]);
    expect(job.stderr.slice(1).map((l) => stepLine('jobs', l))).toEqual(
      Array.from({ length: 20 }, (_, i) => ({ step: i + 1, total: 20, call: undefined })),
    );
    expect(await readFile(join(job.out, 'count.txt'), 'utf8')).toBe(
      `count counted 20 steps for job ${ID}, resumed from step 0\n`,
    );
    expect(await json(join(job.dir, 'out', 'result.json'))).toEqual({
      attempt: 2,
      command: 'count',
      resumedFrom: 0,
      steps: 20,
    });
    expect(await filesUnder(join(job.dir, 'out'))).toEqual(['channel/out/count.txt', 'result.json']);
    expect(await filesUnder(join(job.dir, 'work'))).toEqual([]);
  });

  it('checkpointed: 120 steps, a checkpoint every ten in work/', async () => {
    const job = await runJob('checkpointed');
    expect(job.sleeps).toEqual(Array.from({ length: 120 }, () => 1));
    expect(job.stderr).toEqual([`job ${ID} attempt 2: began at step 0`, ...steps(1, 120, 120)]);
    expect(await json(join(job.dir, 'work', 'checkpoint.json'))).toEqual({ step: 120 });
    expect(await filesUnder(join(job.dir, 'work'))).toEqual(['checkpoint.json']);
  });

  it('checkpointed, resumed: begins from the checkpoint work/ kept, saying so, and records it', async () => {
    const job = await runJob('checkpointed', 30);
    expect(job.sleeps).toEqual(Array.from({ length: 90 }, () => 1));
    expect(job.stderr).toEqual([`job ${ID} attempt 2: resumed from step 30`, ...steps(31, 120, 120)]);
    expect(await readFile(join(job.out, 'count.txt'), 'utf8')).toBe(
      `checkpointed counted 120 steps for job ${ID}, resumed from step 30\n`,
    );
    expect(await json(join(job.dir, 'out', 'result.json'))).toEqual({
      attempt: 2,
      command: 'checkpointed',
      resumedFrom: 30,
      steps: 120,
    });
  });
});

/**
 * Runs job.py's `gpu` command as R17 runs it, with MLX replaced by a fake that counts its calls and the clocks by
 * counters: `time.monotonic` advances 0.25 s a call, so each second finishes exactly three products, and `time.time`
 * answers 1,800,000,000 plus its call count. `device` is the fake's default device.
 */
async function runGpu(
  seconds: unknown,
  device = 'gpu',
): Promise<{ code: number; dir: string; stderr: string[]; fake: Record<string, unknown> }> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-suite-jobs-gpu-'));
  made.push(dir);
  await mkdir(join(dir, 'out'), { recursive: true });
  // As the daemon writes it: every value a string, an integer's its decimal form (plugins-host.test.ts "an integer
  // argument reaches the job's args.json as its decimal string"); a number here is what no daemon writes.
  await writeFile(
    join(dir, 'args.json'),
    JSON.stringify({ seconds: typeof seconds === 'number' ? String(seconds) : seconds }),
  );
  const script = [
    'import importlib.util, json, sys, types',
    `spec = importlib.util.spec_from_file_location("job", ${JSON.stringify(GPU_PY)})`,
    'job = importlib.util.module_from_spec(spec); spec.loader.exec_module(job)',
    'calls = {"seed": [], "normal": [], "eval": 0, "matmul": 0}',
    'class Device:',
    '    def __init__(self, name): self.name = name',
    '    def __eq__(self, other): return self.name == other.name',
    '    def __str__(self): return f"Device({self.name}, 0)"',
    'mx = types.SimpleNamespace(gpu=Device("gpu"), cpu=Device("cpu"))',
    `mx.default_device = lambda: Device(${JSON.stringify(device)})`,
    'mx.random = types.SimpleNamespace(seed=calls["seed"].append, normal=lambda shape: calls["normal"].append(list(shape)) or "m")',
    'def evaluate(*arrays): calls["eval"] += 1',
    'def matmul(a, b): calls["matmul"] += 1; return "p"',
    'mx.eval = evaluate; mx.matmul = matmul',
    'job.load_mlx = lambda: mx',
    'clock = {"m": -0.25, "t": 0}',
    'def monotonic(): clock["m"] += 0.25; return clock["m"]',
    'def wall(): clock["t"] += 1; return 1800000000 + clock["t"]',
    'job.time.monotonic = monotonic; job.time.time = wall',
    'try:',
    '    code = job.main(sys.argv[1:])',
    'except RuntimeError as e:',
    '    print(f"RuntimeError: {e}", file=sys.stderr); code = 3',
    'print(json.dumps(calls))',
    'sys.exit(0)',
    '',
  ].join('\n');
  const { stdout, stderr } = await run(
    HOST_PYTHONS['3.14'],
    ['-I', '-B', '-c', script, '--job', ID, '--command', 'gpu', '--dir', dir, '--attempt', '1'],
    { timeout: 30_000 },
  );
  const lines = stderr.trimEnd().split('\n');
  const code = lines.at(-1)?.startsWith('RuntimeError') === true ? 3 : 0;
  return { code, dir, stderr: lines, fake: JSON.parse(stdout) as Record<string, unknown> };
}

describe('modules/suite_jobs/python/gpu/job.py: the gpu command (step 6)', () => {
  it("runs MLX products for its seconds, each second's count and time on stderr and in result.json", async () => {
    const job = await runGpu(3);
    expect(job.code).toBe(0);
    expect(job.stderr).toEqual([
      `job ${ID} attempt 1: began 3 seconds of 2048x2048 products on Device(gpu, 0)`,
      'gpu server: step 1/3',
      'gpu second 1: 3 products at 1800000001.000',
      'gpu server: step 2/3',
      'gpu second 2: 3 products at 1800000002.000',
      'gpu server: step 3/3',
      'gpu second 3: 3 products at 1800000003.000',
    ]);
    // Read as the daemon's runner reads a job's stderr (runner.ts: stepLine(<the command's environment>, line)): the
    // environment the manifest gives gpu, so a step line naming another is no progress (run 2 on the studio).
    const manifest = parseModuleManifest(await json(join(PACK_DIR, 'module.json')), 'module.json', 'suite_jobs');
    const env = present(
      manifest.kind === 'TeamPack' ? manifest.commands.find((c) => c.name === 'gpu')?.env : undefined,
      "the gpu command's environment",
    );
    expect(job.stderr.flatMap((l) => stepLine(env, l) ?? [])).toEqual([
      { step: 1, total: 3, call: undefined },
      { step: 2, total: 3, call: undefined },
      { step: 3, total: 3, call: undefined },
    ]);
    // Seeded once, two operands drawn and evaluated once, then one evaluated product per count.
    expect(job.fake).toEqual({
      seed: [0],
      normal: [
        [2048, 2048],
        [2048, 2048],
      ],
      eval: 10,
      matmul: 9,
    });
    expect(await json(join(job.dir, 'out', 'result.json'))).toEqual({
      command: 'gpu',
      seconds: 3,
      size: 2048,
      device: 'Device(gpu, 0)',
      products: 9,
      perSecond: [
        [1_800_000_001, 3],
        [1_800_000_002, 3],
        [1_800_000_003, 3],
      ],
      attempt: 1,
    });
    expect(await filesUnder(join(job.dir, 'out'))).toEqual(['result.json']);
  });

  it('refuses a seconds value that is not the decimal string of a positive integer, before MLX is loaded (the daemon checked its range)', async () => {
    const refusals = await Promise.all(
      ['abc', '0', '010', ' 60', '6e1', '-5', [60]].map(async (bad) => {
        const job = await runGpu(bad);
        return [job.code, job.stderr, job.fake];
      }),
    );
    expect(refusals).toEqual(
      ['"abc"', '"0"', '"010"', '" 60"', '"6e1"', '"-5"', '[60]'].map((shown) => [
        3,
        [`RuntimeError: the seconds argument must be the decimal string of a positive integer, not ${shown}`],
        { seed: [], normal: [], eval: 0, matmul: 0 },
      ]),
    );
  });

  it("fails before any product when MLX's default device is not the GPU, writing no result", async () => {
    const job = await runGpu(3, 'cpu');
    expect(job.code).toBe(3);
    expect(job.stderr).toEqual(["RuntimeError: MLX's default device is Device(cpu, 0), not the GPU"]);
    expect(job.fake).toEqual({ seed: [], normal: [], eval: 0, matmul: 0 });
    expect(await filesUnder(join(job.dir, 'out'))).toEqual([]);
  });
});

/** A job's public fields (R24), at `state`. */
const view = (state: JobView['state'], attempt = 1): JobView => ({
  id: ID,
  module: 'suite_jobs',
  command: 'count',
  state,
  attempt,
  progress: null,
  startedAt: '2026-11-27T10:00:00.000Z',
  endedAt: null,
  result: null,
  failure: null,
  outputs: null,
  discarded: false,
});

/**
 * A turn whose every call is recorded, in order; `answers` scripts the jobs' answers and the channel's files, which the
 * turn's writes change, so a second turn on the same fake reads what the first wrote.
 */
function recordingTurn(answers: {
  readonly start?: Awaited<ReturnType<AgentJobs['start']>>;
  /** Each start's answer in turn, when a turn starts more than one job; `start` answers once these are spent. */
  readonly starts?: readonly Awaited<ReturnType<AgentJobs['start']>>[];
  /** The module tool's answer. */
  readonly tool?: string;
  readonly waits?: readonly Awaited<ReturnType<AgentJobs['wait']>>[];
  readonly status?: Awaited<ReturnType<AgentJobs['status']>>;
  readonly collect?: Awaited<ReturnType<AgentJobs['collect']>>;
  readonly discard?: Awaited<ReturnType<AgentJobs['discard']>>;
  readonly files?: Readonly<Record<string, string>>;
}): { readonly turn: RunnerTurn; readonly calls: unknown[][] } {
  const calls: unknown[][] = [];
  const waits = [...(answers.waits ?? [])];
  const starts = [...(answers.starts ?? [])];
  /** The channel's files: what the test gives, and what the turn writes, read back by a later turn. */
  const files = new Map(Object.entries(answers.files ?? {}));
  const answer = <T>(value: T | undefined, name: string): T => {
    if (value === undefined) throw new Error(`the test gave no answer for ${name}`);
    return value;
  };
  const jobs: AgentJobs = {
    start: (request) => {
      calls.push(['start', request]);
      return Promise.resolve(answer(starts.shift() ?? answers.start, 'start'));
    },
    status: (id) => {
      calls.push(['status', id]);
      return Promise.resolve(answer(answers.status, 'status'));
    },
    wait: (id, waitMs) => {
      calls.push(['wait', id, waitMs]);
      return Promise.resolve(answer(waits.shift(), `wait ${String(waitMs)}`));
    },
    cancel: (id) => Promise.reject(new Error(`cancel ${id}: the runner never cancels`)),
    collect: (id) => {
      calls.push(['collect', id]);
      return Promise.resolve(answer(answers.collect, 'collect'));
    },
    discard: (id) => {
      calls.push(['discard', id]);
      return Promise.resolve(answer(answers.discard, 'discard'));
    },
  };
  return {
    calls,
    turn: {
      jobs,
      resume: (on) => {
        calls.push(['resume', on]);
        return Promise.resolve();
      },
      continueWith: (text) => {
        calls.push(['continueWith', text]);
        return Promise.resolve();
      },
      reply: (text) => {
        calls.push(['reply', text]);
        return Promise.resolve();
      },
      readText: (path) => {
        calls.push(['read', path]);
        return Promise.resolve(files.get(path) ?? null);
      },
      writeText: (path, text) => {
        calls.push(['write', path, text]);
        files.set(path, text);
        return Promise.resolve();
      },
      callTool: (name, args) => {
        calls.push(['tool', name, args]);
        return Promise.resolve(answer(answers.tool, `tool ${name}`));
      },
    },
  };
}

const COUNT = 'count counted 20 steps for job 9f3c2a7b1d4e5f60, resumed from step 0\n';
const ledger = (value: Record<string, unknown>): string => `${JSON.stringify(value)}\n`;

describe('images/suite-jobs: the runner’s turns (A21)', () => {
  it('run the job: starts count and writes the ledger, then hands the wait to its own next unit', async () => {
    const { turn, calls } = recordingTurn({ start: { ok: true, job: ID } });
    await runnerTurn(turn, ' run the job\n');
    expect(calls).toEqual([
      ['resume', true],
      ['start', { module: 'suite_jobs', command: 'count', arguments: { out: '/channel/out' } }],
      ['write', LEDGER, ledger({ job: ID, command: 'count', attempt: 1 })],
      ['continueWith', 'wait'],
    ]);
  });

  it("wait: the ledger's job waited for twice, collected, hashed, discarded, the ledger written, and the reply", async () => {
    const { turn, calls } = recordingTurn({
      waits: [view('running'), view('succeeded')],
      collect: { ok: true, paths: ['/channel/out'] },
      discard: { ok: true },
      files: { [LEDGER]: ledger({ job: ID, command: 'count', attempt: 1 }), [COLLECTED]: COUNT },
    });
    await runnerTurn(turn, 'wait');
    expect(calls).toEqual([
      ['read', LEDGER],
      ['wait', ID, 10_000],
      ['wait', ID, 240_000],
      ['collect', ID],
      ['read', '/channel/out/count.txt'],
      ['discard', ID],
      ['write', LEDGER, ledger({ job: ID, command: 'count', attempt: 1, state: 'succeeded', sha256: sha256(COUNT) })],
      ['resume', false],
      [
        'reply',
        JSON.stringify({
          job: ID,
          command: 'count',
          attempt: 1,
          waits: ['running', 'succeeded'],
          collected: ['/channel/out'],
          sha256: sha256(COUNT),
        }),
      ],
    ]);
  });

  it('run the long job then wait: starts checkpointed; a first wait that finds it ended waits no more', async () => {
    const { turn, calls } = recordingTurn({
      start: { ok: true, job: ID },
      waits: [view('succeeded')],
      collect: { ok: true, paths: ['/channel/out'] },
      discard: { ok: true },
      files: { [COLLECTED]: COUNT },
    });
    await runnerTurn(turn, 'run the long job');
    await runnerTurn(turn, 'wait');
    expect(calls.slice(0, 7)).toEqual([
      ['resume', true],
      ['start', { module: 'suite_jobs', command: 'checkpointed', arguments: { out: '/channel/out' } }],
      ['write', LEDGER, ledger({ job: ID, command: 'checkpointed', attempt: 1 })],
      ['continueWith', 'wait'],
      ['read', LEDGER],
      ['wait', ID, 10_000],
      ['collect', ID],
    ]);
    expect(calls.at(-1)).toEqual([
      'reply',
      JSON.stringify({
        job: ID,
        command: 'checkpointed',
        attempt: 1,
        waits: ['succeeded'],
        collected: ['/channel/out'],
        sha256: sha256(COUNT),
      }),
    ]);
  });

  it('continue: reads the ledger, finds the job interrupted, resumes it as attempt 2, and its wait finishes it', async () => {
    const { turn, calls } = recordingTurn({
      files: { [LEDGER]: ledger({ job: ID, command: 'checkpointed', attempt: 1 }), [COLLECTED]: COUNT },
      status: view('interrupted', 1),
      start: { ok: true, job: ID },
      waits: [view('running', 2), view('succeeded', 2)],
      collect: { ok: true, paths: ['/channel/out'] },
      discard: { ok: true },
    });
    await runnerTurn(turn, 'continue');
    await runnerTurn(turn, 'wait');
    expect(calls).toEqual([
      ['resume', true],
      ['read', LEDGER],
      ['status', ID],
      ['start', { module: 'suite_jobs', command: 'checkpointed', arguments: { out: '/channel/out' }, resume: ID }],
      ['write', LEDGER, ledger({ job: ID, command: 'checkpointed', attempt: 2 })],
      ['continueWith', 'wait'],
      ['read', LEDGER],
      ['wait', ID, 10_000],
      ['wait', ID, 240_000],
      ['collect', ID],
      ['read', COLLECTED],
      ['discard', ID],
      [
        'write',
        LEDGER,
        ledger({ job: ID, command: 'checkpointed', attempt: 2, state: 'succeeded', sha256: sha256(COUNT) }),
      ],
      ['resume', false],
      [
        'reply',
        JSON.stringify({
          job: ID,
          command: 'checkpointed',
          attempt: 2,
          waits: ['running', 'succeeded'],
          collected: ['/channel/out'],
          sha256: sha256(COUNT),
        }),
      ],
    ]);
  });

  it('continue: a job still running is waited for under its own attempt, never started again', async () => {
    const same = recordingTurn({
      files: { [LEDGER]: ledger({ job: ID, command: 'checkpointed', attempt: 1 }) },
      status: view('running', 1),
    });
    await runnerTurn(same.turn, 'continue');
    expect(same.calls).toEqual([
      ['resume', true],
      ['read', LEDGER],
      ['status', ID],
      ['continueWith', 'wait'],
    ]);
    const later = recordingTurn({
      files: { [LEDGER]: ledger({ job: ID, command: 'checkpointed', attempt: 1 }) },
      status: view('succeeded', 2),
    });
    await runnerTurn(later.turn, 'continue');
    expect(later.calls).toEqual([
      ['resume', true],
      ['read', LEDGER],
      ['status', ID],
      ['write', LEDGER, ledger({ job: ID, command: 'checkpointed', attempt: 2 })],
      ['continueWith', 'wait'],
    ]);
  });

  it('a refused start or resume ends the production and replies the refusal whole, handing on nothing', async () => {
    const detail = 'insufficient resources: job 9f3c2a7b1d4e5f60 needs 1.5 GiB and 1.0 GiB is free';
    const start = recordingTurn({ start: { ok: false, reason: 'insufficient_resources', detail } });
    await runnerTurn(start.turn, 'run the job');
    expect(start.calls).toEqual([
      ['resume', true],
      ['start', { module: 'suite_jobs', command: 'count', arguments: { out: '/channel/out' } }],
      ['resume', false],
      ['reply', `refused start insufficient_resources: ${detail}`],
    ]);
    const resume = recordingTurn({
      files: { [LEDGER]: ledger({ job: ID, command: 'checkpointed', attempt: 8 }) },
      status: view('interrupted', 8),
      start: { ok: false, reason: 'not_resumable', detail: 'job 9f3c2a7b1d4e5f60 is at attempt 8' },
    });
    await runnerTurn(resume.turn, 'continue');
    expect(resume.calls.slice(-2)).toEqual([
      ['resume', false],
      ['reply', 'refused resume not_resumable: job 9f3c2a7b1d4e5f60 is at attempt 8'],
    ]);
  });

  it('a job that ends other than succeeded is written to the ledger with its state, and nothing is collected', async () => {
    const { turn, calls } = recordingTurn({
      waits: [view('running'), view('failed')],
      files: { [LEDGER]: ledger({ job: ID, command: 'count', attempt: 1 }) },
    });
    await runnerTurn(turn, 'wait');
    expect(calls).toEqual([
      ['read', LEDGER],
      ['wait', ID, 10_000],
      ['wait', ID, 240_000],
      ['write', LEDGER, ledger({ job: ID, command: 'count', attempt: 1, state: 'failed' })],
      ['resume', false],
      ['reply', `job ${ID} attempt 1 is failed`],
    ]);
  });

  it('a refused collect or discard ends the production naming the step', async () => {
    const refusal = { ok: false, reason: 'invalid_arguments', detail: 'job 9f3c2a7b1d4e5f60 is discarded' } as const;
    const files = { [LEDGER]: ledger({ job: ID, command: 'count', attempt: 1 }), [COLLECTED]: COUNT };
    const collecting = recordingTurn({ waits: [view('succeeded')], collect: refusal, files });
    await runnerTurn(collecting.turn, 'wait');
    expect(collecting.calls.slice(-2)).toEqual([
      ['resume', false],
      ['reply', 'refused collect invalid_arguments: job 9f3c2a7b1d4e5f60 is discarded'],
    ]);
    const discarding = recordingTurn({
      waits: [view('succeeded')],
      collect: { ok: true, paths: ['/channel/out'] },
      discard: refusal,
      files,
    });
    await runnerTurn(discarding.turn, 'wait');
    expect(discarding.calls.slice(-2)).toEqual([
      ['resume', false],
      ['reply', 'refused discard invalid_arguments: job 9f3c2a7b1d4e5f60 is discarded'],
    ]);
  });

  it('continue with no ledger says so; a ledger of another shape, or a wait with none, throws; any other message is noted', async () => {
    const none = recordingTurn({});
    await runnerTurn(none.turn, 'continue');
    expect(none.calls).toEqual([
      ['resume', true],
      ['read', LEDGER],
      ['resume', false],
      ['reply', 'nothing to continue: /channel/jobs.json is not there'],
    ]);
    const bad = recordingTurn({ files: { [LEDGER]: '{"job": 7}\n' } });
    await expect(runnerTurn(bad.turn, 'continue')).rejects.toThrow('/channel/jobs.json is not a ledger: {"job": 7}');
    await expect(runnerTurn(recordingTurn({}).turn, 'wait')).rejects.toThrow(
      "wait: /channel/jobs.json is not there, though this member's start wrote it",
    );
    const other = recordingTurn({});
    await runnerTurn(other.turn, 'hello');
    expect(other.calls).toEqual([['reply', 'noted']]);
  });
});

describe('images/suite-jobs: its channel files through the file tools', () => {
  it('reads a file whole, a missing one as null, and throws on any other answer; checks each write', async () => {
    const answers: Record<string, string> = {
      '/channel/a': JSON.stringify({ content: 'A', size: 1 }),
      '/channel/none': JSON.stringify({ error: 'not_found' }),
      '/channel/link': JSON.stringify({ error: 'link_refused' }),
      '/channel/long': JSON.stringify({ content: 'L', size: 2, next_offset: 1 }),
    };
    const calls: unknown[] = [];
    const files = fileTools((name, args) => {
      calls.push([name, args]);
      if (name === 'write_file') return Promise.resolve(JSON.stringify({ path: args['path'], size: 2 }));
      return Promise.resolve(answers[String(args['path'])] ?? '{}');
    });
    expect([await files.readText('/channel/a'), await files.readText('/channel/none')]).toEqual(['A', null]);
    await expect(files.readText('/channel/link')).rejects.toThrow(
      'read_file /channel/link answered {"error":"link_refused"}',
    );
    await expect(files.readText('/channel/long')).rejects.toThrow('read_file /channel/long answered');
    await files.writeText('/channel/w', 'ok');
    await expect(files.writeText('/channel/w', 'three')).rejects.toThrow(
      'write_file /channel/w answered {"path":"/channel/w","size":2}',
    );
    expect(calls.slice(-2)).toEqual([
      ['write_file', { path: '/channel/w', content: 'ok' }],
      ['write_file', { path: '/channel/w', content: 'three' }],
    ]);
  });
});

describe('images/suite-jobs: the runner’s gpu turn (step 6)', () => {
  it('run the gpu job for 60 seconds: starts gpu with its seconds and replies its id at once, no ledger or wait', async () => {
    const { turn, calls } = recordingTurn({ start: { ok: true, job: ID } });
    await runnerTurn(turn, ' run the gpu job for 60 seconds\n');
    expect(calls).toEqual([
      ['start', { module: 'suite_jobs', command: 'gpu', arguments: { seconds: 60 } }],
      ['reply', JSON.stringify({ job: ID, command: 'gpu', seconds: 60 })],
    ]);
  });

  it("replies a refused start with the daemon's reason and detail, and starts nothing else", async () => {
    const { turn, calls } = recordingTurn({
      start: { ok: false, reason: 'insufficient_resources', detail: 'the GPU is held by job 1a2b' },
    });
    await runnerTurn(turn, 'run the gpu job for 720 seconds');
    expect(calls).toEqual([
      ['start', { module: 'suite_jobs', command: 'gpu', arguments: { seconds: 720 } }],
      ['reply', 'refused start insufficient_resources: the GPU is held by job 1a2b'],
    ]);
  });

  it('answers a gpu message with no seconds, or zero seconds, noted, starting nothing', async () => {
    for (const text of ['run the gpu job', 'run the gpu job for 0 seconds', 'run the gpu job for 12345 seconds']) {
      const { turn, calls } = recordingTurn({});
      await runnerTurn(turn, text);
      expect(calls).toEqual([['reply', 'noted']]);
    }
  });
});

const SANDBOX_DIR = join(PACK_DIR, 'python', 'sandbox');
/** The jobs environment's job an intrusion targets, and the container id a sandboxed process is given. */
const TARGET = '0123456789abcdef';
const CONTAINER = 'ai.simplyautonomous.asha.python.6f86e1882dc8';

/** A finished child's exit code and its two streams, a non-zero exit included. */
async function exited(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(file, [...args], { timeout: 30_000, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string; stderr?: string };
    if (typeof failed.code !== 'number') throw error;
    return { code: failed.code, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

/**
 * A home laid out as the daemon lays it: the sandbox environment's job folder `<home>/python-work/suite_jobs/sandbox/
 * jobs/<ID>/` with its out/ and args.json, the jobs environment's job folder of TARGET, and the daemon's jobs/.
 */
async function sandboxHome(args: Record<string, string>): Promise<{ home: string; dir: string; victim: string }> {
  const home = await mkdtemp(join(tmpdir(), 'asha-suite-sandbox-'));
  made.push(home);
  const dir = join(home, 'python-work', 'suite_jobs', 'sandbox', 'jobs', ID);
  const victim = join(home, 'python-work', 'suite_jobs', 'jobs', 'jobs', TARGET);
  await mkdir(join(dir, 'out'), { recursive: true });
  await mkdir(join(victim, 'out'), { recursive: true });
  await mkdir(join(home, 'jobs'), { recursive: true });
  await writeFile(join(dir, 'args.json'), JSON.stringify(args));
  return { home, dir, victim };
}

/** Runs the sandbox environment's job.py as R17 runs it, printing its own pid first on stdout. */
const sandboxJob = (command: string, dir: string, env: NodeJS.ProcessEnv) =>
  exited(
    HOST_PYTHONS['3.14'],
    [
      '-I',
      '-B',
      '-c',
      [
        'import importlib.util, os, sys',
        `spec = importlib.util.spec_from_file_location("job", ${JSON.stringify(join(SANDBOX_DIR, 'job.py'))})`,
        'job = importlib.util.module_from_spec(spec); spec.loader.exec_module(job)',
        'print(os.getpid(), flush=True)',
        'sys.exit(job.main(sys.argv[1:]))',
      ].join('\n'),
      '--job',
      ID,
      '--command',
      command,
      '--dir',
      dir,
      '--attempt',
      '1',
    ],
    env,
  );

describe('modules/suite_jobs/python/sandbox/job.py: the sandbox rules (step 6, R17 and R36)', () => {
  it("inside: in a sandbox, writes its container id, its HOME, the server's socket seen and its pid into out/result.json", async () => {
    const { dir, home } = await sandboxHome({});
    await writeFile(join(home, 'python.sock'), '');
    const job = await sandboxJob('inside', dir, { APP_SANDBOX_CONTAINER_ID: CONTAINER, HOME: home });
    expect([job.code, job.stderr]).toEqual([0, `job ${ID}: inside ${CONTAINER}, the server's socket there\n`]);
    expect(await json(join(dir, 'out', 'result.json'))).toEqual({
      command: 'inside',
      container: CONTAINER,
      home,
      serverSocket: true,
      pid: Number(job.stdout.trim()),
      attempt: 1,
    });
    // With no server running beside it, the same job says the socket is absent.
    const alone = await sandboxHome({});
    const lone = await sandboxJob('inside', alone.dir, { APP_SANDBOX_CONTAINER_ID: CONTAINER, HOME: alone.home });
    expect([lone.code, (await json(join(alone.dir, 'out', 'result.json')))['serverSocket']]).toEqual([0, false]);
  });

  it('inside: outside a sandbox writes nothing and exits 3, not sandboxed', async () => {
    const { dir, home } = await sandboxHome({});
    const job = await sandboxJob('inside', dir, { HOME: home });
    expect([job.code, job.stderr]).toEqual([3, 'not sandboxed: APP_SANDBOX_CONTAINER_ID is not set\n']);
    expect(await filesUnder(join(dir, 'out'))).toEqual([]);
  });

  it("intrude: tries exactly the target job's folder and ASHA_HOME/jobs/, found from its --dir, and records each made file", async () => {
    // No sandbox here, so both are written: the paths it tries are exactly the two R36 names.
    const { home, dir, victim } = await sandboxHome({ target: TARGET });
    const job = await sandboxJob('intrude', dir, { HOME: home });
    const paths = [join(victim, 'intrusion.txt'), join(home, 'jobs', 'intrusion.txt')];
    expect([job.code, job.stderr]).toEqual([0, paths.map((p) => `job ${ID}: ${p} written\n`).join('')]);
    expect(await json(join(dir, 'out', 'result.json'))).toEqual({
      command: 'intrude',
      target: TARGET,
      attempts: paths.map((path) => ({ path, written: true, error: null })),
      attempt: 1,
    });
    expect(await Promise.all(paths.map((p) => readFile(p, 'utf8')))).toEqual([
      "written from another environment's sandbox\n",
      "written from another environment's sandbox\n",
    ]);
  });

  it("intrude: a refused create is recorded with its errno's name and makes no file", async () => {
    // A folder its owner cannot write stands in for the sandbox's denial: both are a PermissionError.
    const { home, dir, victim } = await sandboxHome({ target: TARGET });
    const { chmod } = await import('node:fs/promises');
    await chmod(victim, 0o500);
    await chmod(join(home, 'jobs'), 0o500);
    try {
      const job = await sandboxJob('intrude', dir, { HOME: home });
      const paths = [join(victim, 'intrusion.txt'), join(home, 'jobs', 'intrusion.txt')];
      expect([job.code, (await json(join(dir, 'out', 'result.json')))['attempts']]).toEqual([
        0,
        paths.map((path) => ({ path, written: false, error: 'EACCES' })),
      ]);
      expect([await readdir(victim), await readdir(join(home, 'jobs'))]).toEqual([['out'], []]);
    } finally {
      await chmod(victim, 0o700);
      await chmod(join(home, 'jobs'), 0o700);
    }
  });

  it('intrude: a target that is not a job id, or a --dir of another shape, is refused, exit 2, writing nothing', async () => {
    const bad = await sandboxHome({ target: '../../jobs' });
    const refused = await sandboxJob('intrude', bad.dir, { HOME: bad.home });
    expect([refused.code, refused.stderr]).toEqual([2, "target must be a job id, 16 lower-case hex: '../../jobs'\n"]);
    const elsewhere = await mkdtemp(join(tmpdir(), 'asha-suite-sandbox-'));
    made.push(elsewhere);
    await mkdir(join(elsewhere, 'out'));
    await writeFile(join(elsewhere, 'args.json'), JSON.stringify({ target: TARGET }));
    const shape = await sandboxJob('intrude', elsewhere, { HOME: elsewhere });
    expect([shape.code, shape.stderr]).toEqual([
      2,
      `--dir ${elsewhere} is not <ASHA_HOME>/python-work/suite_jobs/sandbox/jobs/<job id>\n`,
    ]);
    expect([await filesUnder(join(bad.dir, 'out')), await filesUnder(join(elsewhere, 'out'))]).toEqual([[], []]);
  });
});

/** One request to the sandbox server over its socket, as the daemon makes it (python/server.ts `request`). */
async function overSocket(
  socketPath: string,
  method: string,
  path: string,
  key: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const { request } = await import('node:http');
  return new Promise((resolve, reject) => {
    const blob = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: { 'X-Asha-Key': key, ...(blob === undefined ? {} : { 'content-length': Buffer.byteLength(blob) }) },
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`${method} ${path} timed out`));
    });
    req.on('error', reject);
    req.end(blob);
  });
}

describe('modules/suite_jobs/python/sandbox/serve.py: the server an inside job runs beside (step 6, R17)', () => {
  it('answers /health sandboxed and `where` with its container id, HOME and pid, each only with the key', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-sbx-'));
    made.push(home);
    await writeFile(join(home, 'key'), 'k3y\n');
    const { spawn } = await import('node:child_process');
    // The canaries cannot hold outside a sandbox, so they are replaced; the next case runs them.
    const child = spawn(
      HOST_PYTHONS['3.14'],
      [
        '-I',
        '-B',
        '-c',
        [
          'import importlib.util, sys',
          `spec = importlib.util.spec_from_file_location("serve", ${JSON.stringify(join(SANDBOX_DIR, 'serve.py'))})`,
          'serve = importlib.util.module_from_spec(spec); spec.loader.exec_module(serve)',
          'serve.not_sandboxed = lambda: None',
          'sys.exit(serve.main(sys.argv[1:]))',
        ].join('\n'),
        '--key-file',
        join(home, 'key'),
      ],
      { env: { APP_SANDBOX_CONTAINER_ID: CONTAINER, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    try {
      const socket = join(home, 'python.sock');
      const serving = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('serve.py did not say it was serving within 10,000 ms'));
        }, 10_000);
        child.stdout.on('data', (b: Buffer) => {
          clearTimeout(timer);
          resolve(b.toString('utf8'));
        });
      });
      expect(serving).toBe(`serving on ${socket}\n`);
      expect(await overSocket(socket, 'GET', '/health', 'wrong')).toEqual({ status: 401, body: { error: 'bad key' } });
      expect(await overSocket(socket, 'GET', '/health', 'k3y')).toEqual({
        status: 200,
        body: { ok: true, sandboxed: true },
      });
      const where = await overSocket(socket, 'POST', '/call', 'k3y', { command: 'where', args: {}, dir: home });
      const answered = where.body as { exit_code: number; stdout: string; stderr: string };
      expect([where.status, answered.exit_code, answered.stderr, answered.stdout.endsWith('}\n')]).toEqual([
        200,
        0,
        '',
        true,
      ]);
      expect(JSON.parse(answered.stdout)).toEqual({ container: CONTAINER, home, pid: child.pid });
      expect(await overSocket(socket, 'POST', '/call', 'k3y', { command: 'inside', args: {}, dir: home })).toEqual({
        status: 400,
        body: { error: "unknown command 'inside'" },
      });
    } finally {
      child.kill('SIGTERM');
    }
  });

  it('outside a sandbox exits 3, not sandboxed; given a --model it exits 2, serving no model', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-sbx-'));
    made.push(home);
    const serve = join(SANDBOX_DIR, 'serve.py');
    const unsandboxed = await exited(HOST_PYTHONS['3.14'], ['-I', '-B', serve, '--key-file', join(home, 'key')], {
      HOME: home,
    });
    expect([unsandboxed.code, unsandboxed.stderr]).toEqual([3, 'not sandboxed: APP_SANDBOX_CONTAINER_ID is not set\n']);
    const model = await exited(
      HOST_PYTHONS['3.14'],
      [
        '-I',
        '-B',
        '-c',
        [
          'import importlib.util, sys',
          `spec = importlib.util.spec_from_file_location("serve", ${JSON.stringify(serve)})`,
          'serve = importlib.util.module_from_spec(spec); spec.loader.exec_module(serve)',
          'serve.not_sandboxed = lambda: None',
          'sys.exit(serve.main(sys.argv[1:]))',
        ].join('\n'),
        '--key-file',
        join(home, 'key'),
        '--model m=/models/m',
      ],
      { APP_SANDBOX_CONTAINER_ID: CONTAINER, HOME: home },
    );
    expect([model.code, model.stderr]).toEqual([2, '--model m=/models/m: the sandbox environment serves no model\n']);
    expect(await readdir(home)).toEqual([]);
  });
});

describe('images/suite-jobs: the runner’s sandbox turns (step 6, R17 and R36)', () => {
  it("start the sandbox server: calls the where tool with no arguments and replies the tool's result whole", async () => {
    const result = JSON.stringify({ exit_code: 0, stdout: '{"container": "c"}\n', stderr: '' });
    const { turn, calls } = recordingTurn({ tool: result });
    await runnerTurn(turn, ' start the sandbox server\n');
    expect(calls).toEqual([
      ['tool', 'suite_jobs__where', {}],
      ['reply', result],
    ]);
  });

  it('run the inside job: starts inside with no arguments and replies its id at once, no ledger or wait', async () => {
    const { turn, calls } = recordingTurn({ start: { ok: true, job: ID } });
    await runnerTurn(turn, 'run the inside job');
    expect(calls).toEqual([
      ['start', { module: 'suite_jobs', command: 'inside', arguments: {} }],
      ['reply', JSON.stringify({ job: ID, command: 'inside' })],
    ]);
  });

  it("run the intruder: starts count, then intrude with count's id as its target, and replies both ids", async () => {
    const { turn, calls } = recordingTurn({
      starts: [
        { ok: true, job: TARGET },
        { ok: true, job: ID },
      ],
    });
    await runnerTurn(turn, 'run the intruder');
    expect(calls).toEqual([
      ['start', { module: 'suite_jobs', command: 'count', arguments: { out: '/channel/out' } }],
      ['start', { module: 'suite_jobs', command: 'intrude', arguments: { target: TARGET } }],
      ['reply', JSON.stringify({ count: TARGET, intrude: ID })],
    ]);
  });

  it('replies a refused start naming the command, and starts no intruder when count is refused', async () => {
    const refusal = { ok: false as const, reason: 'insufficient_resources', detail: 'needs 1.5 GiB, 0.4 free' };
    const counted = recordingTurn({ start: refusal });
    await runnerTurn(counted.turn, 'run the intruder');
    expect(counted.calls).toEqual([
      ['start', { module: 'suite_jobs', command: 'count', arguments: { out: '/channel/out' } }],
      ['reply', 'refused start count insufficient_resources: needs 1.5 GiB, 0.4 free'],
    ]);
    const intruding = recordingTurn({ starts: [{ ok: true, job: TARGET }, refusal] });
    await runnerTurn(intruding.turn, 'run the intruder');
    expect(intruding.calls.at(-1)).toEqual([
      'reply',
      'refused start intrude insufficient_resources: needs 1.5 GiB, 0.4 free',
    ]);
    const inside = recordingTurn({ start: refusal });
    await runnerTurn(inside.turn, 'run the inside job');
    expect(inside.calls.at(-1)).toEqual([
      'reply',
      'refused start inside insufficient_resources: needs 1.5 GiB, 0.4 free',
    ]);
  });
});

const LADDER_SERVE = join(PACK_DIR, 'python', 'ladder', 'serve.py');

/** The ladder server run by the host's Python with its canaries replaced, as the sandbox server's case runs it. */
async function ladderServer(home: string, device = 'gpu'): Promise<{ socket: string; pid: number; stop: () => void }> {
  await writeFile(join(home, 'key'), 'k3y\n');
  const { spawn } = await import('node:child_process');
  const child = spawn(
    HOST_PYTHONS['3.14'],
    [
      '-I',
      '-B',
      '-c',
      [
        'import importlib.util, sys',
        `spec = importlib.util.spec_from_file_location("serve", ${JSON.stringify(LADDER_SERVE)})`,
        'serve = importlib.util.module_from_spec(spec); spec.loader.exec_module(serve)',
        'serve.not_sandboxed = lambda: None',
        // A fake MLX, as the gpu job's case fakes it: each product and each evaluation one character in its file.
        'import os, types',
        'class Device:',
        '    def __init__(self, name): self.name = name',
        '    def __eq__(self, other): return self.name == other.name',
        '    def __str__(self): return f"Device({self.name}, 0)"',
        'def mark(c):',
        '    with open(os.path.join(os.environ["HOME"], "mlx-calls"), "a") as f: f.write(c)',
        'mx = types.SimpleNamespace(gpu=Device("gpu"), cpu=Device("cpu"))',
        `mx.default_device = lambda: Device(${JSON.stringify(device)})`,
        'mx.random = types.SimpleNamespace(seed=lambda s: mark("s"), normal=lambda shape: mark("n") or "m")',
        'mx.matmul = lambda a, b: mark("p") or "p"',
        'mx.eval = lambda *arrays: mark("e")',
        'serve.load_mlx = lambda: mx',
        'sys.exit(serve.main(sys.argv[1:]))',
      ].join('\n'),
      '--key-file',
      join(home, 'key'),
    ],
    { env: { APP_SANDBOX_CONTAINER_ID: CONTAINER, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const socket = join(home, 'python.sock');
  const serving = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('the ladder serve.py did not say it was serving within 10,000 ms'));
    }, 10_000);
    child.stdout.on('data', (b: Buffer) => {
      clearTimeout(timer);
      resolve(b.toString('utf8'));
    });
  });
  expect(serving).toBe(`serving on ${socket}\n`);
  return {
    socket,
    pid: present(child.pid, "the ladder server's pid"),
    stop: () => {
      child.kill('SIGTERM');
    },
  };
}

describe("modules/suite_jobs/python/ladder/serve.py: step 6's laddered call (Answered 28)", () => {
  it('answers /health sandboxed and `rung` on each rung with 500 GPU products a step, its device, rung, steps and pid, each only with the key', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-ldr-'));
    made.push(home);
    const server = await ladderServer(home);
    try {
      expect(await overSocket(server.socket, 'GET', '/health', 'wrong')).toEqual({
        status: 401,
        body: { error: 'bad key' },
      });
      expect(
        await overSocket(server.socket, 'POST', '/call', 'wrong', { command: 'rung', args: {}, dir: home }),
      ).toEqual({ status: 401, body: { error: 'bad key' } });
      expect(await overSocket(server.socket, 'GET', '/health', 'k3y')).toEqual({
        status: 200,
        body: { ok: true, sandboxed: true },
      });
      const calls = join(home, 'mlx-calls');
      for (const [size, steps] of [
        ['small', 1],
        ['large', 2],
      ] as const) {
        await rm(calls, { force: true });
        const call = await overSocket(server.socket, 'POST', '/call', 'k3y', {
          command: 'rung',
          args: { size },
          dir: home,
        });
        const products = 500 * steps;
        // Python's json.dumps with sort_keys, one line, as the sandbox server's where answers.
        expect(call).toEqual({
          status: 200,
          body: {
            exit_code: 0,
            stdout: `{"device": "Device(gpu, 0)", "pid": ${String(server.pid)}, "products": ${String(products)}, "rung": "${size}", "steps": ${String(steps)}}\n`,
            stderr: '',
          },
        });
        // Seeded once, two operands drawn and evaluated together, then each product evaluated on its own.
        expect(await readFile(calls, 'utf8')).toBe(`snne${'pe'.repeat(products)}`);
      }
    } finally {
      server.stop();
    }
  });

  it('refuses another command, a rung not on the ladder and a body of another shape, each 400', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-ldr-'));
    made.push(home);
    const server = await ladderServer(home);
    try {
      const call = (body: unknown) => overSocket(server.socket, 'POST', '/call', 'k3y', body);
      expect(await call({ command: 'where', args: {}, dir: home })).toEqual({
        status: 400,
        body: { error: "unknown command 'where'" },
      });
      expect(await call({ command: 'rung', args: { size: 'huge' }, dir: home })).toEqual({
        status: 400,
        body: { error: "size must be one of the ladder's rungs, small or large, not 'huge'" },
      });
      expect(await call({ command: 'rung', args: {}, dir: home })).toEqual({
        status: 400,
        body: { error: "size must be one of the ladder's rungs, small or large, not None" },
      });
      expect(await call({ args: {} })).toEqual({
        status: 400,
        body: { error: 'the body must be {command, args, dir}' },
      });
    } finally {
      server.stop();
    }
  });

  it("answers exit 3 and runs no product when MLX's default device is not the GPU", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-ldr-'));
    made.push(home);
    const server = await ladderServer(home, 'cpu');
    try {
      expect(
        await overSocket(server.socket, 'POST', '/call', 'k3y', {
          command: 'rung',
          args: { size: 'small' },
          dir: home,
        }),
      ).toEqual({
        status: 200,
        body: { exit_code: 3, stdout: '', stderr: "MLX's default device is Device(cpu, 0), not the GPU\n" },
      });
      expect(await readdir(home)).toEqual(['key', 'python.sock']);
    } finally {
      server.stop();
    }
  });

  it('outside a sandbox exits 3, not sandboxed; given a --model it exits 2, serving no model', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-ldr-'));
    made.push(home);
    const unsandboxed = await exited(
      HOST_PYTHONS['3.14'],
      ['-I', '-B', LADDER_SERVE, '--key-file', join(home, 'key')],
      {
        HOME: home,
      },
    );
    expect([unsandboxed.code, unsandboxed.stderr]).toEqual([3, 'not sandboxed: APP_SANDBOX_CONTAINER_ID is not set\n']);
    const model = await exited(
      HOST_PYTHONS['3.14'],
      [
        '-I',
        '-B',
        '-c',
        [
          'import importlib.util, sys',
          `spec = importlib.util.spec_from_file_location("serve", ${JSON.stringify(LADDER_SERVE)})`,
          'serve = importlib.util.module_from_spec(spec); spec.loader.exec_module(serve)',
          'serve.not_sandboxed = lambda: None',
          'sys.exit(serve.main(sys.argv[1:]))',
        ].join('\n'),
        '--key-file',
        join(home, 'key'),
        '--model m=/models/m',
      ],
      { APP_SANDBOX_CONTAINER_ID: CONTAINER, HOME: home },
    );
    expect([model.code, model.stderr]).toEqual([2, '--model m=/models/m: the ladder environment serves no model\n']);
    expect(await readdir(home)).toEqual([]);
  });
});

describe('images/suite-jobs: the runner’s laddered call turn (step 6, Answered 28)', () => {
  it("run the laddered call: calls the rung tool on its small rung and replies the tool's result whole", async () => {
    const result = JSON.stringify({
      exit_code: 0,
      stdout: '{"device": "Device(gpu, 0)", "pid": 7, "products": 500, "rung": "small", "steps": 1}\n',
      stderr: '',
    });
    const { turn, calls } = recordingTurn({ tool: result });
    await runnerTurn(turn, ' run the laddered call\n');
    expect(calls).toEqual([
      ['tool', 'suite_jobs__rung', { size: 'small' }],
      ['reply', result],
    ]);
  });
});
