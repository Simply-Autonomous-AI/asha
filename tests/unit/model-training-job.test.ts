// The model training pack's `train` job entry and its `inspect` block (docs/plans/archive/model-training-team.md R1, R2, R36;
// its build notes "The blocks" and "out/result.json"; Answered 46, 50, 68, 80 and 81), without a daemon:
// modules/model_training/python/train/job.py run by the host's Python 3.14 as resource-scheduler R17 runs a job, in a
// job folder with its args.json and the read set in in/, as the daemon gives them. Every output compared whole.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { BLOCK_ARGUMENTS } from '../../images/model-training-director/src/arguments.js';
import { BLOCKS, commandOf } from '../../images/model-training-director/src/blocks.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { hostPython314 } from '../helpers/host-platform.js';

const exec = promisify(execFile);
const TRAIN_DIR = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');
const JOB_PY = join(TRAIN_DIR, 'job.py');
const JOB = '9f3c2a7b1d4e5f60';
const MOST = 65_536;
const RUN_BOUND_MS = 30_000;
const SHA_LENGTH = 64;
/** The child's half GiB, in GiB. */
const CHILD_GIB = 0.5;
/** The stand-in mlx.core's peak (3 GiB) and cache bound (1 GiB). */
const MLX_ADDED_GIB = 4;
/** What the resident size may grow by between two readings of one process. */
const RSS_DRIFT_GIB = 0.05;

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
  const outcome = await exec(hostPython314(), ['-I', '-B', JOB_PY, ...argv], { timeout: RUN_BOUND_MS }).then(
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
    const { stdout } = await exec(hostPython314(), [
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
      JSON.parse((await exec(hostPython314(), ['-I', '-B', '-c', code, command, JSON.stringify(args)])).stdout);
    await expect(given('leak', { set: at('set'), frozen: [at('f1'), at('f2')], input: at('bare') })).resolves.toEqual({
      ok: { set: '1111111111111111', 'frozen.1': '2222222222222222', 'frozen.2': '3333333333333333' },
    });
    const refused = (await given('export_rows', { set: at('bare'), out: at('x') })) as { refused: string };
    expect(refused.refused.startsWith("train: the set job's output holds no job.json naming it")).toBe(true);
  });

  it('refuses a block it does not have, writing nothing but job.json', async () => {
    const dir = await jobFolder({});
    const unknown = await run(dir, 'lab', {});
    expect([unknown.code, unknown.stderr, await filesUnder(unknown.out)]).toEqual([1, ['train: no block lab'], []]);
  });

  it('counts in peakGiB a child the block waited for, as parity’s mlx-lm fuse is, when it outgrew the block', async () => {
    // A child that holds 512 MiB, waited for by a process that holds far less: its peak is the child's.
    const { stdout } = await exec(hostPython314(), [
      '-I',
      '-B',
      '-c',
      [
        'import subprocess, sys',
        `sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)})`,
        'import job',
        'before = job.peak_gib()',
        "subprocess.run([sys.executable, '-I', '-c', 'b = bytearray(512 * 1024 * 1024); b[::4096] = bytes(len(b[::4096]))'], check=True)",
        'print(before, job.peak_gib())',
      ].join('\n'),
    ]);
    const [before, after] = stdout.trim().split(' ').map(Number) as [number, number];
    expect([before < CHILD_GIB, after >= CHILD_GIB]).toEqual([true, true]);
  });

  it('counts in peakGiB what MLX holds on the GPU, its peak and its cache bound, and leaves the bound as it was', async () => {
    // P3's run of `train` (2026-12-02, Status mtP): the result's 16.75 was the resident size alone, against mlx-lm's
    // 134.78 GB. A stand-in for mlx.core whose peak is 3 GiB and whose cache is bounded at 1 GiB adds 4 GiB.
    const { stdout } = await exec(hostPython314(), [
      '-I',
      '-B',
      '-c',
      [
        'import sys, types',
        `sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)})`,
        'import job',
        'before = job.peak_gib()',
        'GIB = 1024 ** 3',
        'mx = types.SimpleNamespace(limit=GIB)',
        'def set_cache_limit(n):',
        '    old, mx.limit = mx.limit, n',
        '    return old',
        'mx.set_cache_limit = set_cache_limit',
        'mx.get_peak_memory = lambda: 3 * GIB',
        "sys.modules['mlx.core'] = mx",
        'after = job.peak_gib()',
        'print(round(after - before, 2), mx.limit == GIB)',
      ].join('\n'),
    ]);
    // The resident size may grow by a page or two between the readings; nothing else moves.
    const [added, restored] = stdout.trim().split(' ') as [string, string];
    expect([Number(added) >= MLX_ADDED_GIB, Number(added) < MLX_ADDED_GIB + RSS_DRIFT_GIB, restored]).toEqual([
      true,
      true,
      'True',
    ]);
  });
});

/**
 * The case that writes 10,001 files and two sparse files of a GiB, then runs inspect three times: 0.9 and 1.1 s alone on
 * the dev Mac (2026-11-29), and past vitest's default 5,000 ms once inside the whole unit suite at a load of 6 to 8; its
 * bound three times that 5 s, as a timeout three times the slowest seen (the owner, 2026-11-18).
 */
const WRITES_10K_MS = 15_000;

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

  it('lists input/ for the intake: each file’s size, sha256, lines and formats in path order, a copy of text and tools alone (R36)', async () => {
    const row = JSON.stringify({
      id: 'r1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      target: { content: [] },
    });
    const turn = JSON.stringify({ id: 't1', request: { messages: [] }, reference: { content: [] } });
    const position = JSON.stringify({ id: 'p1', group: 'stop', requestSha256: 'a'.repeat(SHA_LENGTH), recorded: {} });
    const written = JSON.stringify({
      id: 'w1',
      messages: [{ role: 'user', content: 'hi' }],
      expect: { type: 'answer' },
    });
    const both = JSON.stringify({ id: 'b1', messages: [], target: {}, request: { messages: [] }, reference: {} });
    const tools = JSON.stringify([{ name: 'lookup', description: 'd', parameters: { type: 'object' } }]);
    const picoTools = JSON.stringify([{ name: 'lookup', description: 'd', inputSchema: { type: 'object' } }]);
    const files: Record<string, string> = {
      'input/rows-nov.jsonl': `${row}\n${row}\n`,
      'input/select.jsonl': `${turn}\n`,
      'input/positions.jsonl': `${position}\n\n`,
      'input/sub/checkout.jsonl': `${written}\n`,
      'input/sub/both.jsonl': `${both}\n`,
      'input/sub/tools.json': `${tools}\n`,
      'input/ITERATIONS.md': '# Iterations\n\nOne.\nTwo',
      'input/unknown.jsonl': '{"a": 1}\n',
      'input/list.json': '[1, 2]\n',
      'input/empty.txt': '',
      'input/nul.txt': 'a\u0000b\n',
      'input/empty-list.json': '[]\n',
      'input/no-reference.jsonl': '{"id": "t", "request": {"messages": []}}\n',
      'input/no-recorded.jsonl': `{"id": "p", "group": "stop", "requestSha256": "${'a'.repeat(SHA_LENGTH)}"}\n`,
      'input/sub/tools-pico.json': `${picoTools}\n`,
    };
    const file = (path: string): string => present(files[`input/${path}`], `input/${path}`);
    const dir = await jobFolder(files);
    await writeFile(
      join(dir, 'in', 'input', 'photo.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]),
    );
    await writeFile(join(dir, 'in', 'input', 'blob.bin'), Buffer.from([0xc3, 0x28, 0x00, 0xff]));
    const ran = await run(dir, 'inspect', { target: join(dir, 'in', 'input'), intake: join(dir, 'out', 'listing') });
    expect([ran.code, ran.stderr]).toEqual([0, []]);
    const entry = (
      path: string,
      text: string,
      readsAs: string[],
      lines: number,
      copy?: string,
    ): Record<string, unknown> => ({
      path: `input/${path}`,
      bytes: Buffer.byteLength(text),
      sha256: sha256(text),
      lines,
      readsAs,
      ...(copy === undefined ? {} : { copy: `files/${copy}` }),
    });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
    const blob = Buffer.from([0xc3, 0x28, 0x00, 0xff]);
    const raw = (path: string, data: Buffer, readsAs: string[]): Record<string, unknown> => ({
      path: `input/${path}`,
      bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      lines: 0,
      readsAs,
    });
    expect(JSON.parse(await readFile(join(ran.out, 'listing', 'listing.json'), 'utf8'))).toEqual({
      files: [
        entry('ITERATIONS.md', file('ITERATIONS.md'), ['text'], 4, 'ITERATIONS.md'),
        raw('blob.bin', blob, ['other']),
        entry('empty-list.json', file('empty-list.json'), ['other'], 1),
        entry('empty.txt', '', ['other'], 0),
        entry('list.json', file('list.json'), ['other'], 1),
        entry('no-recorded.jsonl', file('no-recorded.jsonl'), ['other'], 1),
        entry('no-reference.jsonl', file('no-reference.jsonl'), ['other'], 1),
        entry('nul.txt', file('nul.txt'), ['other'], 1),
        raw('photo.png', png, ['image']),
        entry('positions.jsonl', file('positions.jsonl'), ['loop-gate-set'], 2),
        entry('rows-nov.jsonl', file('rows-nov.jsonl'), ['rows'], 2),
        entry('select.jsonl', file('select.jsonl'), ['tool-gate-set'], 1),
        entry('sub/both.jsonl', file('sub/both.jsonl'), ['rows', 'tool-gate-set'], 1),
        entry('sub/checkout.jsonl', file('sub/checkout.jsonl'), ['behaviour-set'], 1),
        entry('sub/tools-pico.json', file('sub/tools-pico.json'), ['tools'], 1, 'sub/tools-pico.json'),
        entry('sub/tools.json', file('sub/tools.json'), ['tools'], 1, 'sub/tools.json'),
        entry('unknown.jsonl', file('unknown.jsonl'), ['other'], 1),
      ],
    });
    expect(await filesUnder(join(ran.out, 'listing'))).toEqual([
      'files/ITERATIONS.md',
      'files/sub/tools-pico.json',
      'files/sub/tools.json',
      'listing.json',
    ]);
    expect(await readFile(join(ran.out, 'listing', 'files', 'ITERATIONS.md'), 'utf8')).toBe(
      files['input/ITERATIONS.md'],
    );
    const total = Object.values(files).reduce((sum, t) => sum + Buffer.byteLength(t), 0) + png.length + blob.length;
    expect(await result(ran.out)).toEqual({ block: 'inspect', version: '1', given: {}, bytes: total, count: 17 });
  });

  it('copies no text past 262,144 bytes a file or 4,194,304 in all, listing it all the same', async () => {
    const FILE = 262_144;
    const files: Record<string, string> = {};
    for (let n = 0; n < 17; n += 1) files[`input/f${String(n).padStart(2, '0')}.md`] = 'x'.repeat(FILE);
    files['input/a-big.md'] = 'x'.repeat(FILE + 1);
    const dir = await jobFolder(files);
    const ran = await run(dir, 'inspect', { target: join(dir, 'in', 'input'), intake: join(dir, 'out', 'listing') });
    expect(ran.code).toBe(0);
    const listing = JSON.parse(await readFile(join(ran.out, 'listing', 'listing.json'), 'utf8')) as {
      files: { path: string; copy?: string }[];
    };
    expect(listing.files.map((f) => [f.path, f.copy])).toEqual([
      ['input/a-big.md', undefined],
      ...Array.from({ length: 16 }, (_, n) => [
        `input/f${String(n).padStart(2, '0')}.md`,
        `files/f${String(n).padStart(2, '0')}.md`,
      ]),
      ['input/f16.md', undefined],
    ]);
    expect(await filesUnder(join(ran.out, 'listing', 'files'))).toHaveLength(16);
  });

  it('refuses a name the intake’s paths cannot hold, a link and an unreadable-as-listed file, naming it', async () => {
    const named = await jobFolder({ 'input/my notes.md': 'a' });
    expect(
      (await run(named, 'inspect', { target: join(named, 'in', 'input'), intake: join(named, 'out', 'listing') }))
        .stderr,
    ).toEqual([
      'inspect: input/my notes.md has characters outside A-Z, a-z, 0-9, ".", "_" and "-" in its name; rename it',
    ]);
    const READ_MOST = 268_435_456;
    const huge = await jobFolder({ 'input/a.md': 'a' });
    const sparse = await open(join(huge, 'in', 'input', 'big.jsonl'), 'w');
    await sparse.truncate(READ_MOST + 1);
    await sparse.close();
    expect(
      (await run(huge, 'inspect', { target: join(huge, 'in', 'input'), intake: join(huge, 'out', 'listing') })).stderr,
    ).toEqual(['inspect: input/big.jsonl is 268435457 bytes, over the 268435456 a file of input/ may be']);
    const linked = await jobFolder({ 'input/a.md': 'a', 'elsewhere.md': 'e' });
    await symlink(join(linked, 'in', 'elsewhere.md'), join(linked, 'in', 'input', 'b.md'));
    expect(
      (await run(linked, 'inspect', { target: join(linked, 'in', 'input'), intake: join(linked, 'out', 'listing') }))
        .stderr,
    ).toEqual(['inspect: b.md is not a regular file']);
  });

  it(
    'refuses a folder of over 10,000 files or over 1 GiB before reading any, naming the bound (R21, Answered 45)',
    async () => {
      const BATCH = 500;
      const FILES_MOST = 10_000;
      const GIB = 1024 ** 3;
      const many = await jobFolder({ 'train/first.jsonl': '{}\n' });
      for (let from = 0; from < FILES_MOST; from += BATCH) {
        await Promise.all(
          Array.from({ length: BATCH }, (_, n) =>
            writeFile(join(many, 'in', 'train', `f${String(from + n)}.jsonl`), ''),
          ),
        );
      }
      expect((await run(many, 'inspect', { target: join(many, 'in', 'train') })).stderr).toEqual([
        'inspect: the folder holds 10001 files, over the 10000 a folder may hold',
      ]);
      const big = await jobFolder({ 'train/a.jsonl': '{}\n' });
      const handle = await open(join(big, 'in', 'train', 'sparse.jsonl'), 'w');
      await handle.truncate(GIB + 1 - 3);
      await handle.close();
      const over = await run(big, 'inspect', { target: join(big, 'in', 'train') });
      expect([over.code, over.stderr]).toEqual([
        1,
        ['inspect: the folder holds 1073741825 bytes, over the 1 GiB (1073741824 bytes) a folder may hold'],
      ]);
      await writeFile(join(big, 'in', 'train', 'sparse.jsonl'), '');
      const handle2 = await open(join(big, 'in', 'train', 'sparse.jsonl'), 'w');
      await handle2.truncate(GIB - 3);
      await handle2.close();
      expect((await run(big, 'inspect', { target: join(big, 'in', 'train') })).code).toBe(0);
    },
    WRITES_10K_MS,
  );

  it('lists an input/ of 1,000 files and refuses one of 1,001 before reading any, naming the bound (R36)', async () => {
    const BATCH = 250;
    const FILES_MOST = 1_000;
    const dir = await jobFolder({ 'input/first.md': 'one\n' });
    const listing = (): Promise<Ran> =>
      run(dir, 'inspect', { target: join(dir, 'in', 'input'), intake: join(dir, 'out', 'listing') });
    for (let from = 1; from < FILES_MOST; from += BATCH) {
      await Promise.all(
        Array.from({ length: Math.min(BATCH, FILES_MOST - from) }, (_, n) =>
          writeFile(join(dir, 'in', 'input', `f${String(from + n)}.md`), ''),
        ),
      );
    }
    const accepted = await listing();
    expect(accepted.code).toBe(0);
    expect(await result(accepted.out)).toMatchObject({ bytes: 4, count: FILES_MOST });
    await writeFile(join(dir, 'in', 'input', 'one-too-many.md'), '');
    expect((await listing()).stderr).toEqual(['inspect: input/ holds 1001 files, over the 1000 it may hold']);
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

  it('refuses both or neither of spec and target, and a file with no intake', async () => {
    const dir = await jobFolder({ 'input/a.md': 'a', 'job/spec.json': '{}' });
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
