// The setup file's half of tools/affected/new-files.mts: while `npm run test:affected` runs its guards, `git ls-files` and
// `git grep` in the checkout, the two a guard lists the tree with, read the index that lists the files not yet added, so
// a guard sees them. Nothing else does: not another git command, which could write the copy, nor git in another repository, where a test's own files would be lost to it.

import { promisify } from 'node:util';

import { checkoutGit } from '../../tools/affected/tree-reads.mjs';
import { childStart, type CHILD_STARTS } from './tree-reads-watch.js';

/** The git commands that read the tracked files and write nothing. */
const LISTINGS: readonly (string | undefined)[] = ['ls-files', 'grep'];

type Callable = (...args: unknown[]) => unknown;
type Options = Record<string, unknown> & { readonly env?: NodeJS.ProcessEnv };

/** The checkout, where this process works and its environment, and the index to give. */
export interface NewFiles {
  readonly root: string;
  readonly cwd: () => string;
  readonly env: NodeJS.ProcessEnv;
  readonly index: string;
}

const isOptions = (arg: unknown): arg is Options => typeof arg === 'object' && arg !== null && !Array.isArray(arg);

/** `args` of a child_process call, its options' environment naming the index when it lists the checkout's tracked files. */
function withIndex(name: (typeof CHILD_STARTS)[number], args: unknown[], files: NewFiles): unknown[] {
  if (!LISTINGS.includes(checkoutGit(files.root, files.cwd(), childStart(name, args)))) return args;
  const at = args.findIndex((arg, i) => i > 0 && isOptions(arg));
  const options = (at < 0 ? {} : args[at]) as Options;
  const given = { ...options, env: { ...(options.env ?? files.env), GIT_INDEX_FILE: files.index } };
  if (at >= 0) return args.with(at, given);
  // After the program and its list of arguments, in the place of options given as undefined, before a callback.
  const after = Array.isArray(args[1]) ? 2 : 1;
  const rest = args.slice(after);
  return [...args.slice(0, after), given, ...(rest.length > 0 && rest[0] === undefined ? rest.slice(1) : rest)];
}

/** Replaces `holder[name]`, a child_process call, and `util.promisify`'s form of it, by one that gives the index. */
export function giveNewFiles(
  holder: Record<string, unknown>,
  name: (typeof CHILD_STARTS)[number],
  files: NewFiles,
): void {
  const original = holder[name] as Callable & Record<symbol, unknown>;
  const giving =
    (call: Callable): Callable =>
    (...args) =>
      call(...withIndex(name, args, files));
  const given = giving(original);
  const promised = original[promisify.custom];
  if (typeof promised === 'function') Object.assign(given, { [promisify.custom]: giving(promised as Callable) });
  holder[name] = given;
}
