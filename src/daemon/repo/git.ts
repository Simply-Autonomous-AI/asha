// The host's git, run in one hardened invocation shape (docs/plans/archive/coding-agent.md R11, its build notes' "Host git"):
// every call the preflight, the copy-in, the copy-out and the fast-forward make on the host goes through `HostGit`,
// whose `argv` builds the whole command line. The environment holds only PATH, an empty HOME, no global or system
// configuration, no prompt and no optional lock (`env -i`, so no other variable of the daemon's reaches git); the `-c`
// overrides close what the repository's own settings could otherwise run (the probes' host-git-overrides.sh showed each
// winning over the repository's value); every diff runs with --no-ext-diff and --no-textconv; standard input is closed
// unless a call streams its own; every call is bounded. `push`, `pull`, `gc` and every `config` but check 8's read are
// refused before anything runs.

import { realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { hasErrno } from '../../shared/errno.js';
import { CommandTimedOut, type CommandRunner } from '../process/index.js';

/** Where a repository record comes from (R16): the recipe or the team whose folder it is, and the delivery. */
export type RepoWhere = Readonly<{ recipe?: string; team?: string; run?: string; delivery?: string }>;

/** Each host git call's bound (R11). */
export const GIT_BOUND_MS = 120_000;
/** The global ignore file's lookup's bound (R11). */
const EXCLUDES_LOOKUP_MS = 10_000;
/** The program every host git call starts: `env -i` clears the daemon's environment for git. */
const ENV_PROGRAM = '/usr/bin/env';
/** The most bytes of standard output a call collects; a call that writes more is a failure. */
const STDOUT_MAX_BYTES = 67_108_864;

/** The keys the invocation shape overrides, as `-c` gives them, in the build notes' order; `<hooks>` is the empty folder. */
function shapeOverrides(hooks: string): readonly string[] {
  return [
    `core.hooksPath=${hooks}`,
    'core.fsmonitor=false',
    'core.pager=cat',
    'protocol.allow=never',
    'fetch.fsckObjects=true',
    'transfer.fsckObjects=true',
    'merge.verifySignatures=false',
    'commit.gpgSign=false',
    'diff.external=',
    'gc.auto=0',
    'maintenance.auto=false',
  ];
}

/** Check 8's read, the one `config` the shape runs on a folder. */
export const CONFIG_READ = ['config', '--file', '.git/config', '--no-includes', '--list', '--null'] as const;

/** The commands that compute a diff, which always carry --no-ext-diff and --no-textconv. */
const DIFF_COMMANDS = new Set(['diff', 'log']);
/** The commands never run on the host (R11). */
const FORBIDDEN = new Set(['push', 'pull', 'gc']);

/** A host git call that ran past its bound: what the refusal names. */
export class GitTimedOut extends Error {
  constructor(
    readonly command: string,
    readonly boundMs: number,
  ) {
    super(`git ${command} ran past its bound (${boundMs.toLocaleString('en-US')} ms)`);
    this.name = 'GitTimedOut';
  }
}

/** A host git call this module refuses to build: a defect in its caller, never a run-time case. */
export class GitCallRefused extends Error {
  constructor(readonly args: readonly string[]) {
    super(`refused to run host git ${args.join(' ')}: not allowed by the invocation shape`);
    this.name = 'GitCallRefused';
  }
}

export interface HostGitProps {
  readonly runner: CommandRunner;
  /** The daemon's PATH, where `env` finds git. */
  readonly path: string;
  /** An empty folder under ASHA_HOME, git's HOME. */
  readonly home: string;
  /** An empty folder under ASHA_HOME, every call's core.hooksPath. */
  readonly hooks: string;
  /** Each call's bound; GIT_BOUND_MS unless a test names another. */
  readonly boundMs?: number;
}

export interface GitCall {
  /** The command and its arguments, after `git -C <folder>` and the overrides. */
  readonly args: readonly string[];
  /** One of R20's two fetches or R24's: adds `-c protocol.file.allow=always`. Only a fetch may carry it. */
  readonly fileProtocol?: boolean;
  /** The user's global ignore file, passed to `status` alone (R11). */
  readonly excludesFile?: string;
  /** Standard input, for `cat-file --batch` and `check-attr --stdin`; closed when absent. */
  readonly stdin?: AsyncIterable<Uint8Array>;
  /** Each chunk of standard output, for a call too large to hold; without it, standard output is collected. */
  readonly onStdout?: (chunk: Buffer) => Promise<'more' | 'stop'>;
  /** Aborting it kills the call (a route's whole bound). */
  readonly signal?: AbortSignal;
}

export interface GitResult {
  readonly code: number;
  /** `onStdout` answered `stop`, and the call was killed. */
  readonly stopped: boolean;
  readonly stdout: Buffer;
  readonly stderr: string;
}

/** Whether a call's arguments are allowed by the shape: never push, pull or gc, and no config but check 8's read. */
function allowed(args: readonly string[]): boolean {
  const [command] = args;
  if (command === undefined || FORBIDDEN.has(command)) return false;
  if (command === 'config') return args.length === CONFIG_READ.length && CONFIG_READ.every((a, i) => args[i] === a);
  return true;
}

/** The arguments of a call with the diff flags added after a diff command. */
function withDiffFlags(args: readonly string[]): readonly string[] {
  const [command, ...rest] = args;
  if (command === undefined || !DIFF_COMMANDS.has(command)) return args;
  return [command, '--no-ext-diff', '--no-textconv', ...rest];
}

/** The host's git under the invocation shape. */
export class HostGit {
  constructor(private readonly props: HostGitProps) {}

  /** The bound each call has. */
  get boundMs(): number {
    return this.props.boundMs ?? GIT_BOUND_MS;
  }

  /** The whole argument list `env` is started with for `call` on `folder`; A11 asserts it whole. */
  argv(folder: string, call: GitCall): readonly string[] {
    const command = call.args[0];
    if (
      !allowed(call.args) ||
      (call.fileProtocol === true && command !== 'fetch') ||
      (call.excludesFile !== undefined && command !== 'status')
    )
      throw new GitCallRefused(call.args);
    const extra = [
      ...(call.fileProtocol === true ? ['-c', 'protocol.file.allow=always'] : []),
      ...(call.excludesFile === undefined ? [] : ['-c', `core.excludesFile=${call.excludesFile}`]),
    ];
    return [
      '-i',
      `PATH=${this.props.path}`,
      `HOME=${this.props.home}`,
      'GIT_CONFIG_GLOBAL=/dev/null',
      'GIT_CONFIG_NOSYSTEM=1',
      'GIT_TERMINAL_PROMPT=0',
      'GIT_OPTIONAL_LOCKS=0',
      'git',
      '-C',
      folder,
      ...shapeOverrides(this.props.hooks).flatMap((o) => ['-c', o]),
      ...extra,
      ...withDiffFlags(call.args),
    ];
  }

  /**
   * Runs `call` on `folder`. A non-zero exit is data. A call past its bound throws GitTimedOut; an abort of `signal`
   * throws its reason; standard output past 64 MiB, when collected, throws.
   */
  async run(folder: string, call: GitCall): Promise<GitResult> {
    const args = this.argv(folder, call);
    const chunks: Buffer[] = [];
    const seen = { bytes: 0, overflow: false };
    const collect = async (chunk: Buffer): Promise<'more' | 'stop'> => {
      seen.bytes += chunk.length;
      if (seen.bytes > STDOUT_MAX_BYTES) {
        seen.overflow = true;
        return 'stop';
      }
      chunks.push(chunk);
      return Promise.resolve('more');
    };
    try {
      const result = await this.props.runner.stream(ENV_PROGRAM, args, {
        timeoutMs: this.boundMs,
        onStdout: call.onStdout ?? collect,
        ...(call.stdin === undefined ? {} : { stdin: call.stdin }),
        ...(call.signal === undefined ? {} : { signal: call.signal }),
      });
      if (seen.overflow)
        throw new Error(`git ${String(call.args[0])} wrote more than ${String(STDOUT_MAX_BYTES)} bytes of output`);
      return { code: result.code, stopped: result.stopped, stdout: Buffer.concat(chunks), stderr: result.stderr };
    } catch (error) {
      if (error instanceof CommandTimedOut) throw new GitTimedOut(String(call.args[0]), this.boundMs);
      throw error;
    }
  }
}

export interface ExcludesLookupProps {
  readonly runner: CommandRunner;
  /** The daemon's PATH. */
  readonly path: string;
  /** The daemon's own HOME, where the user's settings are. */
  readonly home: string;
  /** The daemon's own XDG_CONFIG_HOME, when it has one. */
  readonly xdgConfigHome: string | undefined;
  /** An empty folder under ASHA_HOME, where the lookup runs, outside any repository. */
  readonly cwd: string;
}

/** The lookup's argument list: the user's own settings, with no system file, in the empty folder (R11). */
function excludesLookupArgv(props: ExcludesLookupProps): readonly string[] {
  return [
    '-i',
    `PATH=${props.path}`,
    `HOME=${props.home}`,
    ...(props.xdgConfigHome === undefined ? [] : [`XDG_CONFIG_HOME=${props.xdgConfigHome}`]),
    'GIT_CONFIG_NOSYSTEM=1',
    'git',
    '-C',
    props.cwd,
    'config',
    '--global',
    '--get',
    '--path',
    'core.excludesFile',
  ];
}

/** `path`'s real path when it is a regular file, else undefined. */
async function regularFile(path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path);
    return (await stat(real)).isFile() ? real : undefined;
  } catch (error) {
    if (hasErrno(error, 'ENOENT', 'ENOTDIR')) return undefined;
    throw error;
  }
}

/**
 * The user's global ignore file (R11): the path their settings name for core.excludesFile, else git's default,
 * `$XDG_CONFIG_HOME/git/ignore` or `~/.config/git/ignore`; its real path when it is a regular file, else undefined.
 * A lookup that fails otherwise than "not set" (exit 1) throws, naming git's answer.
 */
export async function lookupExcludesFile(props: ExcludesLookupProps): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let result;
  try {
    result = await props.runner.stream(ENV_PROGRAM, excludesLookupArgv(props), {
      timeoutMs: EXCLUDES_LOOKUP_MS,
      onStdout: (chunk) => {
        chunks.push(chunk);
        return Promise.resolve('more');
      },
    });
  } catch (error) {
    if (error instanceof CommandTimedOut) throw new GitTimedOut('config --global', EXCLUDES_LOOKUP_MS);
    throw error;
  }
  // git ends the path it prints with one newline: "/Users/u/.gitignore_global\n" gives "/Users/u/.gitignore_global".
  if (result.code === 0) return regularFile(Buffer.concat(chunks).toString('utf8').replace(/\n$/, ''));
  if (result.code !== 1)
    throw new Error(`the global ignore file's lookup failed (exit ${String(result.code)}): ${result.stderr.trim()}`);
  const base = props.xdgConfigHome ?? join(props.home, '.config');
  return regularFile(join(base, 'git', 'ignore'));
}
