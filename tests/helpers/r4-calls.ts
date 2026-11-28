/**
 * How a `colima` or `docker` command line picks the VM it acts on, read as the programs read it, for asha-vm R4's
 * checks (A6) in `container-runtime.test.ts` and `daemon-start.test.ts`.
 *
 * colima 0.10.3 (`colima --help` and each subcommand's `--help` on the dev Mac, 2026-11-27) is a cobra program: its
 * profile is the global `-p`/`--profile`, written `--profile x`, `--profile=x`, `-p x`, `-p=x` or `-px`; a positional
 * `[profile]` after `start`, `stop`, `status`, `delete`, `restart`, `ssh-config`, `update` or `version`; or the
 * environment's `COLIMA_PROFILE`. A command naming none acts on `default` — `colima version` with no profile prints
 * the `default` VM's Docker server version, `colima version --profile asha` asha's (both run there that day).
 * Docker picks its daemon by `-c`/`--context`, `-H`/`--host` (global flags, before the subcommand), `DOCKER_HOST` or
 * `DOCKER_CONTEXT`; colima's socket for a profile is `<colima home>/<profile>/docker.sock`.
 */

/** One command as a runner was asked to run it: its program, its arguments and the options' environment. */
export interface R4Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** colima 0.10.3's flags that take a value, the global `-p` and `start`'s; every other flag is a switch. */
const COLIMA_VALUE_FLAGS = new Set([
  ...['-p', '--profile', '-a', '--arch', '--cpu-type', '-c', '--cpus', '-d', '--disk', '-i', '--disk-image'],
  ...['-n', '--dns', '--dns-host', '--downloader', '--editor', '--env', '--gateway-address', '--hostname'],
  ...['--k3s-arg', '--k3s-listen-port', '--kubernetes-version', '-m', '--memory', '--model-runner', '-V'],
  ...['--mount', '--mount-type', '--network-interface', '--network-mode', '--port-forwarder', '--root-disk'],
  ...['-r', '--runtime', '--ssh-port', '-t', '--vm-type'],
]);

/** The subcommands whose usage is `colima <subcommand> [profile]`. */
const POSITIONAL_PROFILE = new Set(['start', 'stop', 'status', 'delete', 'restart', 'ssh-config', 'update', 'version']);

/** docker's global flags that take a value; `-c`/`--context` and `-H`/`--host` among them. */
const DOCKER_VALUE_FLAGS = new Set([
  ...['--config', '-c', '--context', '-H', '--host', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey'],
]);

/** One token of a command line, as pflag reads it: a flag with its value, if it takes one, or a positional word. */
type Token =
  | { readonly kind: 'flag'; readonly name: string; readonly value?: string }
  | { readonly kind: 'word'; readonly word: string };

/** The flag `token` (with `next`, which it may take as its value) and how many tokens it used, one or two. */
function flagOf(
  token: string,
  next: string | undefined,
  valueFlags: ReadonlySet<string>,
): { readonly token: Token; readonly used: 1 | 2 } {
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    if (eq !== -1) return { token: { kind: 'flag', name: token.slice(0, eq), value: token.slice(eq + 1) }, used: 1 };
    return valueFlags.has(token)
      ? { token: { kind: 'flag', name: token, value: next ?? '' }, used: 2 }
      : { token: { kind: 'flag', name: token }, used: 1 };
  }
  // Shorthands: `-vp x`, `-px`, `-p=x` — switches until the first that takes a value, which takes the rest or `next`.
  const letters = Array.from({ length: token.length - 1 }, (_, at) => token.charAt(at + 1));
  const at = letters.findIndex((letter) => valueFlags.has(`-${letter}`));
  if (at === -1) return { token: { kind: 'flag', name: token }, used: 1 };
  const name = `-${letters[at] ?? ''}`;
  const rest = letters.slice(at + 1).join('');
  if (rest === '') return { token: { kind: 'flag', name, value: next ?? '' }, used: 2 };
  return { token: { kind: 'flag', name, value: rest.startsWith('=') ? rest.slice(1) : rest }, used: 1 };
}

/**
 * `args` read as tokens, up to a `--` (after which come another program's arguments) or, when `flagsOnly`, the first
 * positional word. A lone `-` is a word.
 */
function tokens(args: readonly string[], valueFlags: ReadonlySet<string>, flagsOnly: boolean): Token[] {
  const [head, ...tail] = args;
  if (head === undefined || head === '--') return [];
  if (!head.startsWith('-') || head === '-')
    return flagsOnly ? [] : [{ kind: 'word', word: head }, ...tokens(tail, valueFlags, flagsOnly)];
  const { token, used } = flagOf(head, tail[0], valueFlags);
  return [token, ...tokens(tail.slice(used - 1), valueFlags, flagsOnly)];
}

/** The values of the flags among `read` named one of `names`. */
const valuesOf = (read: readonly Token[], names: readonly string[]): string[] =>
  read.flatMap((token) => (token.kind === 'flag' && names.includes(token.name) ? [token.value ?? ''] : []));

/** A colima command's subcommand and every profile it names, in each spelling colima accepts. */
function colimaTarget(call: R4Call): { readonly subcommand?: string; readonly profiles: readonly string[] } {
  const read = tokens(call.args, COLIMA_VALUE_FLAGS, false);
  const [subcommand, ...operands] = read.flatMap((token) => (token.kind === 'word' ? [token.word] : []));
  const positional = subcommand !== undefined && POSITIONAL_PROFILE.has(subcommand) ? operands : [];
  const fromEnv = call.env?.COLIMA_PROFILE;
  const profiles = [...valuesOf(read, ['-p', '--profile']), ...positional, ...(fromEnv === undefined ? [] : [fromEnv])];
  return { ...(subcommand === undefined ? {} : { subcommand }), profiles };
}

/** Every daemon a docker command names: its contexts and its hosts, by flag or environment. */
function dockerTargets(call: R4Call): {
  readonly contexts: readonly string[];
  readonly hosts: readonly string[];
} {
  // Only the global flags, before the subcommand: `docker run -c 512` is a CPU share, not a context.
  const read = tokens(call.args, DOCKER_VALUE_FLAGS, true);
  const { DOCKER_CONTEXT: context, DOCKER_HOST: host } = call.env ?? {};
  return {
    contexts: [...valuesOf(read, ['-c', '--context']), ...(context === undefined ? [] : [context])],
    hosts: [...valuesOf(read, ['-H', '--host']), ...(host === undefined ? [] : [host])],
  };
}

/** Whether `args` are exactly `expected`, word for word. */
const sameArgs = (args: readonly string[], expected: readonly string[]): boolean =>
  args.length === expected.length && args.every((arg, at) => arg === expected[at]);

/**
 * Whether a colima command breaks R4 for a runtime of `profile`: a `stop`, `restart` or `delete`, or one that does
 * not name exactly `profile` (every naming it has, and at least one); `colima list --json` names none and is allowed.
 */
export function colimaBreaks(call: R4Call, profile: string): boolean {
  if (sameArgs(call.args, ['list', '--json'])) return false;
  const { subcommand, profiles } = colimaTarget(call);
  if (['stop', 'restart', 'delete'].includes(subcommand ?? '')) return true;
  return profiles.length === 0 || profiles.some((named) => named !== profile);
}

/**
 * Whether a docker command reaches a daemon other than `profile`'s VM: it must name one, and only that one — the
 * context `colima-<profile>` or the socket `unix://…/<profile>/docker.sock`. `docker --version` reaches none.
 */
export function dockerBreaks(call: R4Call, profile: string): boolean {
  if (sameArgs(call.args, ['--version'])) return false;
  const { contexts, hosts } = dockerTargets(call);
  // colima's socket for `profile`: for asha, matches "unix:///Users/u/.colima/asha/docker.sock"; rejects
  // "unix:///Users/u/.colima/pico/docker.sock", "unix:///Users/u/.colima/docker.sock" and "unix:///s.sock".
  const socket = new RegExp(`^unix:///(?:.*/)?${profile}/docker\\.sock$`, 'u');
  if (contexts.length + hosts.length === 0) return true;
  return contexts.some((context) => context !== `colima-${profile}`) || hosts.some((host) => !socket.test(host));
}
