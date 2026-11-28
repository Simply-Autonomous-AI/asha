// Runs a function of the model training pack's scorer (modules/model_training/python/train/scorer/) under the host's
// Python 3.14, as the twin's test runs its blocks: `-I -B`, the scorer's folder put on the path by hand, the arguments
// and the answer as JSON. A Python exception comes back as `{error: <its class>: <its message>}`.

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { HOST_PYTHONS } from '../../src/daemon/python/venv.js';

const exec = promisify(execFile);

/** The bound on one scorer run. */
const RUN_BOUND_MS = 30_000;

/** The fixed measurement every fixture line carries but its finish reason (the build notes' example line). */
const MEASURED = { promptTokens: 812, completionTokens: 96, server: 3 };
const SHA = 'a'.repeat(64);
const MS = 4180;

/** The pack's `train` environment's own folder, which holds the package `scorer`. */
export const TRAIN_DIR = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');

/** What a scorer function answered, or the exception it raised. */
type Ran<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** `scorer.<module>.<fn>(*args)`, its answer as JSON. */
export async function scorer<T>(module: string, fn: string, args: readonly unknown[]): Promise<Ran<T>> {
  const code = [
    'import importlib, json, sys',
    `sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)})`,
    `m = importlib.import_module(${JSON.stringify('scorer.' + module)})`,
    'args = json.load(sys.stdin)',
    'try:',
    `    out = {"ok": True, "value": getattr(m, ${JSON.stringify(fn)})(*args)}`,
    'except Exception as error:',
    '    out = {"ok": False, "error": f"{type(error).__name__}: {error}"}',
    'print(json.dumps(out))',
  ].join('\n');
  const child = exec(HOST_PYTHONS['3.14'], ['-I', '-B', '-c', code], { timeout: RUN_BOUND_MS });
  child.child.stdin?.end(JSON.stringify(args));
  const { stdout } = await child;
  return JSON.parse(stdout) as Ran<T>;
}

/** A transcripts line (the build notes' "one line of a transcripts file") whose reply is `text`. */
export function line(item: string, text: string, finishReason = 'stop'): Record<string, unknown> {
  return {
    item,
    requestSha256: SHA,
    answer: { text, toolCalls: [] },
    measurement: { finishReason, ...MEASURED },
    ms: MS,
    attempt: 1,
  };
}

/** The Ministral base's profile's `toolCall` and `stop` (the build notes' "A base's profile"). */
export const MINISTRAL = { start: '[TOOL_CALLS]', format: 'name[ARGS]json' } as const;
export const MINISTRAL_STOP = ['</s>'];

/** `n` calls of `name` in the Ministral format, each with `arguments(i)`. */
export function calls(n: number, name: string, args: (i: number) => object = () => ({})): string {
  return Array.from({ length: n }, (_, i) => `[TOOL_CALLS]${name}[ARGS]${JSON.stringify(args(i))}`).join('');
}
