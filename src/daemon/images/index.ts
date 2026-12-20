// Staging an agent's docker build context. The context holds exactly what the
// image contains — the agent's Dockerfile, its tool manifest (image.json), the compiled JS it runs (its own and, for
// each image its image.json `includes`, that image's compiled folder alone), and the
// runtime files of the npm packages the agent SDK imports (the OpenTelemetry
// packages, docs/plans/archive/otel-traces.md R13) — so the source digest over the
// staged files is a true fingerprint of the image (AGENTS.md §3: a stale label
// means a rebuild, never a reuse). The packages come from dist/agent-packages/,
// which `npm run build` makes from a clean offline install of package-lock.json
// (tools/agent-packages/build.mts; docs/plans/archive/debt-paydown.md R10, R11): an image
// build never runs npm or reaches the network, and never copies the checkout's
// node_modules.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ImageSpec } from '../container-runtime/index.js';
import type { ImageDefinition } from '../definitions/index.js';
import { present } from '../../shared/assert-present.js';
import { byCodeUnit } from '../../shared/order.js';
import type { VendorFile } from '../../shared/tools.js';
import { stageVendorFiles, VendorStagingUnwired, type VendorStaging } from './vendor.js';

/** The label an image implementing the per-user erase mode carries (docs/plans/archive/agent-persistence.md R1, R16). */
export const ERASE_USER_LABEL = 'asha.erase-user';
/** The label naming the layout version of the state an image keeps (R12). */
export const STATE_SCHEMA_LABEL = 'asha.state-schema';

/** The labels the build stamps from image.json, besides asha.source: `asha.erase-user=true` and `asha.state-schema=<n>`, each only when declared. */
export function imageLabels(image: Pick<ImageDefinition, 'manifest'>): Record<string, string> {
  return {
    ...(image.manifest.eraseUser ? { [ERASE_USER_LABEL]: 'true' } : {}),
    ...(image.manifest.stateSchema === null ? {} : { [STATE_SCHEMA_LABEL]: String(image.manifest.stateSchema) }),
  };
}

/** How long each phase of a staging took, in ms (debt D322: a slow staging names its phase). */
interface StagingPhasesMs {
  /** The context's source files listed: the Dockerfile, compiled JS, manifests and agent packages, each checked. */
  readonly sources: number;
  /** Their sha256s read and the source digest computed. */
  readonly digest: number;
  /** The digest's folder made (copied, checked, made immutable, renamed); 0 when it was already there. */
  readonly materialize: number;
}

export interface StagedImage {
  readonly spec: ImageSpec;
  readonly phasesMs: StagingPhasesMs;
  /** The agent packages the context holds under app/node_modules: their file count and bytes (debt D322). */
  readonly agentPackages: { readonly files: number; readonly bytes: number };
  /** Gives back this launch's hold on the context, which stays staged for the next launch of the same digest. */
  cleanup(): Promise<void>;
}

/** A compiled input the image needs does not exist. */
export class ImageSourceMissing extends Error {
  // A plain field, not a parameter property: tools/release/pack.mts loads this file with Node's type stripping.
  readonly path: string;
  constructor(path: string) {
    super(
      `${path} does not exist: this asha installation is incomplete; reinstall it (brew reinstall asha) or, in a checkout, run \`npm run build\`; if this daemon was started by an earlier asha (after brew upgrade asha), run asha --stop and retry`,
    );
    this.name = 'ImageSourceMissing';
    this.path = path;
  }
}

/** package-lock.json cannot say what the agent packages are: a dependency it does not hold, or one marked dev. */
export class AgentPackagesInvalid extends Error {
  constructor(message: string) {
    super(`package-lock.json: ${message}`);
    this.name = 'AgentPackagesInvalid';
  }
}

interface LockEntry {
  readonly version?: string;
  readonly dev?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

/**
 * The production closure of package.json's `dependencies`, as the lockfile's
 * paths (`node_modules/@opentelemetry/api`, …), sorted: each dependency, and
 * everything it reaches through `dependencies` and non-optional
 * `peerDependencies`, resolved the way Node does (nearest node_modules up the
 * tree). Throws AgentPackagesInvalid for a package the lockfile does not
 * hold, or one it marks dev.
 */
export async function agentPackagePaths(root: string): Promise<string[]> {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, LockEntry>;
  };
  const packages = lock.packages;
  if (packages === undefined)
    throw new AgentPackagesInvalid('has no "packages" (lockfileVersion 2 or later is required)');
  const resolve = (from: string, name: string): string => {
    for (let base = from; ;) {
      const prefix = base === '' ? '' : `${base}/`;
      const candidate = `${prefix}node_modules/${name}`;
      if (packages[candidate] !== undefined) return candidate;
      if (base === '')
        throw new AgentPackagesInvalid(`${name}, needed by ${from === '' ? 'package.json' : from}, is not in it`);
      const cut = base.lastIndexOf('/node_modules/');
      base = cut < 0 ? '' : base.slice(0, cut);
    }
  };
  const found = new Set<string>();
  const visit = (path: string): void => {
    if (found.has(path)) return;
    const entry = present(packages[path], `packages[${JSON.stringify(path)}]`);
    if (entry.dev === true)
      throw new AgentPackagesInvalid(`${path} is marked dev, but an agent image needs it at run time`);
    found.add(path);
    const peers = Object.keys(entry.peerDependencies ?? {}).filter(
      (name) => entry.peerDependenciesMeta?.[name]?.optional !== true,
    );
    for (const name of [...Object.keys(entry.dependencies ?? {}), ...peers]) visit(resolve(path, name));
  };
  for (const name of Object.keys(manifest.dependencies ?? {})) visit(resolve('', name));
  return [...found].sort(byCodeUnit);
}

/** Only what runs: no source maps, no type declarations, no ESM builds (Node loads each package's CommonJS build). */
function isRuntimeFile(source: string): boolean {
  const name = basename(source);
  // A nested node_modules is not copied whole: its packages in the closure are copied at their own paths.
  return (
    !name.endsWith('.map') && !name.endsWith('.d.ts') && name !== 'esm' && name !== 'esnext' && name !== 'node_modules'
  );
}

/**
 * Copies the runtime files of agentPackagePaths(root) from root's node_modules to the same paths under destRoot:
 * what an agent image holds, and what a release ships (tools/release/pack.mts), from this one function. Refuses a
 * package whose installed version is not the lockfile's, so a stale node_modules never reaches an image.
 */
export async function copyAgentPackages(root: string, destRoot: string): Promise<readonly string[]> {
  const paths = await checkedAgentPackages(root);
  for (const path of paths) {
    await cp(join(root, path), join(destRoot, path), { recursive: true, filter: isRuntimeFile });
  }
  return paths;
}

/** agentPackagePaths(root), each checked present and installed at its locked version (copyAgentPackages' refusals). */
async function checkedAgentPackages(root: string): Promise<readonly string[]> {
  for (const file of ['package.json', 'package-lock.json']) await requireSource(join(root, file));
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, LockEntry>;
  };
  const paths = await agentPackagePaths(root);
  for (const path of paths) {
    await requireSource(join(root, path));
    await requireSource(join(root, path, 'package.json'));
    const installed = (JSON.parse(await readFile(join(root, path, 'package.json'), 'utf8')) as { version?: unknown })
      .version;
    const locked = present(lock.packages[path], `lock.packages[${JSON.stringify(path)}]`).version;
    if (installed !== locked) {
      throw new AgentPackagesInvalid(
        `${path} is installed at ${String(installed)} but locked at ${String(locked)}; run npm ci`,
      );
    }
  }
  return paths;
}

/**
 * The staged contexts under one staging folder that a launch holds (debt D322): a prune never removes one held. One
 * per staging folder, owned by whoever stages into it (the supervisor; the thumbnail image's wiring), never global.
 */
export class StagedContexts {
  readonly #held = new Map<string, number>();

  /** One more launch holds `dir`. */
  hold(dir: string): void {
    this.#held.set(dir, (this.#held.get(dir) ?? 0) + 1);
  }

  /** A launch that held `dir` is done with it. */
  release(dir: string): void {
    const count = present(this.#held.get(dir), `a hold on ${dir}`);
    if (count === 1) this.#held.delete(dir);
    else this.#held.set(dir, count - 1);
  }

  /** Whether any launch holds `dir`. */
  isHeld(dir: string): boolean {
    return this.#held.has(dir);
  }
}

export interface StageAgentImageProps {
  /** Repo root: holds dist/. */
  readonly root: string;
  readonly image: Pick<ImageDefinition, 'name' | 'dir' | 'repository' | 'manifest'>;
  /** The folder the staged contexts are kept in, one per image and source digest. */
  readonly stagingParent: string;
  /** Which of them a launch holds, so a prune never removes one in use. */
  readonly contexts: StagedContexts;
  /** The download cache and downloader for an image that vendors files (docs/plans/archive/coding-agent.md R5). */
  readonly vendor?: VendorStaging;
  /** Reads a file as a stream of chunks (a test counts the reads); the real one by default. */
  readonly read?: FileReader;
  /** The clock each phase is timed on, in ms; `Date.now` by default (a test gives its own). */
  readonly now?: () => number;
  /**
   * Aborted when the daemon stops: the staging gives up before its next file is read for the digest, before its next
   * copy of its own files, before each vendored file is asked for, while one is downloaded or checked, and before it
   * checks and renames what it copied, throwing the signal's reason and leaving no folder of its own behind, nor a part
   * of a download in the cache (chat plan, leftover 17; the vendored files, review of the Part 1 fix wave). The copy in
   * hand, and the agent packages' once begun, are finished first.
   */
  readonly signal?: AbortSignal;
}

const execFileAsync = promisify(execFile);

/** A staged context's folder name: the image's name and its source digest's hex. */
const contextFolder = (imageName: string, digest: string): string =>
  `ctx-${imageName}-${digest.slice('sha256:'.length)}`;

/** One file the context holds: its path in the context (`/`-separated) and the source file it is copied from. */
interface ContextFile {
  readonly path: string;
  readonly from: string;
}

/**
 * Stages an image's build context (debt D322). Its source digest is computed from the source files under their
 * context paths, which is the digest of the staged folder by construction (and checked when the folder is made), so a
 * warm launch copies nothing: the folder for that digest, `ctx-<image>-<hex>`, is made once — written to a temporary
 * folder, checked against the digest, made immutable, then renamed into place — and reused by every later launch.
 * Nothing writes to it after: a build only reads it, and no container mounts it. Each launch holds its folder until
 * `cleanup`; making a new digest's folder removes the image's other folders that no launch holds.
 */
export async function stageAgentImage(props: StageAgentImageProps): Promise<StagedImage> {
  const { root, image, contexts, stagingParent } = props;
  const copies: readonly (readonly [string, string])[] = [
    [join(image.dir, 'Dockerfile'), 'Dockerfile'],
    [join(root, 'dist', 'src', 'shared'), 'app/src/shared'],
    [join(root, 'dist', 'src', 'agent-sdk'), 'app/src/agent-sdk'],
    [join(root, 'dist', 'images', image.name), `app/images/${image.name}`],
    // The compiled folder, and nothing else, of each image this one includes (image.json's `includes`): its manifest,
    // Dockerfile and vendored files are not staged, and nor is what it includes itself. Every file of it is in the digest.
    ...(image.manifest.includes ?? []).map((name): readonly [string, string] => [
      join(root, 'dist', 'images', name),
      `app/images/${name}`,
    ]),
    // The manifest: the agent checks at start that it implements exactly the tools declared (agent-tools R1).
    [join(image.dir, 'image.json'), `app/images/${image.name}/image.json`],
    // An image running its own agent loop ships that loop's managed configuration (docs/plans/archive/coding-agent.md R8).
    ...(image.manifest.loopTools === undefined ? [] : [[join(image.dir, 'opencode.json'), 'opencode.json'] as const]),
  ];
  // The vendored files, checked against their pins when the folder is made, each pin's sha256 in the digest (R5).
  const vendored = image.manifest.vendor ?? [];
  if (vendored.length > 0 && props.vendor === undefined) throw new VendorStagingUnwired(image.name);
  const now = props.now ?? Date.now;
  const started = now();
  const files: ContextFile[] = [];
  for (const [from, to] of copies) {
    await requireSource(from);
    files.push(...(await sourceFiles(from, to, () => true)));
  }
  // The agent packages from the build's clean install of the lockfile (tools/agent-packages/build.mts), never the
  // checkout's node_modules, where a stray or edited file would reach the image (debt-paydown R11, D22).
  const packagesRoot = join(root, 'dist', 'agent-packages');
  await requireSource(packagesRoot);
  const packages: ContextFile[] = [];
  for (const path of await checkedAgentPackages(packagesRoot)) {
    packages.push(...(await sourceFiles(join(packagesRoot, path), `app/${path}`, isRuntimeFile)));
  }
  const listed = now();
  const hashes = new Map<string, string>();
  let packageBytes = 0;
  for (const file of [...files, ...packages]) {
    // The stop ends the reading at the next file: the digest of a launch that will not go on is not needed.
    props.signal?.throwIfAborted();
    const { sha256, bytes } = await hashed(file.from, props.read ?? streamFile);
    hashes.set(file.path, sha256);
    if (file.path.startsWith('app/node_modules/')) packageBytes += bytes;
  }
  for (const file of vendored) hashes.set(`vendor/${file.file}`, file.sha256);
  const sourceDigest = contextDigest(hashes);
  const digested = now();
  const contextDir = join(stagingParent, contextFolder(image.name, sourceDigest));
  contexts.hold(contextDir);
  try {
    if (!(await exists(contextDir))) {
      await materialize({ ...props, contextDir, sourceDigest, packagesRoot, copies, vendored });
      await pruneContexts(stagingParent, image.name, contexts);
    }
  } catch (error) {
    contexts.release(contextDir);
    throw error;
  }
  const materialized = now();
  return {
    spec: { repository: image.repository, contextDir, sourceDigest, labels: imageLabels(image) },
    phasesMs: { sources: listed - started, digest: digested - listed, materialize: materialized - digested },
    agentPackages: { files: packages.length, bytes: packageBytes },
    cleanup: () => {
      contexts.release(contextDir);
      return Promise.resolve();
    },
  };
}

/**
 * The files `from` holds (itself, when a file) under the context path `to`, as a recursive copy filtered by `keep`
 * copies them: a path any of whose names from `from` down `keep` refuses is left out, and only regular files count.
 */
async function sourceFiles(from: string, to: string, keep: (source: string) => boolean): Promise<ContextFile[]> {
  if (!keep(from)) return [];
  if (!(await stat(from)).isDirectory()) return [{ path: to, from }];
  const entries = await readdir(from, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((full) => {
      const names = relative(from, full).split(sep);
      return names.every((_, i) => keep(join(from, ...names.slice(0, i + 1))));
    })
    .map((full) => ({ path: `${to}/${relative(from, full).split(sep).join('/')}`, from: full }));
}

/** A file's sha256 and its length in bytes, read once as a stream. */
async function hashed(path: string, read: FileReader): Promise<{ readonly sha256: string; readonly bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of read(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

/** A staged folder whose files are not the digest computed from its sources: never reused, the launch refused. */
export class StagedContextMismatch extends Error {
  /** The digest the sources gave. */
  readonly expected: string;
  constructor(image: string, expected: string, actual: string) {
    super(`the context staged for ${image} has digest ${actual}, but its sources give ${expected}; nothing was kept`);
    this.name = 'StagedContextMismatch';
    this.expected = expected;
  }
}

/**
 * Makes `contextDir` atomically: copies into a temporary sibling named for this process, checks the copy against the
 * digest, makes it immutable, then renames it into place, so no launch ever sees a folder half made. A folder another
 * launch renamed into place first is kept, and this copy removed.
 */
async function materialize(
  props: StageAgentImageProps & {
    readonly contextDir: string;
    readonly sourceDigest: string;
    readonly packagesRoot: string;
    readonly copies: readonly (readonly [string, string])[];
    readonly vendored: readonly VendorFile[];
  },
): Promise<void> {
  const { image, contextDir, sourceDigest, signal } = props;
  const temp = join(
    props.stagingParent,
    `${TEMP_PREFIX}${image.name}-${String(process.pid)}-${randomBytes(6).toString('hex')}`,
  );
  try {
    await mkdir(temp, { recursive: true });
    for (const [from, to] of props.copies) {
      signal?.throwIfAborted();
      await cp(from, join(temp, ...to.split('/')), { recursive: true });
    }
    await copyAgentPackages(props.packagesRoot, join(temp, 'app'));
    if (props.vendored.length > 0) {
      const vendor = present(props.vendor, 'the vendor staging, checked before the digest');
      await stageVendorFiles(image.name, props.vendored, temp, vendor, props.read ?? streamFile, signal);
    }
    // Nothing is checked, made immutable or renamed into place once the stop has begun: the whole copy is removed below.
    signal?.throwIfAborted();
    const actual = await directoryDigest(temp);
    if (actual !== sourceDigest) throw new StagedContextMismatch(image.name, sourceDigest, actual);
    // Its contents first: a folder marked immutable cannot be renamed, so the folder itself is marked once in place.
    await makeImmutable((await readdir(temp)).map((name) => join(temp, name)));
    try {
      await rename(temp, contextDir);
    } catch (error) {
      // Another launch of the same digest renamed its folder into place first (refused as not empty, or as immutable):
      // that one is kept, and this copy removed below.
      if (await exists(contextDir)) return;
      throw error;
    }
    await makeImmutable([contextDir]);
  } finally {
    if (await exists(temp)) await removeStagedTree(temp);
  }
}

/** A temporary folder's name prefix: `.ctx-<image>-<pid>-<12 hex>`. */
const TEMP_PREFIX = '.ctx-';
/** How long one chflags over a staged folder may take: a few hundred files, well under a second when observed. */
const CHFLAGS_TIMEOUT_MS = 30_000;

/**
 * Marks each of `paths`, and every entry under each, immutable (macOS's `uchg` flag): no file can be written, added, removed or
 * renamed (debt D322). Not `chmod a-w`: a build copies each file's mode into the image, so a mode change would put a
 * different image under the same tag; the flag is not part of what a build copies.
 */
export async function makeImmutable(paths: readonly string[]): Promise<void> {
  await execFileAsync('chflags', ['-R', 'uchg', ...paths], { timeout: CHFLAGS_TIMEOUT_MS });
}

/**
 * Removes a folder that may hold staged contexts, immutable or not: the flag cleared first. A missing one is nothing to
 * remove, as `rm` with `force` (debt D322).
 */
export async function removeStagedTree(dir: string): Promise<void> {
  if (!(await exists(dir))) return;
  await execFileAsync('chflags', ['-R', 'nouchg', dir], { timeout: CHFLAGS_TIMEOUT_MS });
  await rm(dir, { recursive: true, force: true });
}

/**
 * Removes the image's staged folders no launch holds, other than the newest (the one just made, which the caller
 * holds), and the temporary folders of processes no longer running. Never one held: a launch building from an older
 * digest keeps it until its cleanup.
 */
async function pruneContexts(stagingParent: string, imageName: string, contexts: StagedContexts): Promise<void> {
  const own = ownFolders(imageName);
  for (const name of await readdir(stagingParent)) {
    const full = join(stagingParent, name);
    if (own.staged.test(name) && !contexts.isHeld(full)) await removeStagedTree(full);
    const temp = own.temp.exec(name);
    if (temp !== null && !isAlive(Number(temp[1]))) await removeStagedTree(full);
  }
}

/**
 * The exact names of one image's folders: `ctx-<image>-<64 hex>` and `.ctx-<image>-<pid>-<12 hex>`, so that `coding`
 * never matches `coding-team-member`'s (the completion review of node-24-upgrade, F2, 2026-12-01).
 */
function ownFolders(imageName: string): { readonly staged: RegExp; readonly temp: RegExp } {
  const name = imageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    staged: new RegExp(`^ctx-${name}-[0-9a-f]{64}$`),
    temp: new RegExp(`^\\.ctx-${name}-(\\d+)-[0-9a-f]{12}$`),
  };
}

/** Whether a process with this pid is running (signal 0 checks without sending). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether `path` names an entry, not followed if a link. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function requireSource(path: string): Promise<void> {
  try {
    await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ImageSourceMissing(path);
    throw error;
  }
}

/** Reads a file as a stream of chunks: what every hash here reads through, so a test can count the reads (A35). */
export type FileReader = (path: string) => AsyncIterable<Buffer>;

/** The real reader: a stream, never the whole file in memory (docs/plans/archive/extension-modules.md R28, M18). */
export const streamFile: FileReader = (path) => createReadStream(path, { highWaterMark: 1 << 20 });

/** The sha256 of a file, read once as a stream. */
export async function sha256Of(path: string, read: FileReader = streamFile): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of read(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Every file's sha256 in a directory, each file read once, by its path relative to it (`/`-separated). */
export async function hashDirectory(dir: string, read: FileReader = streamFile): Promise<ReadonlyMap<string, string>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    files.set(relative(dir, full).split(sep).join('/'), await sha256Of(full, read));
  }
  return files;
}

/**
 * The source digest of a build context: sha256 over the sorted `relative path\0sha256(content)\n` lines of every file,
 * then — only when there are build arguments, so every digest without them is what it always was — one
 * `\0arg\0NAME=value\n` line per argument, sorted (extension-modules R28, E3: a changed argument is a new digest).
 */
export function contextDigest(
  files: ReadonlyMap<string, string>,
  buildArgs: Readonly<Record<string, string>> = {},
): string {
  const lines = [...files].map(([path, sha]) => `${path}\0${sha}\n`).sort(byCodeUnit);
  const args = Object.entries(buildArgs)
    .map(([name, value]) => `\0arg\0${name}=${value}\n`)
    .sort(byCodeUnit);
  return `sha256:${createHash('sha256')
    .update([...lines, ...args].join(''))
    .digest('hex')}`;
}

/** sha256 over the sorted `relative path\0sha256(content)\n` lines of every file, each streamed (and the build arguments, R28). */
export async function directoryDigest(dir: string, buildArgs: Readonly<Record<string, string>> = {}): Promise<string> {
  return contextDigest(await hashDirectory(dir), buildArgs);
}
