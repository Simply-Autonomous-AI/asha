// The coding team's additions to the copy-out (docs/plans/archive/coding-team.md R5, R6, R7): the team's runs folder, the
// install check and the team's flagged paths, each run on a result coding-agent R20's checks have passed, in its
// temporary repository (copy-out.ts checkResult). The bundle is refused whole when a file of 256 bytes or more that
// the tip adds has the sha256 of a file in the record's install manifest (R5), its sha256 read from git's own objects,
// never the file system. The team's flagged paths are R23's and every repository rule file the profile names, every
// file a command of record is defined in, every frozen file and every install input (R6), each with its reason. The
// record's profile and manifest are read as hostile (the third review's F3): a shape that is not theirs refuses the
// copy-out. Wired into nothing yet: the route's team body and the delivery's team branch are step 7's next pieces.

import { createHash, type Hash } from 'node:crypto';

import { byCodeUnit } from '../../shared/order.js';
import type { FlaggedPath } from '../../shared/repo.js';
import { CopyOutRefused } from './copy-out.js';
import { GitTimedOut, type HostGit } from './git.js';

/** The team's folder under ASHA_HOME for each run's base, record and kept result (R3, R7): copy-in.ts makes it. */
export { TEAM_RUNS_FOLDER } from './copy-in.js';
/** The smallest added file R5's install check compares (R5). */
const INSTALLED_MIN_BYTES = 256;
/** R5's words for a bundle that holds an installed file. */
export const INSTALLED_FILES = 'the result holds installed package files';
/** R6's reasons, in the builder's words (R6 names what is flagged, not how it reads). */
export const RULE_FILE = 'a repository rule file the profile names';
export const COMMAND_FILE = 'a file a command of record is defined in';
export const FROZEN_FILE = 'a file the profile names as configuring a command of record';
export const INSTALL_INPUT = 'a file the install reads';

/** A sha256 in hex, 64 lower-case digits: "2d71…4881" matches, "2D71…" or 63 digits do not. */
const SHA256 = /^[0-9a-f]{64}$/;
/** The newline that ends a `cat-file --batch` header and each object's content. */
const NEWLINE = 0x0a;
/** The spaces between `ls-tree -l`'s fields: "100644 blob abc  1234" splits into four. */
const SPACES = / +/;
/** A regular file's mode in a git tree: 100644 or 100755, not a link's 120000 or a gitlink's 160000. */
const FILE_MODES = new Set(['100644', '100755']);

/** The sha256 of every file in the record's install manifest (R36's `entries`), or why the manifest is refused. */
export function manifestDigests(manifest: unknown): ReadonlySet<string> {
  const entries = (manifest as { readonly entries?: unknown } | null)?.entries;
  if (typeof manifest !== 'object' || manifest === null || !Array.isArray(entries))
    throw new CopyOutRefused("the record's install manifest is not a manifest");
  const list: readonly unknown[] = entries;
  return new Set(
    list.flatMap((entry) => {
      const { type, sha256 } = (entry ?? {}) as { readonly type?: unknown; readonly sha256?: unknown };
      if (type !== 'file') return [];
      if (typeof sha256 !== 'string' || !SHA256.test(sha256))
        throw new CopyOutRefused("the record's install manifest is not a manifest", 'a file entry has no sha256');
      return [sha256];
    }),
  );
}

/** One git call in the temporary repository, as checkResult makes them: a timeout or the deadline a refusal. */
async function inTemp(
  git: HostGit,
  temp: string,
  deadline: AbortSignal,
  args: readonly string[],
  extra: {
    readonly stdin?: AsyncIterable<Uint8Array>;
    readonly onStdout?: (c: Buffer) => Promise<'more' | 'stop'>;
  } = {},
): Promise<{ readonly code: number; readonly out: Buffer; readonly stderr: string }> {
  try {
    const result = await git.run(temp, { args, signal: deadline, ...extra });
    return { code: result.code, out: result.stdout, stderr: result.stderr.trim() };
  } catch (error) {
    if (error instanceof GitTimedOut) throw new CopyOutRefused(error.message);
    if (deadline.aborted) throw new CopyOutRefused('the copy-out ran past its bound');
    throw error;
  }
}

/** The tip's regular files among `added` of at least INSTALLED_MIN_BYTES, with their objects (`ls-tree -r -l -z`). */
async function largeAdded(
  git: HostGit,
  temp: string,
  tip: string,
  added: readonly string[],
  deadline: AbortSignal,
): Promise<ReadonlyMap<string, string>> {
  const tree = await inTemp(git, temp, deadline, ['ls-tree', '-r', '-l', '-z', '--full-tree', tip]);
  if (tree.code !== 0) throw new CopyOutRefused("the tip's tree cannot be listed", tree.stderr);
  const wanted = new Set(added);
  return new Map(
    tree.out
      .toString('utf8')
      .split('\0')
      .filter((e) => e !== '')
      .flatMap((e) => {
        const path = e.slice(e.indexOf('\t') + 1);
        const [mode = '', , object = '', size = ''] = e.slice(0, e.indexOf('\t')).trim().split(SPACES);
        return wanted.has(path) && FILE_MODES.has(mode) && Number(size) >= INSTALLED_MIN_BYTES
          ? [[object, path] as const]
          : [];
      }),
  );
}

/** `cat-file --batch`'s output read as it streams: each object's sha256, its content never held whole. */
class BatchDigests {
  private pending = Buffer.alloc(0);
  private left = -1;
  private hash: Hash | undefined;
  private object = '';
  readonly digests = new Map<string, string>();

  push(chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.step());
  }

  /** Reads what it can of the pending bytes: a header, then content; true while more may be read. */
  private step(): boolean {
    if (this.left < 0) {
      const eol = this.pending.indexOf(NEWLINE);
      if (eol < 0) return false;
      const [object = '', type = '', size = ''] = this.pending.subarray(0, eol).toString('latin1').split(' ');
      if (type !== 'blob') throw new CopyOutRefused("the tip's added files cannot be read", `${object} ${type}`);
      this.object = object;
      this.left = Number(size);
      this.hash = createHash('sha256');
      this.pending = this.pending.subarray(eol + 1);
    }
    const take = Math.min(this.left, this.pending.length);
    this.hash?.update(this.pending.subarray(0, take));
    this.pending = this.pending.subarray(take);
    this.left -= take;
    // The object's content, then the newline after it.
    if (this.left > 0 || this.pending.length === 0) return false;
    this.digests.set(this.object, this.hash?.digest('hex') ?? '');
    this.pending = this.pending.subarray(1);
    this.left = -1;
    return true;
  }
}

async function* once(bytes: Buffer): AsyncIterable<Uint8Array> {
  await Promise.resolve();
  yield bytes;
}

/**
 * R5's install check: refuses the bundle whole, in R5's words, when a regular file of at least 256 bytes that the tip
 * adds has the sha256 of a file in the install manifest. `added` is checkResult's; the sha256 values are git's own
 * objects' content, streamed by one `cat-file --batch`.
 */
export async function refuseInstalledFiles(props: {
  readonly git: HostGit;
  readonly temp: string;
  readonly tip: string;
  readonly added: readonly string[];
  readonly manifest: ReadonlySet<string>;
  readonly deadline: AbortSignal;
}): Promise<void> {
  if (props.manifest.size === 0) return;
  const objects = await largeAdded(props.git, props.temp, props.tip, props.added, props.deadline);
  if (objects.size === 0) return;
  const reader = new BatchDigests();
  const batch = await inTemp(props.git, props.temp, props.deadline, ['cat-file', '--batch'], {
    stdin: once(Buffer.from([...objects.keys()].map((o) => `${o}\n`).join(''))),
    onStdout: (chunk) => {
      reader.push(chunk);
      return Promise.resolve('more');
    },
  });
  if (batch.code !== 0) throw new CopyOutRefused("the tip's added files cannot be read", batch.stderr);
  const found = [...objects]
    .filter(([object]) => {
      const digest = reader.digests.get(object);
      if (digest === undefined) throw new CopyOutRefused("the tip's added files cannot be read", object);
      return props.manifest.has(digest);
    })
    .map(([, path]) => path)
    .sort(byCodeUnit);
  if (found.length > 0) throw new CopyOutRefused(INSTALLED_FILES, found.join(', '));
}

/** The files R6 flags beyond R23's, read from the record's accepted profile, each with its reason. */
export function profileFlags(profile: unknown): ReadonlyMap<string, string> {
  const refused = (detail: string): never => {
    throw new CopyOutRefused("the record's profile is not a profile", detail);
  };
  if (typeof profile !== 'object' || profile === null) return refused('it is not an object');
  const p = profile as { readonly rules?: unknown; readonly frozen?: unknown; readonly commands?: unknown };
  if (typeof p.commands !== 'object' || p.commands === null || Array.isArray(p.commands))
    return refused('it has no commands');
  const commandList = p.commands as Readonly<Record<string, unknown>>;
  const strings = (value: unknown, field: string): readonly string[] =>
    Array.isArray(value) && value.every((v) => typeof v === 'string')
      ? value
      : refused(`${field} is not a list of paths`);
  const flags = new Map<string, string>();
  // The first reason a path is given stands; the order is R6's.
  const add = (paths: readonly string[], reason: string): void => {
    paths.filter((path) => !flags.has(path)).forEach((path) => flags.set(path, reason));
  };
  add(strings(p.rules, 'rules'), RULE_FILE);
  const commands = Object.entries(commandList).filter(([, c]) => c !== null);
  add(
    commands.map(([key, c]) => {
      const path = (c as { readonly evidence?: { readonly path?: unknown } }).evidence?.path;
      return typeof path === 'string' ? path : refused(`commands.${key}.evidence.path is not a path`);
    }),
    COMMAND_FILE,
  );
  add(strings(p.frozen, 'frozen'), FROZEN_FILE);
  const install = commandList['install'] as { readonly inputs?: unknown } | null | undefined;
  if (install !== null && install !== undefined) add(strings(install.inputs, 'commands.install.inputs'), INSTALL_INPUT);
  return flags;
}

/** R6: the changed paths the profile flags, each with its reason, after R23's own (`flagged`), none twice. */
export function teamFlagged(
  flagged: readonly FlaggedPath[],
  changed: readonly string[],
  profile: ReadonlyMap<string, string>,
): readonly FlaggedPath[] {
  const seen = new Set(flagged.map((f) => f.path));
  return [
    ...flagged,
    ...changed.flatMap((path) => {
      const reason = profile.get(path);
      return reason === undefined || seen.has(path) ? [] : [{ path, reason }];
    }),
  ];
}

/** Every path the tip changes from the base (`diff --no-renames --name-only -z`), for R6. */
export async function changedPaths(props: {
  readonly git: HostGit;
  readonly temp: string;
  readonly base: string;
  readonly tip: string;
  readonly deadline: AbortSignal;
}): Promise<readonly string[]> {
  const diff = await inTemp(props.git, props.temp, props.deadline, [
    'diff',
    '--no-renames',
    '--name-only',
    '-z',
    props.base,
    props.tip,
  ]);
  if (diff.code !== 0) throw new CopyOutRefused('the result cannot be compared with the base', diff.stderr);
  return diff.out
    .toString('utf8')
    .split('\0')
    .filter((p) => p !== '');
}
