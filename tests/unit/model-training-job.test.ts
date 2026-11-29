// The model training pack's `train` job entry and its `inspect` block (docs/plans/model-training-team.md R1, R2, R36;
// its build notes "The blocks" and "out/result.json"; Answered 46, 50, 68, 80 and 81), without a daemon:
// modules/model_training/python/train/job.py run by the host's Python 3.14 as resource-scheduler R17 runs a job, in a
// job folder with its args.json and the read set in in/, as the daemon gives them. Every output compared whole.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { BLOCK_ARGUMENTS } from '../../images/model-training-director/src/arguments.js';
import { BLOCKS, commandOf } from '../../images/model-training-director/src/blocks.js';
import { HOST_PYTHONS } from '../../src/daemon/python/venv.js';
import { byCodeUnit } from '../../src/shared/order.js';

const exec = promisify(execFile);
const TRAIN_DIR = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');
const JOB_PY = join(TRAIN_DIR, 'job.py');
const JOB = '9f3c2a7b1d4e5f60';
const MOST = 65_536;
const RUN_BOUND_MS = 30_000;

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Every file under `dir`, relative to it, in code-unit order. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort(byCodeUnit);
}

/** A job folder whose in/ holds `files` (path to text), its out/ made, as the daemon makes them. */
async function jobFolder(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'asha-train-'));
  made.push(root);
  const dir = join(root, 'jobs', JOB);
  await mkdir(join(dir, 'out'), { recursive: true });
  await Promise.all(
    Object.entries(files).map(async ([path, text]) => {
      await mkdir(dirname(join(dir, 'in', path)), { recursive: true });
      await writeFile(join(dir, 'in', path), text);
    }),
  );
  return dir;
}

interface Ran {
  readonly code: number;
  readonly stderr: readonly string[];
  readonly out: string;
}

/** job.py run as R17 runs a job, `args` its args.json, each path under the job's in/ or out/. */
async function run(dir: string, command: string, args: Readonly<Record<string, unknown>>): Promise<Ran> {
  await writeFile(join(dir, 'args.json'), JSON.stringify(args));
  const argv = ['--job', JOB, '--command', command, '--dir', dir, '--attempt', '1'];
  const outcome = await exec(HOST_PYTHONS['3.14'], ['-I', '-B', JOB_PY, ...argv], { timeout: RUN_BOUND_MS }).then(
    (r) => ({ code: 0, stderr: r.stderr }),
    (error: unknown) => {
      // An exit of its own is the entry's answer; a signal or the bound is the test's failure, thrown as it came.
      const exited = error as { code?: unknown; stderr?: unknown };
      if (typeof exited.code !== 'number' || typeof exited.stderr !== 'string') throw error;
      return { code: exited.code, stderr: exited.stderr };
    },
  );
  const stderr = outcome.stderr.trimEnd();
  return { code: outcome.code, stderr: stderr === '' ? [] : stderr.split('\n'), out: join(dir, 'out') };
}

/** result.json, its `peakGiB` checked a positive number and taken out. */
async function result(out: string): Promise<Record<string, unknown>> {
  const { peakGiB, ...rest } = JSON.parse(await readFile(join(out, 'result.json'), 'utf8')) as Record<string, unknown>;
  expect(typeof peakGiB === 'number' && peakGiB > 0).toBe(true);
  return rest;
}

const SPEC = {
  base: 'ministral-3-8b-instruct-2512-bf16',
  notes: 'notes.md',
  evals: {
    update: [{ set: 'support', instruction: 'evals/support-update.md', maxChangedPct: 20 }],
    write: [
      {
        id: 'checkout',
        systemPrompt: 'evals/checkout-system.md',
        toolSet: 'evals/checkout-tools.json',
        workflow: 'intake',
      },
    ],
    gap: { systemPrompt: 'evals/gap-system.md', toolSet: 'evals/checkout-tools.json', workflow: 'evals/gap.md' },
  },
};
const JOB_FILES = {
  'job/spec.json': JSON.stringify(SPEC),
  'job/notes.md': 'Train on calls.\n',
  'job/evals/support-update.md': 'Add refunds.\n',
  'job/evals/checkout-system.md': 'You are the checkout assistant.\n',
  'job/evals/checkout-tools.json': '[]\n',
  'job/evals/gap-system.md': 'You are the gap.\n',
  'job/evals/gap.md': 'One call.\n',
  'job/evals/unnamed.md': 'Not named.\n',
  'job/train/rows.jsonl': '{"messages": []}\n',
};
const NAMED = [
  'notes.md',
  'evals/support-update.md',
  'evals/checkout-system.md',
  'evals/checkout-tools.json',
  'evals/gap-system.md',
  'evals/gap.md',
] as const;

describe('the train job entry: job.json first, the common fields, given from each copy’s job.json (Answered 80)', () => {
  it('declares exactly the job and jobs arguments of BLOCK_ARGUMENTS, block by block', async () => {
    const { stdout } = await exec(HOST_PYTHONS['3.14'], [
      '-I',
      '-B',
      '-c',
      `import json, sys; sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)}); import job; print(json.dumps(job.JOB_ARGUMENTS))`,
    ]);
    const declared = Object.fromEntries(
      BLOCKS.map((block) => [
        commandOf(block),
        Object.fromEntries(
          Object.entries(BLOCK_ARGUMENTS[block].arguments)
            .filter(([, d]) => d.type === 'job' || d.type === 'jobs')
            .map(([name, d]) => [name, d.type]),
        ),
      ]),
    );
    expect(JSON.parse(stdout)).toEqual(declared);
  });

  it('names each job argument’s job from its copy’s job.json, a jobs list’s as <name>.<n>, and refuses a copy with none', async () => {
    const code = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)})`,
      'import job',
      'try:',
      '    print(json.dumps({"ok": job.given_of(sys.argv[1], json.loads(sys.argv[2]))}))',
      'except job.Refused as r:',
      '    print(json.dumps({"refused": str(r)}))',
    ].join('\n');
    const dir = await jobFolder({
      'set/job.json': '{"job": "1111111111111111"}',
      'f1/job.json': '{"job": "2222222222222222"}',
      'f2/job.json': '{"job": "3333333333333333"}',
      'bare/rows.jsonl': '{}',
    });
    const at = (p: string): string => join(dir, 'in', p);
    const given = async (command: string, args: unknown): Promise<unknown> =>
      JSON.parse((await exec(HOST_PYTHONS['3.14'], ['-I', '-B', '-c', code, command, JSON.stringify(args)])).stdout);
    await expect(given('leak', { set: at('set'), frozen: [at('f1'), at('f2')], input: at('bare') })).resolves.toEqual({
      ok: { set: '1111111111111111', 'frozen.1': '2222222222222222', 'frozen.2': '3333333333333333' },
    });
    const refused = (await given('export_rows', { set: at('bare'), out: at('x') })) as { refused: string };
    expect(refused.refused.startsWith("train: the set job's output holds no job.json naming it")).toBe(true);
  });

  it('refuses a block not built yet, writing nothing but job.json', async () => {
    const dir = await jobFolder({});
    const ran = await run(dir, 'parity', { base: 'b' });
    expect([ran.code, ran.stderr, await filesUnder(ran.out)]).toEqual([
      1,
      ["train: the block parity is not built (step 6, from step 4's copied tools)"],
      [],
    ]);
    const unknown = await run(dir, 'lab', {});
    expect([unknown.code, unknown.stderr]).toEqual([1, ['train: no block lab']]);
  });
});

describe('inspect (R2, R36; Answered 46, 68 and 81)', () => {
  it('reads the specification and every file it names from the job folder, and nothing else of it', async () => {
    const dir = await jobFolder(JOB_FILES);
    const ran = await run(dir, 'inspect', { spec: join(dir, 'in', 'job'), copy: join(dir, 'out', 'copy') });
    expect([ran.code, ran.stderr]).toEqual([0, []]);
    expect(await filesUnder(ran.out)).toEqual(
      [...NAMED, ...[...NAMED, 'spec.json'].map((p) => `copy/${p}`), 'job.json', 'result.json', 'spec.json'].sort(
        byCodeUnit,
      ),
    );
    // Answered 83: the same files under the write path copy, which a collect gives the director.
    const copies = await Promise.all(['spec.json', ...NAMED].map((p) => readFile(join(ran.out, 'copy', p), 'utf8')));
    expect(copies).toEqual([JOB_FILES['job/spec.json'], ...NAMED.map((p) => JOB_FILES[`job/${p}`])]);
    expect(JSON.parse(await readFile(join(ran.out, 'job.json'), 'utf8'))).toEqual({ job: JOB });
    const texts = await Promise.all(NAMED.map((p) => readFile(join(ran.out, p), 'utf8')));
    expect(texts).toEqual(NAMED.map((p) => JOB_FILES[`job/${p}`]));
    const bytes = [JOB_FILES['job/spec.json'], ...NAMED.map((p) => JOB_FILES[`job/${p}`])].reduce(
      (sum, t) => sum + Buffer.byteLength(t),
      0,
    );
    expect(await result(ran.out)).toEqual({ block: 'inspect', version: '1', given: {}, bytes, count: 7 });
  });

  it('copies a specification that does not parse alone, its refusal the director’s', async () => {
    const dir = await jobFolder({ 'job/spec.json': '{"base": ', 'job/notes.md': 'x' });
    const ran = await run(dir, 'inspect', { spec: join(dir, 'in', 'job'), copy: join(dir, 'out', 'copy') });
    expect([ran.code, await filesUnder(ran.out)]).toEqual([
      0,
      ['copy/spec.json', 'job.json', 'result.json', 'spec.json'],
    ]);
    expect(await result(ran.out)).toMatchObject({ bytes: 9, count: 1 });
  });

  it('refuses a named file over 65,536 bytes, one outside the job folder, one missing and one through a link', async () => {
    const spec = (notes: string): string => JSON.stringify({ notes });
    const over = await jobFolder({ 'job/spec.json': spec('notes.md'), 'job/notes.md': 'x'.repeat(MOST + 1) });
    expect(
      (await run(over, 'inspect', { spec: join(over, 'in', 'job'), copy: join(over, 'out', 'copy') })).stderr,
    ).toEqual(['inspect: notes.md is 65537 bytes, over the 65536 a file the specification names may be']);
    const at = await jobFolder({ 'job/spec.json': spec('notes.md'), 'job/notes.md': 'x'.repeat(MOST) });
    expect((await run(at, 'inspect', { spec: join(at, 'in', 'job'), copy: join(at, 'out', 'copy') })).code).toBe(0);
    const climbs = await jobFolder({ 'job/spec.json': spec('../secret.md'), 'secret.md': 's' });
    expect(
      (await run(climbs, 'inspect', { spec: join(climbs, 'in', 'job'), copy: join(climbs, 'out', 'copy') })).stderr,
    ).toEqual(['inspect: the specification names ../secret.md, which is not a path inside the job folder']);
    const missing = await jobFolder({ 'job/spec.json': spec('evals/none.md') });
    expect(
      (await run(missing, 'inspect', { spec: join(missing, 'in', 'job'), copy: join(missing, 'out', 'copy') })).stderr,
    ).toEqual(['inspect: the specification names evals/none.md, which is not in the job folder']);
    const linked = await jobFolder({ 'job/spec.json': spec('notes.md'), 'elsewhere.md': 'e' });
    await symlink(join(linked, 'in', 'elsewhere.md'), join(linked, 'in', 'job', 'notes.md'));
    expect(
      (await run(linked, 'inspect', { spec: join(linked, 'in', 'job'), copy: join(linked, 'out', 'copy') })).stderr,
    ).toEqual(['inspect: notes.md is not a regular file']);
  });

  it('digests a folder: each file’s path, size and sha256 in path order', async () => {
    const dir = await jobFolder({ 'train/b.jsonl': '{"b": 1}\n', 'train/a/c.jsonl': '{}\n' });
    const ran = await run(dir, 'inspect', { target: join(dir, 'in', 'train') });
    expect([ran.code, await filesUnder(ran.out)]).toEqual([0, ['digest.json', 'job.json', 'result.json']]);
    expect(JSON.parse(await readFile(join(ran.out, 'digest.json'), 'utf8'))).toEqual({
      files: [
        { path: 'a/c.jsonl', bytes: 3, sha256: sha256('{}\n') },
        { path: 'b.jsonl', bytes: 9, sha256: sha256('{"b": 1}\n') },
      ],
    });
    expect(await result(ran.out)).toEqual({ block: 'inspect', version: '1', given: {}, bytes: 12, count: 2 });
  });

  it('copies a licence file of at most 65,536 bytes under its intake, and reports a larger one without a copy', async () => {
    const small = await jobFolder({ 'run/LICENSE': 'MIT\n' });
    const ran = await run(small, 'inspect', {
      target: join(small, 'in', 'run', 'LICENSE'),
      intake: join(small, 'out', 'space', 'licences'),
    });
    expect([ran.code, await filesUnder(ran.out)]).toEqual([0, ['job.json', 'result.json', 'space/licences/LICENSE']]);
    expect(await result(ran.out)).toMatchObject({ bytes: 4, count: 1 });
    const large = await jobFolder({ 'run/LICENSE': 'x'.repeat(MOST + 1) });
    const big = await run(large, 'inspect', {
      target: join(large, 'in', 'run', 'LICENSE'),
      intake: join(large, 'out', 'space', 'licences'),
    });
    expect([big.code, await filesUnder(big.out)]).toEqual([0, ['job.json', 'result.json']]);
    expect(await result(big.out)).toMatchObject({ bytes: MOST + 1, count: 1 });
  });

  it('refuses input/ until its readers are copied, both or neither of spec and target, and a file with no intake', async () => {
    const dir = await jobFolder({ 'input/a.md': 'a', 'job/spec.json': '{}' });
    const input = await run(dir, 'inspect', { target: join(dir, 'in', 'input'), intake: join(dir, 'out', 'listing') });
    expect([input.code, input.stderr]).toEqual([
      1,
      ["inspect: listing input/ needs the rows, tool-gate-set and loop-gate-set readers of step 4's copied tools"],
    ]);
    const both = await run(dir, 'inspect', { spec: join(dir, 'in', 'job'), target: join(dir, 'in', 'input') });
    expect(both.stderr).toEqual(['inspect: given both spec and target, or neither; it reads exactly one']);
    expect((await run(dir, 'inspect', {})).stderr).toEqual([
      'inspect: given both spec and target, or neither; it reads exactly one',
    ]);
    expect((await run(dir, 'inspect', { target: join(dir, 'in', 'input', 'a.md') })).stderr).toEqual([
      `inspect: ${join(dir, 'in', 'input', 'a.md')} is a file: a file is read with an intake, a folder without one`,
    ]);
    expect((await run(dir, 'inspect', { spec: join(dir, 'in', 'job') })).stderr).toEqual([
      'inspect: the specification is read with a copy, the folder a collect gives the director',
    ]);
    expect(
      (await run(dir, 'inspect', { target: join(dir, 'in', 'input'), copy: join(dir, 'out', 'copy') })).stderr,
    ).toEqual(['inspect: a copy is given with the specification alone']);
    expect((await run(dir, 'inspect', { spec: join(dir, 'in', 'job'), other: 'x' })).stderr).toEqual([
      'inspect: an argument it does not take: other',
    ]);
  });
});
