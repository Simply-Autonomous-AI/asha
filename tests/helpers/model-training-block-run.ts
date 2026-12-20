// Runs one block of the model training pack's `train` environment (docs/plans/archive/model-training-team.md, its build notes
// "The blocks"), without a daemon: `modules/model_training/python/train/job.py` under the host's Python 3.14 as
// resource-scheduler R17 runs a job — `-I -B job.py --job --command --dir --attempt`, then one `--model <id>=<folder>`
// element a hosted entry — in a job folder whose in/ holds each job argument's copy (with its job.json) and every path
// the arguments name. Used by the tests of the blocks that read or write rows and sets.
//
// Two things a block may need beyond that, each a folder of the test's own and never a stand-in inside the block:
//  - `fake`, files of a directory put first on `sys.path`, so that `import tokenizers` finds the test's fake of the
//    package the `train` environment's lock installs (probe P2 settles when the real one is there);
//  - `pack`, files of the pack's own folder (`bases/`, `catalogue/`), the `train` folder linked beside them, so that a
//    block finds its profile and the entry it names where it finds them in the tree.

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { hostPython314 } from './host-platform.js';

const exec = promisify(execFile);

/** The pack's `train` environment's own folder. */
const TRAIN_DIR = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');
/** One block's run is bounded at this. */
const RUN_BOUND_MS = 30_000;
/** The id of a job as the daemon makes one: 16 lower-case hex characters. */
export const JOB = '9f3c2a7b1d4e5f60';
/** The folders a job's output is copied to as an argument, each with the job.json the daemon's copy holds. */
export const jobCopy = (
  id: string,
  files: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> => ({
  ...files,
  'job.json': JSON.stringify({ job: id }),
});

const made: string[] = [];
/** Removes every folder the runs made; call it in `afterEach`. */
export async function cleanUp(): Promise<void> {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

/** What a test gives a block. */
export interface BlockCase {
  /** Files under the job's in/, by path: text, or bytes where a file is not UTF-8. */
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
  /** The arguments, from `at` (a path under in/) and `out` (a path under out/). */
  readonly args: (at: (p: string) => string, out: (p: string) => string) => Record<string, unknown>;
  /**
   * Files under in/ of the size given, no byte of them written (a sparse file): for a block that refuses a file by its
   * size before it reads a byte of it, so that the test pays for no content. A file named here and in `files` is a
   * fault of the test's.
   */
  readonly sparse?: Readonly<Record<string, number>>;
  /** Links under in/: each path with the target it is a link to. */
  readonly links?: Readonly<Record<string, string>>;
  /** Hosted entries: each id with the files of its folder (`--model <id>=<folder>`). */
  readonly models?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Hosted entries whose folder the test made itself (a synthetic model's): each id with that folder. */
  readonly modelDirs?: Readonly<Record<string, string>>;
  /** Modules put first on `sys.path`, as `<package>/<file>`. */
  readonly fake?: Readonly<Record<string, string>>;
  /** Files of the pack's folder, by path under it; the `train` folder is linked at `python/train`. */
  readonly pack?: Readonly<Record<string, string>>;
  /** The attempt's number; 1 when absent. */
  readonly attempt?: number;
  /** The interpreter, for a block that imports the environment's packages (tests/helpers/train-python.ts); the host's 3.14 when absent. */
  readonly python?: string;
  /** The run's bound, for a block that loads a model; {@link RUN_BOUND_MS} when absent. */
  readonly boundMs?: number;
}

/** What a block did. */
export interface BlockRan {
  readonly code: number;
  readonly stderr: readonly string[];
  /** `out/result.json` with its `peakGiB` taken out, null when there is none. */
  readonly result: Record<string, unknown> | null;
  readonly peakGiB: unknown;
  readonly dir: string;
  readonly out: string;
  /** A file under out/, as text; null when it is not there. */
  readonly read: (name: string) => Promise<string | null>;
}

async function put(root: string, files: Readonly<Record<string, string | Uint8Array>>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([path, text]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }),
  );
}

/** Makes each of `files` (paths under `root`) as long as its size says, by setting its length, which writes no byte. */
async function putSparse(root: string, files: Readonly<Record<string, number>>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([path, size]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      const file = await open(join(root, path), 'wx');
      try {
        await file.truncate(size);
      } finally {
        await file.close();
      }
    }),
  );
}

/** A fresh temporary folder, removed by `cleanUp`. */
async function scratch(prefix = 'asha-block-'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  made.push(root);
  return root;
}

/** Runs the block `command` of the `train` environment in a new job folder (its manifest command has `_` for `-`). */
export async function runBlock(command: string, c: BlockCase): Promise<BlockRan> {
  const root = await scratch();
  const dir = join(root, 'jobs', JOB);
  await mkdir(join(dir, 'out'), { recursive: true });
  await put(join(dir, 'in'), c.files ?? {});
  await putSparse(join(dir, 'in'), c.sparse ?? {});
  await Promise.all(
    Object.entries(c.links ?? {}).map(async ([path, target]) => {
      await mkdir(dirname(join(dir, 'in', path)), { recursive: true });
      await symlink(target, join(dir, 'in', path));
    }),
  );
  const at = (p: string): string => join(dir, 'in', p);
  const out = (p: string): string => join(dir, 'out', p);
  await writeFile(join(dir, 'args.json'), JSON.stringify(c.args(at, out)));
  const entries = Object.entries(c.models ?? {});
  await Promise.all(entries.map(([id, files]) => put(join(root, 'models', id), files)));
  const models = [
    ...entries.map(([id]) => `--model ${id}=${join(root, 'models', id)}`),
    ...Object.entries(c.modelDirs ?? {}).map(([id, folder]) => `--model ${id}=${folder}`),
  ];
  let jobPy = join(TRAIN_DIR, 'job.py');
  if (c.pack !== undefined) {
    const pack = join(root, 'modules', 'model_training');
    await put(pack, c.pack);
    await mkdir(join(pack, 'python'), { recursive: true });
    await symlink(TRAIN_DIR, join(pack, 'python', 'train'));
    jobPy = join(pack, 'python', 'train', 'job.py');
  }
  const argv = [
    '--job',
    JOB,
    '--command',
    command.replaceAll('-', '_'),
    '--dir',
    dir,
    '--attempt',
    String(c.attempt ?? 1),
    ...models,
  ];
  let python: string[];
  if (c.fake === undefined) {
    python = ['-I', '-B', jobPy, ...argv];
  } else {
    await put(join(root, 'fake'), c.fake);
    const code = [
      'import runpy, sys',
      `sys.path.insert(0, ${JSON.stringify(join(root, 'fake'))})`,
      `sys.argv = [${JSON.stringify(jobPy)}] + sys.argv[1:]`,
      `runpy.run_path(${JSON.stringify(jobPy)}, run_name="__main__")`,
    ].join('\n');
    python = ['-I', '-B', '-c', code, ...argv];
  }
  const outcome = await exec(c.python ?? hostPython314(), python, { timeout: c.boundMs ?? RUN_BOUND_MS }).then(
    (r) => ({ code: 0, stderr: r.stderr }),
    (error: unknown) => {
      // An exit of its own is the entry's answer; a signal or the bound is the test's failure, thrown as it came.
      const exited = error as { code?: unknown; stderr?: unknown };
      if (typeof exited.code !== 'number' || typeof exited.stderr !== 'string') throw error;
      return { code: exited.code, stderr: exited.stderr };
    },
  );
  const read = async (name: string): Promise<string | null> => {
    try {
      return await readFile(join(dir, 'out', name), 'utf8');
    } catch {
      return null;
    }
  };
  const raw = await read('result.json');
  const parsed = raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
  const { peakGiB, ...result } = parsed ?? {};
  const stderr = outcome.stderr.trimEnd();
  return {
    code: outcome.code,
    stderr: stderr === '' ? [] : stderr.split('\n'),
    result: parsed === null ? null : result,
    peakGiB,
    dir,
    out: join(dir, 'out'),
    read,
  };
}

/** Lines of JSON, one for each value, with the last newline. */
export const lines = (values: readonly unknown[]): string => values.map((v) => JSON.stringify(v)).join('\n') + '\n';

/** The fake `tokenizers` package: a text's tokens are its white-space separated words, and two more when special tokens are added. */
export const FAKE_TOKENIZERS: Readonly<Record<string, string>> = {
  'tokenizers/__init__.py': [
    'class _Encoding:',
    '    def __init__(self, ids):',
    '        self.ids = ids',
    '',
    'class Tokenizer:',
    '    @staticmethod',
    '    def from_file(path):',
    '        return Tokenizer()',
    '',
    '    def encode(self, text, add_special_tokens=True):',
    '        words = text.split()',
    "        return _Encoding(['<s>', *words, '</s>'] if add_special_tokens else words)",
  ].join('\n'),
};
