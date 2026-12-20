// The model training twin (docs/plans/archive/model-training-team.md, its build notes "Tests and the twin"; Answered 32, 33,
// 53, 61 and 62), without a daemon: the pack modules/suite_model_training as the repo's own parsers read it, and its
// blocks, python/twin/blocks.py, run by the host's Python 3.14 as resource-scheduler R17 runs a job, from a copy beside
// a test table, in a job folder <work>/jobs/<id>, its sleep counted rather than waited. Every output compared whole.
// The suite itself, through ./asha with the director and the members' image, is tests/agents/model-training-twin.test.ts,
// on the studio.

import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { createHash } from 'node:crypto';

import { BLOCK_ARGUMENTS } from '../../images/model-training-director/src/arguments.js';
import { BLOCKS, commandOf } from '../../images/model-training-director/src/blocks.js';
import { RUN_FACTS_PATH, parseRunFacts } from '../../images/model-training-director/src/facts.js';
import { loadDocuments } from '../../src/daemon/definitions/documents.js';
import { Definitions } from '../../src/daemon/definitions/index.js';
import { loadRunModels } from '../../src/daemon/run-models/index.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { present } from '../../src/shared/assert-present.js';
import { hostPython314 } from '../helpers/host-platform.js';

const exec = promisify(execFile);
const PACK_DIR = join(import.meta.dirname, '..', '..', 'modules', 'suite_model_training');
const BLOCKS_PY = join(PACK_DIR, 'python', 'twin', 'blocks.py');
const A = '9f3c2a7b1d4e5f60';
const B = '0123456789abcdef';
const TRAIN = '1111111111111111';
const SET_1 = '2222222222222222';
const SET_2 = '3333333333333333';

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

const REPO = join(import.meta.dirname, '..', '..');
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8')) as unknown;

/** Every file under `dir`, relative to it, in code-unit order. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort(byCodeUnit);
}

/** A twin: the script copied beside `table` as blocks.json, an environment work folder, and `case` its case.json. */
async function twin(table: unknown, kase: string | null = 'three-iterations') {
  const root = await mkdtemp(join(tmpdir(), 'asha-twin-'));
  made.push(root);
  const script = join(root, 'pack', 'blocks.py');
  await mkdir(join(root, 'pack'), { recursive: true });
  await copyFile(BLOCKS_PY, script);
  await writeFile(join(root, 'pack', 'blocks.json'), JSON.stringify(table));
  const work = join(root, 'work');
  await mkdir(join(work, 'jobs'), { recursive: true });
  if (kase !== null) await writeFile(join(work, 'case.json'), JSON.stringify({ case: kase }));
  return { root, script, work };
}

/** A job argument's copy of a twin job's sealed output: a folder holding its twin.json. */
async function copyOf(dir: string, name: string, job: string): Promise<string> {
  const folder = join(dir, 'in', name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'twin.json'), JSON.stringify({ job }));
  return folder;
}

/** Runs blocks.py as R17 runs a job: its job folder <work>/jobs/<id> with args.json; sleeps counted, not waited. */
async function runJob(
  t: { script: string; work: string },
  job: string,
  command: string,
  args: (dir: string) => Promise<Record<string, unknown>> | Record<string, unknown>,
  options: { attempt?: number; extra?: string[]; dir?: string } = {},
): Promise<{ code: number; dir: string; out: string; stderr: string[]; sleeps: number[] }> {
  const dir = options.dir ?? join(t.work, 'jobs', job);
  await mkdir(join(dir, 'out'), { recursive: true });
  await writeFile(join(dir, 'args.json'), JSON.stringify(await args(dir)));
  const code = [
    'import importlib.util, json, sys',
    `spec = importlib.util.spec_from_file_location("blocks", ${JSON.stringify(t.script)})`,
    'blocks = importlib.util.module_from_spec(spec); spec.loader.exec_module(blocks)',
    'sleeps = []',
    'blocks.time.sleep = sleeps.append',
    'code = blocks.main(sys.argv[1:])',
    'print(json.dumps({"code": code, "sleeps": sleeps}))',
  ].join('\n');
  const argv = ['--job', job, '--command', command, '--dir', dir, '--attempt', String(options.attempt ?? 1)];
  const { stdout, stderr } = await exec(hostPython314(), ['-I', '-B', '-c', code, ...argv, ...(options.extra ?? [])], {
    timeout: 30_000,
  });
  const ran = JSON.parse(stdout) as { code: number; sleeps: number[] };
  return { ...ran, dir, out: join(dir, 'out'), stderr: stderr.trimEnd().split('\n') };
}

describe('the twin blocks: a job answered from its case’s rows (Answered 61)', () => {
  it('answers a train job by its row: twin.json, then result.json with the common fields and the row’s', async () => {
    const t = await twin({
      cases: {
        other: [{ command: 'train', result: { tokens: 9, checkpoints: 9 } }],
        'three-iterations': [
          { command: 'fuse', result: { tensors: 1 } },
          { command: 'train', result: { tokens: 1200, checkpoints: 3 } },
          { command: 'train', result: { tokens: 2400, checkpoints: 6 } },
        ],
      },
    });
    const job = await runJob(t, A, 'train', () => ({ base: 'qwen3-8b', set: TRAIN, recipe: '/r/iteration-1.json' }));
    expect([job.code, job.stderr, job.sleeps]).toEqual([
      0,
      ['twin: train job 1 attempt 1 of case three-iterations'],
      [],
    ]);
    expect(await filesUnder(job.out)).toEqual(['result.json', 'twin.json']);
    expect(await json(join(job.out, 'twin.json'))).toEqual({ job: A });
    expect(await json(join(job.out, 'result.json'))).toEqual({
      block: 'train',
      version: '1',
      given: {},
      peakGiB: 0.5,
      tokens: 1200,
      checkpoints: 3,
    });
    expect(await json(join(t.work, 'marks', 'three-iterations.json'))).toEqual({ train: [A] });
  });

  it('names each job argument’s job in given, a list’s as <name>.<n>, and writes the block with - for _', async () => {
    const t = await twin({
      cases: { 'three-iterations': [{ command: 'validate_evals', peakGiB: 1.5, result: { items: 4 } }] },
    });
    const job = await runJob(t, A, 'validate_evals', async (dir) => ({
      spec: '/roots/job/spec.json',
      train: await copyOf(dir, 'train', TRAIN),
      frozen: [await copyOf(dir, 'frozen/1', SET_1), await copyOf(dir, 'frozen/2', SET_2)],
    }));
    expect(job.code).toBe(0);
    expect(await json(join(job.out, 'result.json'))).toEqual({
      block: 'validate-evals',
      version: '1',
      given: { 'frozen.1': SET_1, 'frozen.2': SET_2, train: TRAIN },
      peakGiB: 1.5,
      items: 4,
    });
  });

  it('tells a command’s jobs apart by their place, a resumed attempt keeping its own, and by attempt and when', async () => {
    const t = await twin({
      cases: {
        'three-iterations': [
          { command: 'measure', nth: 2, result: { numbers: { second: 1 } } },
          { command: 'measure', attempt: 2, result: { numbers: { resumed: 1 } } },
          { command: 'measure', when: 'select.1', result: { numbers: { select: 1 } } },
          { command: 'measure', result: { numbers: { first: 1 } } },
        ],
      },
    });
    const args = { base: 'qwen3-8b', set: SET_1 };
    const numbers = async (job: { out: string }) =>
      ((await json(join(job.out, 'result.json'))) as { numbers: unknown }).numbers;
    // Each job's numbers read at once: a resumed attempt runs in its job's own folder.
    const first = await runJob(t, A, 'measure', () => args);
    const firstNumbers = await numbers(first);
    const second = await runJob(t, B, 'measure', () => args);
    const resumed = await runJob(t, A, 'measure', () => args, { attempt: 2 });
    const third = await runJob(t, '4444444444444444', 'measure', () => ({ ...args, note: 'select.1' }));
    expect([firstNumbers, await numbers(second), await numbers(resumed), await numbers(third)]).toEqual([
      { first: 1 },
      { second: 1 },
      { resumed: 1 },
      { select: 1 },
    ]);
    expect([first.stderr, second.stderr, resumed.stderr, third.stderr]).toEqual([
      ['twin: measure job 1 attempt 1 of case three-iterations'],
      ['twin: measure job 2 attempt 1 of case three-iterations'],
      ['twin: measure job 1 attempt 2 of case three-iterations'],
      ['twin: measure job 3 attempt 1 of case three-iterations'],
    ]);
    expect(await json(join(t.work, 'marks', 'three-iterations.json'))).toEqual({
      measure: [A, B, '4444444444444444'],
    });
  });

  it('writes a row’s into under the folder its write path argument names, inside out/, and refuses one outside, not given or the write path itself (Answered 83)', async () => {
    const t = await twin({
      cases: {
        'three-iterations': [
          {
            command: 'inspect',
            nth: 1,
            into: { copy: { 'spec.json': '{}\n', 'evals/a.md': 'a\n' } },
            result: { count: 1 },
          },
          { command: 'inspect', nth: 2, into: { copy: { 'spec.json': '{}\n' } }, result: { count: 1 } },
          { command: 'inspect', nth: 3, into: { copy: { 'spec.json': '{}\n' } }, result: { count: 1 } },
          { command: 'inspect', nth: 4, into: { copy: { '.': '{}\n' } }, result: { count: 1 } },
        ],
      },
    });
    const given = await runJob(t, A, 'inspect', (dir) => ({
      spec: join(dir, 'in', 'roots', 'job'),
      copy: join(dir, 'out', 'spaces', 'measure', 'spec'),
    }));
    expect(given.code).toBe(0);
    expect(await filesUnder(given.out)).toEqual([
      'result.json',
      'spaces/measure/spec/evals/a.md',
      'spaces/measure/spec/spec.json',
      'twin.json',
    ]);
    const missing = await runJob(t, B, 'inspect', (dir) => ({ spec: join(dir, 'in', 'roots', 'job') }));
    expect([missing.code, missing.stderr.at(-1)]).toEqual([
      1,
      'twin: the row writes into copy, which the job was not given',
    ]);
    const outside = await runJob(t, TRAIN, 'inspect', (dir) => ({ copy: join(dir, 'in', 'elsewhere') }));
    expect([outside.code, outside.stderr.at(-1)]).toEqual([1, 'twin: copy is not a write path inside out/']);
    // A write path is a folder (the daemon's collect, resource-scheduler R29): "." would write the path itself as a file.
    const itself = await runJob(t, '5555555555555555', 'inspect', (dir) => ({
      copy: join(dir, 'out', 'spaces', 'measure', 'select.0'),
    }));
    expect([itself.code, itself.stderr.at(-1)]).toEqual([1, 'twin: . is not a path inside out/']);
  });

  it('holds for holdMs, then fails with the row’s fail on stderr and exit 1, writing nothing', async () => {
    const t = await twin({
      cases: { 'three-iterations': [{ command: 'parity', holdMs: 90_000, fail: '530 tensors against 531' }] },
    });
    const job = await runJob(t, A, 'parity', () => ({ base: 'qwen3-8b' }));
    expect([job.code, job.stderr, job.sleeps]).toEqual([
      1,
      ['twin: parity job 1 attempt 1 of case three-iterations', '530 tensors against 531'],
      [90],
    ]);
    expect(await filesUnder(job.out)).toEqual([]);
  });

  it('writes its files and copies the served case’s GGUF from the hosted entry’s folder (Answered 62)', async () => {
    const t = await twin({
      cases: {
        'three-iterations': [
          {
            command: 'quantise',
            files: { 'notes/quantise.txt': 'q4_k_m\n' },
            copy: { model: 'twin-weights', file: 'Qwen3-8B-Q4_K_M.gguf', as: 'model.gguf' },
            result: {
              chatTemplateSha256: 'a'.repeat(64),
              quantisation: 'Q4_K_M',
              engine: { id: 'twin', commit: '0000000' },
            },
          },
        ],
      },
    });
    const folder = join(t.root, 'models', 'twin-weights');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'Qwen3-8B-Q4_K_M.gguf'), 'GGUF bytes');
    const job = await runJob(t, A, 'quantise', async (dir) => ({ fused: await copyOf(dir, 'fused', TRAIN) }), {
      extra: [`--model twin-weights=${folder}`],
    });
    expect(job.code).toBe(0);
    expect(await filesUnder(job.out)).toEqual(['model.gguf', 'notes/quantise.txt', 'result.json', 'twin.json']);
    expect(await readFile(join(job.out, 'model.gguf'), 'utf8')).toBe('GGUF bytes');
    expect(await readFile(join(job.out, 'notes', 'quantise.txt'), 'utf8')).toBe('q4_k_m\n');
    expect(await json(join(job.out, 'result.json'))).toEqual({
      block: 'quantise',
      version: '1',
      given: { fused: TRAIN },
      peakGiB: 0.5,
      chatTemplateSha256: 'a'.repeat(64),
      quantisation: 'Q4_K_M',
      engine: { id: 'twin', commit: '0000000' },
    });
  });

  it('matches a row whose nth is a range {from, to} for every place from its from to its to, both included (A28)', async () => {
    const t = await twin({
      cases: {
        'three-iterations': [
          { command: 'measure', nth: { from: 2, to: 3 }, result: { numbers: { ranged: 1 } } },
          { command: 'measure', result: { numbers: { other: 1 } } },
        ],
      },
    });
    const ids = ['4444444444444441', '4444444444444442', '4444444444444443', '4444444444444444'];
    const seen = [];
    for (const id of ids) {
      const job = await runJob(t, id, 'measure', () => ({}));
      seen.push(((await json(join(job.out, 'result.json'))) as { numbers: unknown }).numbers);
    }
    expect(seen).toEqual([{ other: 1 }, { ranged: 1 }, { ranged: 1 }, { other: 1 }]);
  });

  it('refuses a row whose nth is neither a whole number from 1 nor a range {from, to} of them, from at most to', async () => {
    const refusal = async (nth: unknown): Promise<string | undefined> => {
      const t = await twin({ cases: { 'three-iterations': [{ command: 'measure', nth }] } });
      const job = await runJob(t, A, 'measure', () => ({}));
      expect(job.code).toBe(1);
      return job.stderr.at(-1);
    };
    const rule = 'twin: a row nth must be a whole number from 1 or {"from": a, "to": b}, whole numbers, 1 <= a <= b';
    expect(
      await Promise.all(
        [{ from: 2 }, { from: 3, to: 2 }, { from: 0, to: 2 }, { from: 1, to: 2, by: 1 }, 0, '1'].map(refusal),
      ),
    ).toEqual([
      `${rule}, not {"from": 2}`,
      `${rule}, not {"from": 3, "to": 2}`,
      `${rule}, not {"from": 0, "to": 2}`,
      `${rule}, not {"by": 1, "from": 1, "to": 2}`,
      `${rule}, not 0`,
      `${rule}, not "1"`,
    ]);
  });

  it('fails a job it cannot answer, naming what is missing, and writes no result', async () => {
    const row = { command: 'train' };
    const failure = async (
      table: unknown,
      kase: string | null,
      command = 'train',
      extra: string[] = [],
      dir?: (work: string) => string,
    ) => {
      const t = await twin(table, kase);
      const job = await runJob(t, A, command, () => ({}), { extra, ...(dir ? { dir: dir(t.work) } : {}) });
      expect(await filesUnder(job.out).then((f) => f.filter((p) => p === 'result.json'))).toEqual([]);
      return [job.code, job.stderr.at(-1)?.replace(t.root, '<root>')];
    };
    const cases = { cases: { 'three-iterations': [row] } };
    expect(await failure(cases, null)).toEqual([1, 'twin: no case.json (<root>/work/case.json)']);
    expect(await failure({ rows: [] }, 'leak')).toEqual([1, 'twin: blocks.json holds no "cases" object']);
    expect(await failure(cases, 'leak')).toEqual([1, 'twin: no case leak in blocks.json']);
    expect(await failure(cases, 'three-iterations', 'fuse')).toEqual([
      1,
      'twin: no row of case three-iterations for fuse job 1 attempt 1',
    ]);
    expect(
      await failure({ cases: { 'three-iterations': [{ command: 'train', iteration: 1 }] } }, 'three-iterations'),
    ).toEqual([1, "twin: a row of fields it does not know: ['iteration']"]);
    expect(await failure({ cases: { 'three-iterations': [{ ...row, then: 1 }] } }, 'three-iterations')).toEqual([
      1,
      "twin: a row of fields it does not know: ['then']",
    ]);
    expect(await failure(cases, 'three-iterations', 'serve')).toEqual([1, 'twin: no block serve']);
    expect(await failure(cases, 'three-iterations', 'train', ['--model', 'x'])).toEqual([
      1,
      'twin: an argument it does not take: --model',
    ]);
    expect(await failure(cases, 'three-iterations', 'train', [], (work) => join(work, 'elsewhere', A))).toEqual([
      1,
      `twin: <root>/work/elsewhere/${A} is not a job folder <work>/jobs/<id>`,
    ]);
    expect(
      await failure({ cases: { 'three-iterations': [{ ...row, files: { '../x': 'no' } }] } }, 'three-iterations'),
    ).toEqual([1, 'twin: ../x is not a path inside out/']);
    expect(
      await failure(
        { cases: { 'three-iterations': [{ ...row, copy: { model: 'm', file: 'f', as: 'g' } }] } },
        'three-iterations',
      ),
    ).toEqual([1, 'twin: no model m was given']);
  });
});

/** BLOCK_ARGUMENTS' declaration of an argument as the manifest's parser returns it (Answered 50), its description aside. */
function declared(decl: (typeof BLOCK_ARGUMENTS)[keyof typeof BLOCK_ARGUMENTS]['arguments'][string]): unknown {
  switch (decl.type) {
    case 'job':
      return { type: 'job', command: decl.command };
    case 'jobs':
      return { type: 'jobs', command: decl.command, min: 1, max: 64 };
    case 'path':
      return { type: 'path', mode: decl.mode, recursive: decl.recursive };
    case 'enum':
      return { type: 'enum', values: decl.values === 'profiles' ? ['twin-base'] : decl.values };
    case 'string':
      return { type: 'string', pattern: '^[0-9a-z][0-9a-z.-]{0,127}$' };
    case 'integer':
      return { type: 'integer', minimum: 0, maximum: 1000 };
    case 'engineTool':
      return { type: 'engineTool', tool: decl.tool };
  }
}

describe('modules/suite_model_training: the pack (Answered 32, 33, 61, 62)', () => {
  it('parses as one job-only host environment whose blocks declare the director’s arguments, quantise’s engine tools aside', async () => {
    const raw = await json(join(PACK_DIR, 'module.json'));
    const manifest = parseModuleManifest(raw, 'module.json', 'suite_model_training');
    if (manifest.kind !== 'TeamPack') throw new Error(`suite_model_training is a ${manifest.kind}`);
    expect(manifest.python).toEqual([
      {
        id: 'twin',
        mode: 'host',
        python: '3.14',
        lock: 'python/twin/requirements.lock',
        licences: 'python/twin/licences.json',
        job: { entry: 'python/twin/blocks.py' },
        // Answered 93: the tree's entry, which the served case's quantise copies (its GGUF given as --model).
        models: ['qwen3-8b-q4_k_m'],
      },
    ]);
    expect(manifest.runModels).toEqual({ member: 'director', commands: ['quantise'], bases: ['qwen3-8b-q4_k_m'] });
    const blocks = Object.keys(BLOCK_ARGUMENTS) as (keyof typeof BLOCK_ARGUMENTS)[];
    expect(manifest.commands.map((c) => c.name)).toEqual(blocks.map(commandOf));
    for (const [i, command] of manifest.commands.entries()) {
      const block = present(blocks[i], `block ${String(i)}`);
      const own = BLOCK_ARGUMENTS[block];
      // The twin converts nothing, so its quantise takes no engine tool (Answered 62); every other declaration is the director's.
      const expected = Object.fromEntries(
        Object.entries(own.arguments)
          .filter(([, decl]) => decl.type !== 'engineTool')
          .map(([name, decl]) => [name, declared(decl)]),
      );
      const got = Object.fromEntries(
        Object.entries(command.arguments).map(([name, arg]) => {
          const { description, ...rest } = arg as { description: string };
          expect(description).toBe(`${block}'s ${name} (the plan's Answered 50)`);
          return [name, rest];
        }),
      );
      expect([command.name, command.env, got, command.required]).toEqual([
        commandOf(block),
        'twin',
        expected,
        own.required,
      ]);
      // quantise's disk is the 5,027,783,488-byte GGUF the served case copies (Answered 93), 4.7 GiB, made whole.
      expect(command.job).toEqual({
        gpu: false,
        resumable: block === 'train',
        diskGiB: block === 'quantise' ? 5 : 0,
        floorGiB: 1,
        peakGiB: 0.5,
      });
    }
    expect(await readFile(join(PACK_DIR, 'python', 'twin', 'requirements.lock'), 'utf8')).toBe(
      await readFile(join(REPO, 'modules', 'suite_jobs', 'python', 'jobs', 'requirements.lock'), 'utf8'),
    );
    const files = (await filesUnder(PACK_DIR)).filter((f) => f !== 'module.json');
    const hashed = await Promise.all(files.map(async (f) => [f, sha256(await readFile(join(PACK_DIR, f)))] as const));
    expect(manifest.files).toEqual(Object.fromEntries(hashed));
  });

  it('loads its team of the director and the eleven members, the director granted the run-model routes (Answered 60)', async () => {
    const raw = await json(join(PACK_DIR, 'module.json'));
    const manifest = parseModuleManifest(raw, 'module.json', 'suite_model_training');
    if (manifest.kind !== 'TeamPack' || manifest.runModels === undefined) throw new Error('no runModels');
    const definitions = new Definitions(REPO, [{ id: manifest.id, manifest, dir: PACK_DIR }]);
    const team = await definitions.team('suite_model_training');
    const MEMBERS = [
      'intake',
      'strategist',
      'analyst',
      'data-curator',
      'data-reviewer',
      'eval-writer',
      'eval-reviewer',
      'eval-builder',
      'defect-hunter',
      'reporter',
      'release-engineer',
    ];
    expect(team.members.map((m) => [m.name, m.recipe.image, m.recipe.model])).toEqual([
      ['director', 'model-training-director', 'qwen3-8b-q4_k_m'],
      ...MEMBERS.map((m) => [m, 'suite-model-training-members', 'qwen3-8b-q4_k_m']),
    ]);
    // answers.md is read from /workspace by the scripted image, never from a prompt: not full text, so its size is
    // bound by the workspace's limit and not the system prompt's (the twin suite's first studio run, 2026-11-30, failed
    // every launch on `recipe intake: its full-text documents total 17505 bytes`).
    expect(team.members.slice(1).map((m) => m.recipe.documents)).toEqual(
      MEMBERS.map(() => [{ path: 'answers.md', fullText: false }]),
    );
    for (const member of team.members)
      await loadDocuments({ recipe: member.recipe, file: `${member.name}.json`, folder: PACK_DIR });
    expect([team.entry, team.dataFolder, team.resume, team.spaces]).toEqual([
      'director',
      true,
      { member: 'director', text: 'continue' },
      [
        {
          name: 'train',
          members: ['director', 'data-curator', 'data-reviewer'],
          bytes: 4_294_967_296,
          entries: 10_000,
        },
        { name: 'eval', members: ['director', 'eval-writer', 'eval-reviewer'], bytes: 4_294_967_296, entries: 2_000 },
        { name: 'measure', members: ['director'], bytes: 17_179_869_184, entries: 4_000 },
        { name: 'intake', members: ['director', 'intake'], bytes: 268_435_456, entries: 2_000 },
      ],
    ]);
    const director = present(team.members[0], 'the director').recipe;
    expect([director.selfDelivery, director.datasets, director.messageTimeoutMs, director.modules]).toEqual([
      true,
      true,
      262_800_000,
      manifest.commands.map((c) => `suite_model_training/${c.name}`),
    ]);
    expect(await loadRunModels(manifest.runModels, { dir: PACK_DIR, team }, definitions)).toEqual({
      member: 'director',
      commands: ['quantise'],
      bases: [{ id: 'qwen3-8b-q4_k_m', peakGiB: 14.9 }],
    });
  });

  it('names run-facts.md, the facts its director reads at every delivery, true of the twin’s own run (Answered 79)', async () => {
    const raw = await json(join(PACK_DIR, 'module.json'));
    const manifest = parseModuleManifest(raw, 'module.json', 'suite_model_training');
    if (manifest.kind !== 'TeamPack' || manifest.runModels === undefined) throw new Error('no runModels');
    const definitions = new Definitions(REPO, [{ id: manifest.id, manifest, dir: PACK_DIR }]);
    const team = await definitions.team('suite_model_training');
    const director = present(team.members[0], 'the director').recipe;
    expect(director.documents).toEqual([{ path: 'run-facts.md', fullText: false }]);
    // Its release posts the card with files (wiring.ts `post`), which the daemon refuses a recipe that does not select it.
    expect(director.tools).toContain('reply_with_files');
    expect(RUN_FACTS_PATH).toBe('/workspace/run-facts.md');
    // The image reads the document with the recipe's chatTimeoutMs, as its welcome carries it (facts.ts).
    const facts = parseRunFacts(await readFile(join(PACK_DIR, 'run-facts.md'), 'utf8'), director.chatTimeoutMs);
    const train = present(
      manifest.commands.find((c) => c.name === 'train'),
      'train',
    );
    const runModels = await loadRunModels(manifest.runModels, { dir: PACK_DIR, team }, definitions);
    expect([facts.module, facts.profiles, facts.profile.id, facts.chatTimeoutMs]).toEqual([
      'suite_model_training',
      (train.arguments['base'] as { values: readonly string[] }).values,
      'twin-base',
      2_220_000,
    ]);
    // The profile serves as the twin's one run-model base, at its recorded peak.
    expect([facts.profile.servedAs, facts.servedPeakGiB]).toEqual(runModels.bases.map((b) => [b.id, b.peakGiB]).flat());
    expect(BLOCKS.filter((b) => facts.resumable(b))).toEqual(
      BLOCKS.filter((b) => manifest.commands.find((c) => c.name === commandOf(b))?.job?.resumable === true),
    );
  });
});
