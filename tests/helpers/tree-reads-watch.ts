// The tree-reads setup file's watching half (tests/helpers/tree-reads.setup.ts; tools/affected/tree-reads.mts): which
// fs and child_process calls read the tree, how one is replaced by a call that notes what it reads, and what a child's
// start shows. Pure given the object holding the calls, so tests/unit/tree-reads-watch.test.ts drives it on a fake one.

import { promisify } from 'node:util';

import type { ChildStart } from '../../tools/affected/tree-reads.mjs';

/** The fs calls that read a path given as their first argument (the copies read their source). */
export const FS_READS = [
  'access',
  'accessSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'createReadStream',
  'existsSync',
  'glob',
  'globSync',
  'lstat',
  'lstatSync',
  'open',
  'openSync',
  'opendir',
  'opendirSync',
  'readFile',
  'readFileSync',
  'readdir',
  'readdirSync',
  'readlink',
  'readlinkSync',
  'realpath',
  'realpathSync',
  'stat',
  'statSync',
  'watch',
  'watchFile',
] as const;

/** The fs/promises calls that read a path given as their first argument. */
export const PROMISE_READS = [
  'access',
  'copyFile',
  'cp',
  'glob',
  'lstat',
  'open',
  'opendir',
  'readFile',
  'readdir',
  'readlink',
  'realpath',
  'stat',
  'watch',
] as const;

/** The child_process calls; `exec` and `execSync` take one shell command, the rest a program and its arguments. */
export const CHILD_STARTS = ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync'] as const;

/** What a wrapped call shares with every other: whether a note is being taken (a read inside a note is not one). */
export interface Noting {
  busy: boolean;
}

type Callable = (...args: unknown[]) => unknown;

/**
 * `call`, noting what `note` makes of its arguments first. When the note fails, `call` still runs and its own error
 * wins, thrown or rejected as `call` gives it; the note's error comes out only where `call` succeeded, the same way:
 * rejected for a promise, else thrown.
 */
function noted(call: Callable, noting: Noting, note: (args: unknown[]) => void): Callable {
  return function watched(this: unknown, ...args: unknown[]): unknown {
    let failure: { readonly error: unknown } | undefined;
    if (!noting.busy) {
      noting.busy = true;
      try {
        note(args);
      } catch (error) {
        failure = { error };
      } finally {
        noting.busy = false;
      }
    }
    const result = call.apply(this, args);
    if (failure === undefined) return result;
    const { error } = failure;
    if (!(result instanceof Promise)) throw error;
    return (async (): Promise<never> => {
      await result;
      throw error;
    })();
  };
}

/**
 * Replaces `holder[name]` with a call that notes what `note` makes of its arguments, then calls the original, keeping
 * the original's own properties. `util.promisify`'s own version of it (execFile's, exec's), which Node built over the
 * unwrapped call, is replaced by one noted the same way, so `promisify(execFile)(…)` is seen too (the short review of
 * 2026-12-06, R2-COMPLETE-001: copied as it was, it bypassed the watch).
 */
export function wrap(
  holder: Record<string, unknown>,
  name: string,
  noting: Noting,
  note: (args: unknown[]) => void,
): void {
  const original = holder[name];
  if (typeof original !== 'function') throw new Error(`tree reads: ${name} is not a function to watch`);
  const call = original as Callable;
  const wrapped = noted(call, noting, note);
  Reflect.ownKeys(call)
    .filter((key) => key !== 'length' && key !== 'name' && key !== 'prototype')
    .forEach((key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(call, key) ?? {};
      const custom: unknown = descriptor.value;
      const own =
        key === promisify.custom && typeof custom === 'function'
          ? { ...descriptor, value: noted(custom as Callable, noting, note) }
          : descriptor;
      Reflect.defineProperty(wrapped, key, own);
    });
  holder[name] = wrapped;
}

/** A child's start read from a child_process call's arguments. */
export function childStart(name: (typeof CHILD_STARTS)[number], args: unknown[]): ChildStart {
  const [first, second] = args;
  const command = first instanceof URL ? first.pathname : String(first);
  const shell = name === 'exec' || name === 'execSync';
  // A shell command's words, split at whitespace: `git -C /x ls-files` is four; no word is empty.
  // https://regex101.com/?regex=%5Cs%2B&testString=git%20-C%20%2Fx%20%20ls-files
  const words = shell ? command.split(/\s+/).filter((w) => w !== '') : [command];
  const list = !shell && Array.isArray(second) ? (second as unknown[]).map(String) : [];
  const options = args
    .slice(1)
    .find(
      (a): a is { cwd?: unknown; env?: Record<string, string | undefined> } =>
        typeof a === 'object' && a !== null && !Array.isArray(a),
    );
  return { command: words[0] ?? '', args: [...words.slice(1), ...list], cwd: options?.cwd, env: options?.env };
}
