// The model training pack's `lab` job entry (docs/plans/model-training-team.md R7, A10; Answered 74), without a
// daemon: modules/model_training/python/lab/job.py run by the host's Python 3.14 as resource-scheduler R17 runs a job,
// in a job folder with its args.json, a script and a numbers file in in/ and one job's copy beside them. The sandbox's
// denials, the command's timeout and the daemon's refusal of a score job are the studio's half of A10
// (tests/studio/model-training-lab.test.ts); the director's check of the result is labNumbers
// (model-training-director).

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { HOST_PYTHONS } from '../../src/daemon/python/venv.js';

const exec = promisify(execFile);
const JOB_PY = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'lab', 'job.py');
const JOB = '9f3c2a7b1d4e5f60';
const MOST = 262_144;
/** The copy's adapter size, and the numbers file's tokens. */
const ADAPTER_BYTES = 1234;
const TOKENS = [40, 41];
/** The bound on one run of the entry. */
const RUN_BOUND_MS = 30_000;

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A script that reads its four argv elements and writes m001 (the numbers file's first passed) and m002 (a byte count of the copy's adapter). */
const READER = [
  'import json, os, sys',
  'script, numbers, folder, result = sys.argv',
  'sets = json.load(open(numbers))["sets"]',
  'size = os.path.getsize(os.path.join(folder, "adapters.safetensors"))',
  'json.dump({"m001": sets[0]["passed"][0], "m002": size}, open(result, "w"))',
].join('\n');

interface Ran {
  readonly code: number;
  readonly stderr: readonly string[];
  readonly dir: string;
  readonly out: string;
}

/** A job folder with `script` and a numbers file in in/, a train job's copy, and args.json from `args`. */
async function job(
  script: string,
  args: (paths: { script: string; numbers: string; copy: string }) => Record<string, unknown>,
): Promise<{ dir: string; paths: { script: string; numbers: string; copy: string } }> {
  const root = await mkdtemp(join(tmpdir(), 'asha-lab-'));
  made.push(root);
  const dir = join(root, 'jobs', JOB);
  await mkdir(join(dir, 'in', 'lab'), { recursive: true });
  await mkdir(join(dir, 'in', 'train'), { recursive: true });
  await mkdir(join(dir, 'out'), { recursive: true });
  const paths = {
    script: join(dir, 'in', 'lab', 'attn.py'),
    numbers: join(dir, 'in', 'lab', 'iteration-1.json'),
    copy: join(dir, 'in', 'train'),
  };
  await writeFile(paths.script, script);
  await writeFile(paths.numbers, JSON.stringify({ sets: [{ passed: [1, 0], tokens: TOKENS }] }));
  await writeFile(join(paths.copy, 'adapters.safetensors'), Buffer.alloc(ADAPTER_BYTES));
  await writeFile(join(dir, 'args.json'), JSON.stringify(args(paths)));
  return { dir, paths };
}

async function run(dir: string, argv?: readonly string[]): Promise<Ran> {
  const given = argv ?? ['--job', JOB, '--command', 'lab', '--dir', dir, '--attempt', '1'];
  const outcome = await exec(HOST_PYTHONS['3.14'], ['-I', '-B', JOB_PY, ...given], { timeout: RUN_BOUND_MS }).then(
    (r) => ({ code: 0, stderr: r.stderr }),
    (error: unknown) => {
      // An exit of its own is the entry's answer; a signal or the bound is the test's failure, thrown as it came.
      const exited = error as { code?: unknown; stderr?: unknown };
      if (typeof exited.code !== 'number' || typeof exited.stderr !== 'string') throw error;
      return { code: exited.code, stderr: exited.stderr };
    },
  );
  return { code: outcome.code, stderr: outcome.stderr.trimEnd().split('\n'), dir, out: join(dir, 'out') };
}

const outFiles = async (out: string): Promise<string[]> => (await readdir(out)).sort(byCodeUnit);
const standard = (p: { script: string; numbers: string; copy: string }) => ({
  script: p.script,
  numbers: p.numbers,
  train: p.copy,
});

describe('the lab job entry (R7; Answered 74)', () => {
  it('runs the script with its numbers file, the job’s copy and the result file as argv, and keeps what it wrote', async () => {
    const { dir } = await job(READER, standard);
    const ran = await run(dir);
    expect([ran.code, ran.stderr]).toEqual([0, ["lab: running the script (247 bytes) on the train job's output"]]);
    expect(await outFiles(ran.out)).toEqual(['result.json']);
    expect(JSON.parse(await readFile(join(ran.out, 'result.json'), 'utf8'))).toEqual({ m001: 1, m002: ADAPTER_BYTES });
  });

  it('runs a script of 262,144 bytes, and refuses one of 262,145 before any line of it runs', async () => {
    const marker = 'open(sys.argv[3], "w").write("{}")';
    const padded = (bytes: number): string => {
      const head = `import sys\n${marker}\n#`;
      return head + 'x'.repeat(bytes - Buffer.byteLength(head));
    };
    const at = await job(padded(MOST), standard);
    const fits = await run(at.dir);
    expect([fits.code, await outFiles(fits.out)]).toEqual([0, ['result.json']]);
    const over = await job(padded(MOST + 1), standard);
    const refused = await run(over.dir);
    expect([refused.code, refused.stderr, await outFiles(refused.out)]).toEqual([
      1,
      ['lab: the script is 262145 bytes, over the 262144 a lab script may be'],
      [],
    ]);
  });

  it('a result holding a string is written as the script wrote it: its check is the director’s labNumbers', async () => {
    const { dir } = await job(
      'import json, sys\njson.dump({"m001": "held-out text"}, open(sys.argv[3], "w"))\n',
      standard,
    );
    const ran = await run(dir);
    expect(ran.code).toBe(0);
    expect(JSON.parse(await readFile(join(ran.out, 'result.json'), 'utf8'))).toEqual({ m001: 'held-out text' });
  });

  it('fails a script that raises, with its traceback on stderr, one that exits 3, and one that writes no result', async () => {
    const raises = await run((await job('raise ValueError("no adapter")\n', standard)).dir);
    expect(raises.code).toBe(1);
    expect(raises.stderr[0]).toBe("lab: running the script (31 bytes) on the train job's output");
    expect(raises.stderr).toContain('ValueError: no adapter');
    expect(raises.stderr.at(-1)).toBe('lab: the script raised ValueError: no adapter');
    const exits = await run((await job('import sys\nsys.exit(3)\n', standard)).dir);
    expect([exits.code, exits.stderr.at(-1)]).toEqual([1, 'lab: the script exited 3']);
    const zero = await run((await job('import sys\nsys.exit(0)\n', standard)).dir);
    expect([zero.code, zero.stderr.at(-1)]).toEqual([1, 'lab: the script wrote no out/result.json']);
    const silent = await run((await job('x = 1\n', standard)).dir);
    expect([silent.code, silent.stderr.at(-1)]).toEqual([1, 'lab: the script wrote no out/result.json']);
  });

  it('is given exactly one of train, fuse, delta and influence, and nothing but them, the script and the numbers', async () => {
    const none = await run((await job(READER, (p) => ({ script: p.script, numbers: p.numbers }))).dir);
    expect([none.code, none.stderr]).toEqual([
      1,
      ['lab: given 0 jobs; a lab script is given exactly one of train, fuse, delta, influence'],
    ]);
    const two = await run((await job(READER, (p) => ({ ...standard(p), fuse: p.copy }))).dir);
    expect([two.code, two.stderr]).toEqual([
      1,
      ['lab: given 2 jobs (train, fuse); a lab script is given exactly one of train, fuse, delta, influence'],
    ]);
    const score = await run((await job(READER, (p) => ({ script: p.script, numbers: p.numbers, score: p.copy }))).dir);
    expect([score.code, score.stderr]).toEqual([1, ['lab: an argument it does not take: score']]);
    const noNumbers = await run((await job(READER, (p) => ({ script: p.script, train: p.copy }))).dir);
    expect([noNumbers.code, noNumbers.stderr]).toEqual([1, ['lab: no numbers']]);
    const fileJob = await run((await job(READER, (p) => ({ ...standard(p), train: p.numbers }))).dir);
    expect([fileJob.code, fileJob.stderr]).toEqual([
      1,
      [`lab: the train job's output ${join(fileJob.dir, 'in', 'lab', 'iteration-1.json')} is not a folder`],
    ]);
    const others = await Promise.all(
      ['fuse', 'delta', 'influence'].map(async (name) => {
        const one = await run(
          (await job(READER, (p) => ({ script: p.script, numbers: p.numbers, [name]: p.copy }))).dir,
        );
        return [one.code, one.stderr];
      }),
    );
    expect(others).toEqual(
      ['fuse', 'delta', 'influence'].map((name) => [
        0,
        [`lab: running the script (247 bytes) on the ${name} job's output`],
      ]),
    );
  });

  it('takes the daemon’s four pairs alone: another command, a model or a missing pair is refused', async () => {
    const { dir } = await job(READER, standard);
    const pairs = ['--job', JOB, '--dir', dir, '--attempt', '1'];
    expect((await run(dir, [...pairs, '--command', 'score'])).stderr).toEqual([
      'lab: no command score; this environment runs lab alone',
    ]);
    expect((await run(dir, [...pairs, '--command', 'lab', '--model x=/m'])).stderr).toEqual([
      'lab: an argument it does not take: --model x=/m',
    ]);
    expect((await run(dir, pairs)).stderr).toEqual(['lab: no --command']);
    expect(await outFiles(join(dir, 'out'))).toEqual([]);
  });
});
