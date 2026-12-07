// The copy-out's checks (docs/plans/archive/coding-agent.md R20) and the flagged paths (R23). The result comes out of the
// agent's container as a tar stream (the runtime's copyOut), refused unless it is exactly one regular file named
// result.bundle of at most 1 GiB, counted while it streams, and written into the task's folder with exclusive create
// and no link followed. It is then checked in a temporary bare repository under ASHA_HOME, never the user's: base.bundle
// fetched in, then the result, git's own fsck on both (the shape's -c fetch.fsckObjects and transfer.fsckObjects), and
// the bundle refused whole unless it verifies, its only prerequisite is the base, its only ref is the base's branch, the
// tip descends from the base, the tip's tree has at most 100,000 entries and the fetched objects take at most 2 GiB.
// R23's flagged paths are judged by name, folded as APFS compares names, and, so that a change made through a symbolic
// link is judged as what it changes, through the links the base and the tip track, read from git's own trees (ls-tree,
// cat-file), never the file system, from the folder's real path; the search is bounded by steps and by the deadline.

import { constants } from 'node:fs';
import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import { BUNDLE_MAX_BYTES, type FlaggedPath } from '../../shared/repo.js';
import { TarParser, type TarFormatFailure, type TarHeader, type TarReader } from '../state/tar.js';
import { GitTimedOut, type HostGit } from './git.js';
import { BASE_BUNDLE, RESULT_BUNDLE, type RepoTask } from './copy-in.js';
import { TREE_MAX_ENTRIES } from './preflight.js';

/** The most the fetched objects of a result may take (R20). */
export const FETCHED_MAX_BYTES = 2_147_483_648;
/** The words R20's archive rule refuses in. */
export const NOT_ONE_BUNDLE = 'the archive must hold exactly one regular file named result.bundle';
/** The most bytes of a bundle's header read for its prerequisites and refs. */
const HEADER_MAX_BYTES = 65_536;
/** A KiB, the unit `count-objects -v` reports in. */
const KIB = 1024;
/** The most symbolic links one resolution follows, as POSIX's SYMLOOP_MAX on Linux (R23). */
const LINK_HOPS_MAX = 40;
/** The most names a changed path is looked for under, through the links, before it is flagged unread (R23). */
const ALIASES_MAX = 10_000;
/** R23's reason for a path that cannot be read through the tracked links within their bound. */
const UNRESOLVED = 'read through symbolic links that loop, pass 40 links or leave the tree';

/** A refusal of the copy-out, its reason in R20's words. */
export class CopyOutRefused extends Error {
  constructor(
    readonly reason: string,
    readonly detail = '',
  ) {
    super(reason);
    this.name = 'CopyOutRefused';
  }
}

/** The archive's one entry, written as it streams: refuses any other shape, or a file past the limit. */
class OneBundle implements TarReader {
  private entries = 0;
  private bytes = 0;
  private file: FileHandle | undefined;
  constructor(
    private readonly dest: string,
    private readonly limit: number,
  ) {}

  async entry(header: TarHeader): Promise<TarFormatFailure | undefined> {
    this.entries += 1;
    const regular = header.type === '0' || header.type === '\0';
    if (this.entries > 1 || !regular || header.name !== RESULT_BUNDLE)
      return { entry: header.name, detail: NOT_ONE_BUNDLE };
    this.file = await open(
      this.dest,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    return undefined;
  }

  async data(chunk: Buffer): Promise<void> {
    this.bytes += chunk.length;
    if (this.bytes > this.limit) throw new CopyOutRefused('the result is larger than 1 GiB');
    await this.file?.write(chunk);
  }

  async entryEnd(): Promise<TarFormatFailure | undefined> {
    await this.file?.close();
    this.file = undefined;
    return undefined;
  }

  async end(): Promise<void> {
    await Promise.resolve();
  }

  /** Whether the archive held its one entry. */
  get complete(): boolean {
    return this.entries === 1 && this.file === undefined;
  }

  async close(): Promise<void> {
    await this.file?.close();
  }
}

/**
 * Takes the result out of its tar stream into `dest` (R20): exactly one regular file named result.bundle, at most
 * `limit` bytes counted as it streams, written with exclusive create and no link followed. Throws CopyOutRefused.
 */
export async function takeResult(
  archive: AsyncIterable<Uint8Array>,
  dest: string,
  limit = BUNDLE_MAX_BYTES,
): Promise<void> {
  const reader = new OneBundle(dest, limit);
  const parser = new TarParser(reader);
  try {
    for await (const chunk of archive) {
      const failure = await parser.push(chunk);
      if (failure !== undefined)
        throw new CopyOutRefused(
          failure.detail === NOT_ONE_BUNDLE ? NOT_ONE_BUNDLE : `the archive is not well formed: ${failure.detail}`,
        );
    }
    const failure = parser.finish();
    if (failure !== undefined) throw new CopyOutRefused(`the archive is not well formed: ${failure.detail}`);
    if (!reader.complete) throw new CopyOutRefused(NOT_ONE_BUNDLE);
  } catch (error) {
    await reader.close();
    await rm(dest, { force: true });
    throw error;
  }
}

/** A bundle's prerequisites and refs, read from its header (`# v2 git bundle`, then `-<sha>` and `<sha> <ref>` lines). */
async function bundleHeader(
  path: string,
): Promise<{ readonly prerequisites: readonly string[]; readonly refs: readonly string[] }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(HEADER_MAX_BYTES);
    const { bytesRead } = await file.read(buffer, 0, HEADER_MAX_BYTES, 0);
    const text = buffer.subarray(0, bytesRead).toString('latin1');
    const end = text.indexOf('\n\n');
    if (end < 0) throw new CopyOutRefused('the bundle does not verify', 'its header has no end');
    const lines = text.slice(0, end).split('\n');
    const [signature, ...rest] = lines;
    if (signature !== '# v2 git bundle' && signature !== '# v3 git bundle')
      throw new CopyOutRefused('the bundle does not verify', `its first line is ${JSON.stringify(signature)}`);
    const body = rest.filter((l) => !l.startsWith('@'));
    return {
      prerequisites: body.filter((l) => l.startsWith('-')).map((l) => l.slice(1).split(' ')[0] ?? ''),
      refs: body.filter((l) => !l.startsWith('-')),
    };
  } finally {
    await file.close();
  }
}

export interface CheckProps {
  readonly git: HostGit;
  readonly task: RepoTask;
  /** A folder under ASHA_HOME where the temporary repository is made. */
  readonly tempRoot: string;
  /** Aborted at COPY_OUT_BOUND_MS from the route's start: the call that runs is killed. */
  readonly deadline: AbortSignal;
  /** The fetched objects' most bytes; FETCHED_MAX_BYTES unless a test names another. */
  readonly fetchedMaxBytes?: number;
  /** The link search's step budget; LINK_STEPS_MAX unless a test names another. */
  readonly linkStepsMax?: number;
}

/** A checked result: its tip, the commits since the base, its flagged paths and the paths it adds. */
export interface CheckedResult {
  readonly tip: string;
  readonly commits: number;
  readonly flagged: readonly FlaggedPath[];
  readonly added: readonly string[];
  /** The temporary repository, which R24's fetch reads and the copy-out's end deletes. */
  readonly temp: string;
}

/** One git call in the temporary repository; a timeout or the deadline a refusal. */
async function inTemp(
  props: CheckProps,
  temp: string,
  args: readonly string[],
  fileProtocol = false,
  stdin?: Buffer,
): Promise<{ readonly code: number; readonly out: string; readonly raw: Buffer; readonly stderr: string }> {
  try {
    const result = await props.git.run(temp, {
      args,
      fileProtocol,
      signal: props.deadline,
      ...(stdin === undefined ? {} : { stdin: once(stdin) }),
    });
    return { code: result.code, out: result.stdout.toString('utf8'), raw: result.stdout, stderr: result.stderr.trim() };
  } catch (error) {
    if (error instanceof GitTimedOut) throw new CopyOutRefused(error.message);
    if (props.deadline.aborted) throw new CopyOutRefused('the copy-out ran past its bound');
    throw error;
  }
}

/** `bytes` as a one-chunk stream, a call's standard input. */
async function* once(bytes: Buffer): AsyncIterable<Uint8Array> {
  await Promise.resolve();
  yield bytes;
}

/** The bytes of objects `count-objects -v` reports: loose and packed. */
function objectBytes(out: string): number {
  const field = (name: string): number => {
    const line = out.split('\n').find((l) => l.startsWith(`${name}: `));
    return Number(line?.slice(name.length + 2) ?? 0);
  };
  return (field('size') + field('size-pack')) * KIB;
}

/**
 * A name as R23 compares it, the lead's call of 2026-11-26: APFS, where the result is delivered, matches names ignoring
 * case and Unicode normalisation, so `AGENTſ.md` is found as AGENTS.md and `Node_Modules` as node_modules. Applied to
 * both sides of every comparison; where it folds more than APFS does, a path is flagged, which keeps the commits as a
 * file and refuses nothing.
 */
export function fold(name: string): string {
  return name.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC');
}

/** `path` folded component by component, so the folding of one name never moves a `/`. */
function foldPath(path: string): string {
  return path.split('/').map(fold).join('/');
}

/** R23: why a changed path is flagged, or undefined. `mode` is its mode in the tip, when it has one. */
export function flagReason(path: string, mode: string | undefined): string | undefined {
  const parts = path.split('/');
  const folded = parts.map(fold);
  const last = folded.at(-1) ?? '';
  if (mode === '120000') return 'a symbolic link';
  if (mode === '160000') return 'a gitlink';
  if (last === GITMODULES || last === GITATTRIBUTES) return `${parts.at(-1) ?? ''} changes how git reads the tree`;
  if (folded.some((p) => p.startsWith('.'))) return 'a path component beginning with "."';
  if (folded.includes(NODE_MODULES)) return 'under node_modules/';
  const opened = ', which another program runs or follows when the folder is opened';
  if (folded.join('/') === MISE_CONFIG) return `${path}${opened}`;
  return FLAGGED_NAMES.has(last) ? `${parts.at(-1) ?? ''}${opened}` : undefined;
}

const GITMODULES = fold('.gitmodules');
const GITATTRIBUTES = fold('.gitattributes');
const NODE_MODULES = fold('node_modules');
const MISE_CONFIG = foldPath('mise/config.toml');
/** R23's names, folded. */
const FLAGGED_NAMES = new Set(
  [
    'opencode.json',
    'opencode.jsonc',
    'mise.toml',
    'mise.local.toml',
    'AGENTS.md',
    'CLAUDE.md',
    'CLAUDE.local.md',
    'GEMINI.md',
  ].map(fold),
);

/** One entry of a tree: its mode and its object. */
interface TreeEntry {
  readonly mode: string;
  readonly object: string;
}

/** The link search's step budget per copy-out (R23), the lead's figure. */
export const LINK_STEPS_MAX = 1_000_000;
/** How many steps the search takes between yields to the event loop, where the deadline is checked. */
const STEPS_PER_YIELD = 10_000;

/** The search's budget and the copy-out's deadline: a step past either halts it. */
class LinkBudget {
  private steps = 0;
  private sinceYield = 0;
  constructor(
    private readonly max: number,
    private readonly deadline: AbortSignal,
  ) {}

  /** Counts `n` steps; throws LinksHalted past the budget or once the deadline has passed. */
  spend(n = 1): void {
    this.steps += n;
    this.sinceYield += n;
    if (this.deadline.aborted) throw new LinksHalted(HALTED_DEADLINE);
    if (this.steps > this.max) throw new LinksHalted(HALTED_BUDGET);
  }

  /** Whether STEPS_PER_YIELD steps have passed since the last yield: the caller then awaits `pause`. */
  get due(): boolean {
    return this.sinceYield >= STEPS_PER_YIELD;
  }

  /** Yields to the event loop, where the deadline's timer can run, then checks the deadline. */
  async pause(): Promise<void> {
    this.sinceYield = 0;
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.spend(0);
  }
}

/** R23's reasons for the paths the link search did not reach. */
const HALTED_BUDGET = 'not followed through the symbolic links: the search passed its 1,000,000 steps';
const HALTED_DEADLINE = 'not followed through the symbolic links: the copy-out ran past its bound';

/** The search halted: every path not yet judged is flagged with `reason`. */
class LinksHalted extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'LinksHalted';
  }
}

/** The most bytes, and the most components, of a link target the search follows: macOS's PATH_MAX (R23). */
const TARGET_MAX = 1024;

/** A link's target, folded, by components; `absolute` when it starts at `/`. */
interface Target {
  readonly absolute: boolean;
  readonly parts: readonly string[];
}

/**
 * A tree's symbolic links, each keyed by its folded path: its target; each link, by its folded in-tree resolution, under
 * the names naming it; the links whose targets leave the tree; the links whose targets are longer than TARGET_MAX,
 * which the search does not follow; and the folder's real path, folded, by components.
 */
interface Links {
  readonly targets: ReadonlyMap<string, Target>;
  readonly byResolved: ReadonlyMap<string, readonly string[]>;
  readonly outside: readonly string[];
  readonly long: readonly string[];
  readonly root: readonly string[];
}

/** Where a path resolves: a folded path in the tree ('' its top), out of it, or into a loop past LINK_HOPS_MAX links. */
type Resolution = { readonly kind: 'in'; readonly path: string } | { readonly kind: 'out' } | { readonly kind: 'loop' };

/**
 * `done`'s path in the tree whose folded real path is `root`, or undefined when it is not in it. Its work is one step a
 * component of `done`, counted on `budget`.
 */
function inTree(done: readonly string[], root: readonly string[], budget: LinkBudget): string | undefined {
  budget.spend(done.length);
  if (done.length < root.length || root.some((c, i) => done[i] !== c)) return undefined;
  return done.slice(root.length).join('/');
}

/**
 * `path` (in the tree) resolved through `links` as POSIX resolves it, from the folder's real path: each folded component
 * in turn, a link's target read from the link's folder or, absolute, from `/`, and `..` taken after the links before it.
 * A target that leaves the tree and comes back into it (`../repo/cfg`, or the folder's own absolute path) is followed
 * back in; what is outside the tree is not read, so a path that ends outside it is `out`.
 */
async function resolveInTree(path: string, links: Links, budget: LinkBudget): Promise<Resolution> {
  const done = [...links.root];
  const todo = foldPath(path).split('/').reverse();
  budget.spend(todo.length);
  let hops = 0;
  for (let part = todo.pop(); part !== undefined; part = todo.pop()) {
    if (budget.due) await budget.pause();
    budget.spend();
    if (part === '' || part === '.') continue;
    if (part === '..') {
      done.pop();
      continue;
    }
    if (!follow(part, done, todo, links, budget)) continue;
    hops += 1;
    if (hops > LINK_HOPS_MAX) return { kind: 'loop' };
  }
  const resolved = inTree(done, links.root, budget);
  return resolved === undefined ? { kind: 'out' } : { kind: 'in', path: resolved };
}

/**
 * One component `part` of a resolution: pushed onto `done`, or, when `done` with it names a link in the tree, replaced
 * by the link's target, pushed onto `todo` (from `/` when it is absolute). Whether a link was followed.
 */
function follow(part: string, done: string[], todo: string[], links: Links, budget: LinkBudget): boolean {
  done.push(part);
  const key = inTree(done, links.root, budget);
  const target = key === undefined ? undefined : links.targets.get(key);
  if (target === undefined) return false;
  done.pop();
  if (target.absolute) done.length = 0;
  budget.spend(target.parts.length);
  for (let i = target.parts.length - 1; i >= 0; i -= 1) todo.push(target.parts[i] ?? '');
  return true;
}

/**
 * R23's name reason of `path` or of the first folder above it that has one, as flagReason gives it: whether it is or is
 * under a flagged path. One pass over the components, each step counted on `budget`: at the first folder with a
 * reason, no component before it has one, so only its last component and `mise/config.toml` are new.
 */
function underFlagged(path: string, budget: LinkBudget): string | undefined {
  const parts = path.split('/');
  budget.spend(parts.length);
  for (let n = 0; n < parts.length; n += 1) {
    const reason = lastReason(parts.slice(0, n + 1), fold(parts[n] ?? ''), n === 1 && fold(parts[0] ?? '') === 'mise');
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/** flagReason's reason for a path none of whose folders has one: its last component `last`, folded, decides. */
function lastReason(parts: readonly string[], last: string, underMise: boolean): string | undefined {
  const name = parts.at(-1) ?? '';
  if (last === GITMODULES || last === GITATTRIBUTES) return `${name} changes how git reads the tree`;
  if (last.startsWith('.')) return 'a path component beginning with "."';
  if (last === NODE_MODULES) return 'under node_modules/';
  const opened = ', which another program runs or follows when the folder is opened';
  if (underMise && `mise/${last}` === MISE_CONFIG) return `${parts.join('/')}${opened}`;
  return FLAGGED_NAMES.has(last) ? `${name}${opened}` : undefined;
}

/**
 * `targets` (each link's path to its target) indexed as Links, from the folder's real path `folder`. A link that loops
 * names no path, here or on the host; one that leaves the tree is kept in `outside`, since what it reads on the host,
 * outside the tree, is not known here.
 */
async function indexLinks(targets: ReadonlyMap<string, string>, folder: string, budget: LinkBudget): Promise<Links> {
  const byResolved = new Map<string, string[]>();
  const outside: string[] = [];
  const long: string[] = [];
  const folded = new Map<string, Target>();
  for (const [link, target] of targets) {
    if (budget.due) await budget.pause();
    budget.spend();
    if (Buffer.byteLength(target) > TARGET_MAX) {
      long.push(link);
      continue;
    }
    const parts = target.split('/');
    budget.spend(parts.length);
    if (parts.length > TARGET_MAX) long.push(link);
    else folded.set(foldPath(link), { absolute: target.startsWith('/'), parts: parts.map(fold) });
  }
  const links: Links = {
    targets: folded,
    byResolved,
    outside,
    long,
    root: foldPath(folder)
      .split('/')
      .filter((c) => c !== ''),
  };
  for (const link of targets.keys()) {
    if (!folded.has(foldPath(link))) continue;
    const resolved = await resolveInTree(link, links, budget);
    if (resolved.kind === 'in') byResolved.set(resolved.path, [...(byResolved.get(resolved.path) ?? []), link]);
    if (resolved.kind === 'out') outside.push(link);
  }
  return links;
}

/**
 * R23 through one tree's links: why the changed `path` is flagged, or undefined. Flagged when, resolved through the links,
 * it is or is under a flagged path, or loops or leaves the tree; or when another name reads it through a link (`.vscode`
 * -> `cfg` makes `cfg/tasks.json` read as `.vscode/tasks.json`) and that name is or is under a flagged path.
 */
async function throughLinks(path: string, links: Links, budget: LinkBudget): Promise<string | undefined> {
  if (links.targets.size === 0) return undefined;
  const forward = await resolveInTree(path, links, budget);
  if (forward.kind !== 'in') return UNRESOLVED;
  const direct = forward.path === foldPath(path) ? undefined : underFlagged(forward.path, budget);
  if (direct !== undefined) return `read as ${forward.path} through a symbolic link: ${direct}`;
  return readAs(path, links, budget);
}

/**
 * Why a name that reads `path` through the links is or is under a flagged path, or undefined. Names are followed link
 * by link, each link once in a chain (a second use adds no component a flag reads); a path with more than ALIASES_MAX of
 * them, or a chain longer than LINK_HOPS_MAX, is flagged unread.
 */
async function readAs(path: string, links: Links, budget: LinkBudget): Promise<string | undefined> {
  const seen = new Set([path]);
  const stack: AliasChain[] = [{ name: path, used: new Set() }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    if (budget.due) await budget.pause();
    if (item.used.size > LINK_HOPS_MAX) return UNRESOLVED;
    for (const next of aliases(item, links, seen, budget)) {
      const reason = underFlagged(next.name, budget);
      if (reason !== undefined) return `read as ${next.name} through a symbolic link: ${reason}`;
      if (seen.size > ALIASES_MAX) return UNRESOLVED;
      stack.push(next);
    }
  }
  return undefined;
}

/** A name a changed path is read by, and the links followed to it. */
interface AliasChain {
  readonly name: string;
  readonly used: ReadonlySet<string>;
}

/**
 * The names not yet `seen` that read `item.name` through one more link, one the chain has not used, resolving to it or
 * to a folder above it; each is added to `seen`.
 */
function aliases(item: AliasChain, links: Links, seen: Set<string>, budget: LinkBudget): readonly AliasChain[] {
  const parts = item.name.split('/');
  const folded = parts.map(fold);
  const out: AliasChain[] = [];
  budget.spend(parts.length);
  for (let n = 0; n <= parts.length; n += 1) {
    budget.spend(n + 1);
    const named = (links.byResolved.get(folded.slice(0, n).join('/')) ?? []).filter((l) => !item.used.has(l));
    for (const link of named) {
      budget.spend(parts.length + 1);
      const name = [link, ...parts.slice(n)].join('/');
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, used: new Set([...item.used, link]) });
    }
  }
  return out;
}

/**
 * Why every change is flagged through a link of `links` that leaves the tree, or undefined: the first such link that is,
 * or is read by a name that is, at or under a flagged path. Outside the tree the host may lead it back into the folder.
 */
async function outsideReason(links: Links, budget: LinkBudget): Promise<string | undefined> {
  const [long] = links.long;
  if (long !== undefined) return `may be read through ${long}, ${LONG_LINK}`;
  for (const link of links.outside) {
    const reason = underFlagged(link, budget) ?? (await readAs(link, links, budget));
    if (reason !== undefined) return `may be read through ${link}, a symbolic link that leaves the tree: ${reason}`;
  }
  return undefined;
}

/** Why a link longer than TARGET_MAX flags every change: the search does not follow it, and no host link is longer. */
const LONG_LINK = 'a symbolic link whose target is over 1,024 bytes or components, which the search does not follow';

/** The two trees a change is judged in: each path's entry, and its links. */
interface Trees {
  readonly base: ReadonlyMap<string, TreeEntry>;
  readonly tip: ReadonlyMap<string, TreeEntry>;
  readonly baseLinks: ReadonlyMap<string, string>;
  readonly tipLinks: ReadonlyMap<string, string>;
}

/** R23 by name and mode alone: a changed path's mode at the tip, then at the base. */
function nameReason(path: string, trees: Trees): string | undefined {
  return flagReason(path, trees.tip.get(path)?.mode) ?? flagReason(path, trees.base.get(path)?.mode);
}

/**
 * R23 for every changed path: by name and mode, then through the tip's links and the base's, then through a link that
 * leaves the tree or is longer than TARGET_MAX. A step is one component's work; the search checks the deadline at
 * every step and yields to the event loop every STEPS_PER_YIELD steps, in resolveInTree, indexLinks and readAs, so a
 * deadline's timer runs within that many steps. At the first step past LINK_STEPS_MAX or past the deadline, every
 * path not yet judged is flagged with that reason.
 */
async function judge(paths: readonly string[], trees: Trees, props: CheckProps): Promise<readonly FlaggedPath[]> {
  const flagged: FlaggedPath[] = [];
  const budget = new LinkBudget(props.linkStepsMax ?? LINK_STEPS_MAX, props.deadline);
  let at = 0;
  try {
    const tip = await indexLinks(trees.tipLinks, props.task.folder, budget);
    const base = await indexLinks(trees.baseLinks, props.task.folder, budget);
    const outside = (await outsideReason(tip, budget)) ?? (await outsideReason(base, budget));
    for (; at < paths.length; at += 1) {
      const path = paths[at] ?? '';
      budget.spend(0);
      const reason =
        nameReason(path, trees) ??
        (await throughLinks(path, tip, budget)) ??
        (await throughLinks(path, base, budget)) ??
        outside;
      if (reason !== undefined) flagged.push({ path, reason });
    }
  } catch (error) {
    if (!(error instanceof LinksHalted)) throw error;
    for (const path of paths.slice(at)) flagged.push({ path, reason: nameReason(path, trees) ?? error.reason });
  }
  return flagged;
}

/** The flagged paths and the added ones, from `diff --no-renames --name-status -z` and both trees. */
async function changes(
  props: CheckProps,
  temp: string,
  tip: string,
  trees: Trees,
): Promise<{ readonly flagged: readonly FlaggedPath[]; readonly added: readonly string[] }> {
  const diff = await inTemp(props, temp, ['diff', '--no-renames', '--name-status', '-z', props.task.base, tip]);
  if (diff.code !== 0) throw new CopyOutRefused('the result cannot be compared with the base', diff.stderr);
  const fields = diff.out.split('\0');
  const paths: string[] = [];
  const added: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const path = fields[i + 1] ?? '';
    if (fields[i] === 'A') added.push(path);
    paths.push(path);
  }
  return { flagged: await judge(paths, trees, props), added };
}

/** The tip's or the base's tree: each path's mode and object. */
async function treeEntries(
  props: CheckProps,
  temp: string,
  commit: string,
  which: 'tip' | 'base',
): Promise<ReadonlyMap<string, TreeEntry>> {
  const tree = await inTemp(props, temp, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  if (tree.code !== 0) throw new CopyOutRefused(`the ${which}'s tree cannot be listed`, tree.stderr);
  return new Map(
    tree.out
      .split('\0')
      .filter((e) => e !== '')
      .map((e) => {
        const [mode = '', , object = ''] = e.slice(0, e.indexOf('\t')).split(' ');
        return [e.slice(e.indexOf('\t') + 1), { mode, object }];
      }),
  );
}

/** The symbolic links of `entries` (mode 120000), each target read by one `cat-file --batch`. */
async function linkTargets(
  props: CheckProps,
  temp: string,
  entries: ReadonlyMap<string, TreeEntry>,
): Promise<ReadonlyMap<string, string>> {
  const links = [...entries].filter(([, e]) => e.mode === '120000');
  if (links.length === 0) return new Map();
  const input = Buffer.from(links.map(([, e]) => `${e.object}\n`).join(''));
  const batch = await inTemp(props, temp, ['cat-file', '--batch'], false, input);
  if (batch.code !== 0) throw new CopyOutRefused("the tree's symbolic links cannot be read", batch.stderr);
  const targets = new Map<string, string>();
  let at = 0;
  for (const [path, entry] of links) {
    const eol = batch.raw.indexOf(0x0a, at);
    const [object, type, size] = batch.raw
      .subarray(at, eol < 0 ? at : eol)
      .toString('latin1')
      .split(' ');
    if (eol < 0 || object !== entry.object || type !== 'blob' || size === undefined)
      throw new CopyOutRefused(
        "the tree's symbolic links cannot be read",
        `${path}: ${String(object)} ${String(type)}`,
      );
    at = eol + 1 + Number(size) + 1;
    targets.set(path, batch.raw.subarray(eol + 1, at - 1).toString('utf8'));
  }
  return targets;
}

/** R20's checks of `result` (in the task's folder) in a temporary repository: the checked result, or CopyOutRefused. */
export async function checkResult(props: CheckProps): Promise<CheckedResult> {
  const { task } = props;
  const result = join(task.dir, RESULT_BUNDLE);
  const header = await bundleHeader(result);
  if (header.prerequisites.length !== 1 || header.prerequisites[0] !== task.base)
    throw new CopyOutRefused('its only prerequisite must be the base', header.prerequisites.join(' '));
  const ref = `refs/heads/${task.branch}`;
  const [only] = header.refs;
  const tip = only?.split(' ')[0] ?? '';
  if (header.refs.length !== 1 || only !== `${tip} ${ref}`)
    throw new CopyOutRefused(`its only ref must be ${ref}`, header.refs.join('\n'));
  const temp = await mkdtemp(join(props.tempRoot, 'copy-out-'));
  try {
    await inTemp(props, temp, ['init', '-q', '--bare']);
    const base = await inTemp(
      props,
      temp,
      ['fetch', '-q', '--no-tags', '--no-write-fetch-head', join(task.dir, BASE_BUNDLE), ref],
      true,
    );
    if (base.code !== 0) throw new CopyOutRefused('the base bundle cannot be read', base.stderr);
    const verify = await inTemp(props, temp, ['bundle', 'verify', '-q', result]);
    if (verify.code !== 0) throw new CopyOutRefused('the bundle does not verify', verify.stderr);
    const before = objectBytes((await inTemp(props, temp, ['count-objects', '-v'])).out);
    const fetched = await inTemp(props, temp, ['fetch', '-q', '--no-tags', result, `${ref}:${ref}`], true);
    if (fetched.code !== 0) throw new CopyOutRefused("the bundle's objects do not pass git's checks", fetched.stderr);
    const after = objectBytes((await inTemp(props, temp, ['count-objects', '-v'])).out);
    const descends = await inTemp(props, temp, ['merge-base', '--is-ancestor', task.base, tip]);
    if (descends.code !== 0) throw new CopyOutRefused('the tip does not descend from the base', descends.stderr);
    const tipTree = await treeEntries(props, temp, tip, 'tip');
    if (tipTree.size > TREE_MAX_ENTRIES)
      throw new CopyOutRefused(`the tip's tree has more than 100,000 entries (${String(tipTree.size)})`);
    if (after - before > (props.fetchedMaxBytes ?? FETCHED_MAX_BYTES))
      throw new CopyOutRefused(`the fetched objects take more than 2 GiB (${String(after - before)} bytes)`);
    const count = await inTemp(props, temp, ['rev-list', '--count', `${task.base}..${tip}`]);
    const baseTree = await treeEntries(props, temp, task.base, 'base');
    const trees: Trees = {
      base: baseTree,
      tip: tipTree,
      baseLinks: await linkTargets(props, temp, baseTree),
      tipLinks: await linkTargets(props, temp, tipTree),
    };
    return { tip, commits: Number(count.out.trim()), ...(await changes(props, temp, tip, trees)), temp };
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}
