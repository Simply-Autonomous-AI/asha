// Installing and uninstalling a module (docs/plans/archive/extension-modules.md R1, R2, R4, R26, R28, R36), run by the CLI
// alone, never beside a daemon of the home, holding daemon.lock. Every check of R2, R4 and R26 applies alike to a
// module from this repository and to a separate package; nothing is downloaded. A command plugin's release archive is
// supplied by the user (`archive=`) and checked in R28's order before anything is written: the six pre-checks, then
// the summary and the confirmation, then a staging directory the copy is hashed in, promoted by rename — with an
// upgrade's crash-safe swap — and repaired by the next install if a run was killed. Then the image is built.

import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';

import { present } from '../../shared/assert-present.js';
import { hasErrno } from '../../shared/errno.js';
import { insideGitTree } from '../../shared/paths.js';
import {
  INSTALL_RECORD,
  MANIFEST_FILE,
  licencesOffAllowlist,
  offeredTools,
  parseModuleManifest,
  type Architecture,
  type ArchiveEntry,
  type CommandToolManifest,
  type ModelProviderManifest,
  type ModuleManifest,
  type TeamPackManifest,
  type ToolModuleManifest,
} from '../../shared/modules.js';
import { lockLicencesProblem, parseLock } from '../../shared/python-lock.js';
import { homebrewPrefixOf, hostBundleOf, kegOfVenv, realDir, renderEntitlements } from '../python/bundle.js';
import { checksDigestLine, envLock, envRepository, envSourceDigest } from '../python/env-image.js';
import { pythonWorkDir } from '../python/server.js';
import { hostToolPaths } from '../engine-store/index.js';
import { hashDirectory, streamFile } from '../images/index.js';
import { ModuleImages } from './images.js';
import { declaredHostModels } from './host-catalogue.js';
import { rungDownloads } from './ladder.js';
import {
  DefinitionError,
  Definitions,
  packEngineTools,
  parseCatalogueEntry,
  readEngines,
  type CatalogueEntry,
} from '../definitions/index.js';
import { packReader } from '../definitions/packs.js';
import { loadTeam, type Team } from '../definitions/teams.js';
import { loadRunModels, runModelsSummaryLines, RunModelsRefused, type LoadedRunModels } from '../run-models/index.js';
import { byCodeUnit } from '../../shared/order.js';
import { jsonVisible, visible } from '../../shared/visible.js';
import type { EnsuredImage, ImageSpec } from '../container-runtime/index.js';
import type { Logger } from '../log.js';
import type { CachedModel } from '../model-store/index.js';
import { sha256Of } from '../images/index.js';

/** The most a command plugin's archive may hold (R28 (6)): the bound R30 puts on one call's read set. */
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

/**
 * The most a module's module.json may hold, checked before it is read: 16 MiB lists the sha256 of over 100,000 files,
 * far past any module's, and bounds what one read of it holds in memory (the cleanup review's R1-DESIGN-012).
 */
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

/**
 * A refusal of the install, before anything under ASHA_HOME/modules/ was written. `usage`: an argument error (exit 2).
 * Its message is shown with every invisible or control character as its `\u` escape, as the summary is: a refusal
 * names what a module holds — a file's name, a lockfile's package, a Dockerfile's line, a licence, JSON's own excerpt
 * of a file — and the CLI prints it, so raw, a module could write terminal escapes there (the modules-install fix's
 * leftovers: a security fix).
 */
export class InstallRefused extends Error {
  constructor(
    message: string,
    readonly usage = false,
  ) {
    super(visible(message));
    this.name = 'InstallRefused';
  }
}

/** Where an install reports: progress lines, the summary, and the user's confirmation. */
export interface InstallIo {
  /** A line of progress (shown with --verbose). */
  progress(line: string): void;
  /** A warning, always shown: a repaired leftover. */
  warn(line: string): void;
  /** Prints the summary and asks; true only when the user confirmed (or --yes was given). */
  confirm(summary: string): Promise<boolean>;
}

export interface InstallProps {
  readonly source: string;
  readonly archive: string | undefined;
  /** The checkout or installation the daemon runs from: its engines/ are the harness's (docs/plans/archive/model-builds.md R27). */
  readonly root: string;
  /** ASHA_HOME and its modules directory. */
  readonly home: string;
  readonly modulesDir: string;
  readonly logger: Logger;
  readonly io: InstallIo;
  /** colima up, as a launch's container_runtime phase (R28), and the VM's `uname -m`. */
  readonly vm: { ensureRunning(): Promise<'ready' | 'started' | 'installed'>; vmArchitecture(): Promise<string> };
  /** Between the archive's checks and its staging copy: a test changes the file here (A34); production does nothing. */
  readonly beforeStaging: () => Promise<void>;
  /** agent-persistence R2's check, injected so a test can see it ran. */
  readonly insideGitTree: (path: string) => Promise<boolean>;
  /** One read of the archive's descriptor (`FileHandle.read`), injected so a test counts the bytes read (A34). */
  readonly readArchive: (handle: FileHandle, buffer: Buffer, length: number, position: number) => Promise<number>;
  /** The pack's runtime steps (3d-modeler R2 (c)): absent when the CLI composes none, or in a test of a pack without environments. */
  readonly packRuntime?: PackRuntime;
  /**
   * Whether the copy installed already is the one at `source`, asked after every check and before the summary: true
   * ends the install there, nothing asked, copied or built (`current` in its result). `--install-module` asks it, so
   * installing what is installed already is a plain success (the owner, 2026-12-01); absent, every install goes on.
   */
  readonly current?: (manifest: ModuleManifest) => Promise<boolean>;
}

/** The real read of an archive's descriptor. */
export const readHandle = async (
  handle: FileHandle,
  buffer: Buffer,
  length: number,
  position: number,
): Promise<number> => (await handle.read(buffer, 0, length, position)).bytesRead;

export interface Installed {
  readonly manifest: ModuleManifest;
  readonly dir: string;
  readonly upgraded: boolean;
  /** The copy installed already was this one (InstallProps.current): nothing was asked or changed. */
  readonly current?: true;
}

/** Repairs what a killed install left (R28), before anything else; each repair logged at warn and said. */
export async function repairLeftovers(modulesDir: string, logger: Logger, io: Pick<InstallIo, 'warn'>): Promise<void> {
  let names: string[];
  try {
    names = await readdir(modulesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (name.startsWith('.staging-') || name.startsWith('.removed-')) {
      await rm(join(modulesDir, name), { recursive: true, force: true });
      logger.warn('module.leftover_removed', { leftover: name });
      io.warn(`⚠ removed ${name}, which a killed install or uninstall left\n`);
      continue;
    }
    const replaced = /^\.replaced-([a-z][a-z0-9_]{0,31})-[0-9a-f]+$/.exec(name);
    if (replaced === null) continue;
    const id = present(replaced[1], 'the upgrade-interrupted id capture');
    if (names.includes(id)) {
      // Killed after the new version was promoted: the old one goes.
      await rm(join(modulesDir, name), { recursive: true, force: true });
      logger.warn('module.leftover_removed', { leftover: name, module: id });
      io.warn(`⚠ removed ${name}, the version an interrupted upgrade of ${id} replaced\n`);
    } else {
      // Killed between the two renames: the installed version is restored.
      await rename(join(modulesDir, name), join(modulesDir, id));
      await syncDir(modulesDir);
      logger.warn('module.upgrade_restored', { leftover: name, module: id });
      io.warn(`⚠ restored module ${id} from ${name}, which an interrupted upgrade left\n`);
    }
  }
}

/** fsync of a directory: its renames reach the disk before the next step (R28). */
async function syncDir(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** What a path is, for a refusal that names it (R28 (5)). */
function kindOf(mode: number): string {
  switch (mode & constants.S_IFMT) {
    case constants.S_IFLNK:
      return 'a symbolic link';
    case constants.S_IFIFO:
      return 'a FIFO';
    case constants.S_IFSOCK:
      return 'a socket';
    case constants.S_IFDIR:
      return 'a directory';
    case constants.S_IFCHR:
      return 'a character device';
    case constants.S_IFBLK:
      return 'a block device';
    default:
      return 'not a regular file';
  }
}

/**
 * A file the installer reads, refused unless it is a regular file of at most `cap.bytes` (R28 (5), (6)); every refusal
 * starts `✗ <name>:`. What it is comes first, from lstat, before any open: a link, a FIFO, a socket, a device or a
 * directory is refused naming what it is. (The modules-install fix's leftovers: an unreadable block device was opened
 * first, and failed the install with open's own EACCES, naming nothing.) It is then opened once without following a
 * link and without waiting on a FIFO, and fstat of that descriptor must say a regular file too, so a path swapped
 * after the lstat is refused alike. Its descriptor and the size fstat reported, to read no more than that. An error of
 * lstat or open but those (ENOENT, the caller names) is rethrown as it is.
 */
async function openRegular(
  path: string,
  name: string,
  cap: { readonly bytes: number; readonly shown: string },
): Promise<{ readonly handle: FileHandle; readonly size: number }> {
  const named = await lstat(path);
  if (!named.isFile()) throw new InstallRefused(`✗ ${name}: it is ${kindOf(named.mode)}, not a regular file`);
  let handle: FileHandle;
  try {
    // O_NONBLOCK: a FIFO opens at once rather than waiting for a writer, and is then refused by fstat.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // Swapped since the lstat for a link, or for a socket, which no open succeeds on, so fstat never sees one: ENXIO
    // on Linux, EOPNOTSUPP on macOS, known by its number ({@link hasErrno}; the cleanup unit-test review's R1-SEM-035).
    if ((error as NodeJS.ErrnoException).code === 'ELOOP')
      throw new InstallRefused(`✗ ${name}: it is a symbolic link, not a regular file`);
    if (hasErrno(error, 'ENXIO', 'EOPNOTSUPP'))
      throw new InstallRefused(`✗ ${name}: it is a socket, not a regular file`);
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new InstallRefused(`✗ ${name}: it is ${kindOf(stats.mode)}, not a regular file`);
    if (stats.size > cap.bytes)
      throw new InstallRefused(
        `✗ ${name}: it is ${String(stats.size)} bytes, over the cap of ${String(cap.bytes)} bytes (${cap.shown})`,
      );
    return { handle, size: stats.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** The checked archive: its descriptor, opened once without following a link, and the size fstat reported (R28 (5), (6)). */
interface CheckedArchive {
  readonly handle: FileHandle;
  readonly size: number;
  readonly entry: ArchiveEntry;
  readonly architecture: Architecture;
}

/** R28's archive checks (2)–(6), after (1) and the VM's architecture; refusals name what R28 says they name. */
async function checkArchive(props: InstallProps, manifest: CommandToolManifest): Promise<CheckedArchive> {
  props.io.progress(`› container_runtime: ${await props.vm.ensureRunning()}\n`);
  const arch = await props.vm.vmArchitecture();
  const listed = Object.keys(manifest.executable.archives);
  const entry = manifest.executable.archives[arch as Architecture];
  if (entry === undefined)
    throw new InstallRefused(
      `✗ command plugin ${manifest.id} lists no archive for this colima VM's architecture, ${arch}; it lists ${listed.join(', ')}`,
    );
  if (props.archive === undefined) {
    throw new InstallRefused(
      `✗ command plugin ${manifest.id} needs its release archive: download ${entry.url} (sha256 ${entry.sha256}) and install with archive=<the file>`,
    );
  }
  if (await props.insideGitTree(props.home)) {
    throw new InstallRefused(
      `✗ ASHA_HOME ${props.home} is inside a git working tree (it, or a directory above it, holds a .git entry): a command plugin's archive is never copied where it could be committed`,
    );
  }
  let opened;
  try {
    opened = await openRegular(props.archive, `archive=${props.archive}`, { bytes: MAX_ARCHIVE_BYTES, shown: '1 GiB' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A path under a regular file (ENOTDIR) does not exist either, as path= reads one (readManifestBytes); it failed
    // the install with lstat's own error (the cleanup unit-test review's R1-SEM-033).
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new InstallRefused(`✗ archive=${props.archive}: no such file`);
    throw error;
  }
  return { handle: opened.handle, size: opened.size, entry, architecture: arch as Architecture };
}

/** Every entry of a module directory, by its path, each a regular file or a directory (R4: no link, no special file). */
async function listDirectory(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      const path = relative(dir, full).split(sep).join('/');
      if (entry.isSymbolicLink())
        throw new InstallRefused(
          `✗ ${path} in the module directory is a symbolic link: a module holds only regular files`,
        );
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push(path);
      else throw new InstallRefused(`✗ ${path} in the module directory is not a regular file`);
    }
  };
  await walk(dir);
  return files.sort(byCodeUnit);
}

interface LockPackage {
  readonly integrity?: unknown;
  readonly hasInstallScript?: unknown;
  readonly version?: unknown;
}

/** Every lock package has an integrity hash, no install script, and a licence entry (helper of {@link checkPackages}). */
function checkLockPackages(
  packages: Record<string, LockPackage>,
  manifest: ToolModuleManifest | ModelProviderManifest,
): void {
  for (const [path, pkg] of Object.entries(packages)) {
    if (path === '') continue;
    if (typeof pkg.integrity !== 'string' || pkg.integrity === '')
      throw new InstallRefused(
        `✗ module ${manifest.id}: the package ${path} has no integrity hash in package-lock.json`,
      );
    if (pkg.hasInstallScript === true)
      throw new InstallRefused(
        `✗ module ${manifest.id}: the package ${path} has an install script (hasInstallScript), which a module may not carry`,
      );
    if (manifest.dependencies[path] === undefined)
      throw new InstallRefused(
        `✗ module ${manifest.id}: the package ${path} has no licence entry in module.json's dependencies`,
      );
  }
}

/** One node_modules package.json's licence field, against the manifest's entry (helper of {@link checkPackageJsonLicences}). */
async function checkPackageJsonLicence(
  source: string,
  manifest: ToolModuleManifest | ModelProviderManifest,
  file: string,
  pkgPath: string,
): Promise<void> {
  const declared = manifest.dependencies[pkgPath];
  let field: unknown;
  try {
    field = (JSON.parse((await readListed(source, file, manifest)).toString('utf8')) as { license?: unknown }).license;
  } catch (error) {
    // Only JSON's own error is a refusal, named, never a bare SyntaxError (R4; review of 2026-10-02, B-27); readListed's
    // refusal and an error reading the file are rethrown as they are (the cleanup unit-test review's R1-SEM-033).
    if (!(error instanceof SyntaxError)) throw error;
    throw new InstallRefused(`✗ module ${manifest.id}: ${file} does not read as JSON (${error.message})`);
  }
  if (declared === undefined)
    throw new InstallRefused(
      `✗ module ${manifest.id}: ${file} belongs to a package with no licence entry in module.json`,
    );
  if (field !== declared.id)
    throw new InstallRefused(
      `✗ module ${manifest.id}: ${file} says its licence is ${JSON.stringify(field)}, and module.json says ${declared.id}`,
    );
}

/** Every package.json the directory holds under node_modules: its licence field must be the manifest's entry's (helper of {@link checkPackages}). */
async function checkPackageJsonLicences(
  source: string,
  manifest: ToolModuleManifest | ModelProviderManifest,
): Promise<void> {
  for (const file of Object.keys(manifest.files)) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(file);
    if (m === null) continue;
    await checkPackageJsonLicence(source, manifest, file, present(m[1], 'the node_modules package path capture'));
  }
}

/** R4's checks of a JavaScript module's lockfile and its packages' licence fields, against its manifest. */
async function checkPackages(source: string, manifest: ToolModuleManifest | ModelProviderManifest): Promise<void> {
  if (!Object.hasOwn(manifest.files, 'package-lock.json'))
    throw new InstallRefused(
      `✗ module ${manifest.id}: its package-lock.json is not in its manifest's files (R1: a module carries its lockfile)`,
    );
  let lock: unknown;
  try {
    lock = JSON.parse((await readListed(source, 'package-lock.json', manifest)).toString('utf8'));
  } catch (error) {
    // Only JSON's own error is a refusal: readListed's refusal of bytes changed since the files check (B-7) was named
    // a JSON error, and so was an error reading the file; both are rethrown as they are (the cleanup unit-test
    // review's R1-SEM-010 and R1-SEM-033).
    if (!(error instanceof SyntaxError)) throw error;
    throw new InstallRefused(`✗ module ${manifest.id}: package-lock.json does not read as JSON (${error.message})`);
  }
  if (typeof lock !== 'object' || lock === null || typeof (lock as Record<string, unknown>)['packages'] !== 'object')
    throw new InstallRefused(
      `✗ module ${manifest.id}: package-lock.json has no "packages" (lockfileVersion 2 or later)`,
    );
  checkLockPackages((lock as { packages: Record<string, LockPackage> }).packages, manifest);
  await checkPackageJsonLicences(source, manifest);
}

/**
 * The builder flag an instruction's arguments open with, as BuildKit finds one, or undefined. BuildKit's
 * extractBuilderFlags (moby/buildkit frontend/dockerfile/parser/split_command.go, byte-identical at v0.27.1 — the
 * BuildKit colima's Docker 29.2.1 vendors — and at v0.34.1; read 2026-10-22, the cleanup review's R1-SECURITY-001)
 * takes every word after the instruction that starts with `--` as a flag, and reads it with its quotes dropped and its
 * escapes applied: `COPY --"from"=img`, `COPY --fr\om=img` and `RUN --'mount'=…` are --from and --mount to Docker,
 * though their text holds neither. So no flag is read by its text: the first word starting with `--` is refused, and
 * the words after it never reached. It splits at a blank, a tab or a CR, as BuildKit does outside a quote; every other
 * space is refused before (ODD_SPACE, and U+FFFD for the lone 0x85 or 0xA0 byte its byte-wise reader takes for a space).
 */
function builderFlag(line: string, word: string): string | undefined {
  return /^\s*(--\S*)/.exec(line.slice(word.length))?.[1];
}

/**
 * Only the instructions a command plugin's Dockerfile may use, and none that reads another image or the network at
 * build: no ADD (it fetches URLs), no ONBUILD, no `--from=` (another image) and no `RUN --mount` (a bind or cache
 * from elsewhere); no builder flag at all ({@link builderFlag}: Docker decodes one, so `--"from"=` is `--from` to it,
 * and a plugin needs none, so RUN's `--network` and `--security` and COPY's `--chown` and `--chmod` are refused too);
 * and no RUN or COPY holding `<<`, which may open a here-document: BuildKit reads the lines after it, up to the line
 * naming its word, as that instruction's text, where this check would read them as instructions (a
 * `RUN <<"USER 1000:1000"` ended by a `USER 1000:1000` line made a last USER only this check saw) — helper of
 * {@link dockerfileProblem}, split out to keep its cognitive complexity down.
 */
function instructionProblem(instructions: readonly string[]): string | undefined {
  const ALLOWED = ['ARG', 'FROM', 'COPY', 'RUN', 'ENV', 'WORKDIR', 'USER', 'LABEL'];
  for (const line of instructions) {
    const word = (/^([A-Za-z]+)/.exec(line)?.[1] ?? '').toUpperCase();
    if (!ALLOWED.includes(word))
      return `its instruction "${line.slice(0, 80)}" is not one a command plugin may use (${ALLOWED.join(', ')})`;
    if (/--from[=\s]/i.test(line)) return `its "${line.slice(0, 80)}" copies from another image or stage (--from)`;
    if (word === 'RUN' && /--mount[=\s]/i.test(line))
      return `its "${line.slice(0, 80)}" mounts from elsewhere (RUN --mount)`;
    const flag = builderFlag(line, word);
    if (flag !== undefined)
      return `its "${line.slice(0, 80)}" passes Docker the flag "${flag.slice(0, 80)}": a command plugin's Dockerfile uses no flag (--from, --mount, --chown, --chmod, --network, --security or any other), since Docker reads a flag with its quotes dropped and its escapes applied`;
    if ((word === 'RUN' || word === 'COPY') && line.includes('<<'))
      return `its "${line.slice(0, 80)}" may open a here-document (<<), whose lines Docker reads as that instruction's text, not as instructions`;
  }
  return undefined;
}

/** Exactly one `FROM ${ASHA_PLUGIN_BASE}`, declared after `ARG ASHA_PLUGIN_BASE` (helper of {@link dockerfileProblem}). */
function fromProblem(instructions: readonly string[]): string | undefined {
  const froms = instructions.filter((l) => /^FROM\s/i.test(l));
  const other = froms.find((l) => l !== 'FROM ${ASHA_PLUGIN_BASE}');
  if (other !== undefined)
    return `its ${other} names another image: a command plugin is built FROM the harness's glibc base, as FROM \${ASHA_PLUGIN_BASE}`;
  if (froms.length !== 1) return 'it has no FROM ${ASHA_PLUGIN_BASE}';
  const from = present(froms[0], 'the one FROM instruction (froms.length === 1, just checked)');
  if (
    instructions.indexOf('ARG ASHA_PLUGIN_BASE') < 0 ||
    instructions.indexOf('ARG ASHA_PLUGIN_BASE') > instructions.indexOf(from)
  )
    return 'it must declare ARG ASHA_PLUGIN_BASE before its FROM';
  return undefined;
}

/** What tokenising a Dockerfile yields: its instructions, or the refusal when one fails closed. */
type Tokenised = { readonly refusal: string } | { readonly refusal?: undefined; readonly instructions: string[] };

/** One instruction joined from its continued lines, or the refusal when one of them fails closed. */
type Continued =
  { readonly refusal: string } | { readonly refusal?: undefined; readonly text: string; readonly last: number };

/**
 * Every space either reader counts besides a blank, a tab, a CR and an LF: Go's unicode.IsSpace (the Unicode
 * White_Space property), with which BuildKit finds a comment line and an empty one, and JavaScript's `\s` and trim(),
 * with which this check does. The two sets differ — U+0085 is Go's alone, U+FEFF JavaScript's alone — so a line of
 * U+0085 was empty to Docker, continuing past it, and text to this check, ending there: any of them is refused.
 */
const ODD_SPACE = /[\v\f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

/** A line without every CR that ends it, as BuildKit's trimNewline trims them (not one only, as `\r?\n` did). */
function withoutTrailingCRs(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === '\r') end -= 1;
  return line.slice(0, end);
}

/** A comment line, as BuildKit's isComment finds one: its first character that is not a space is `#`. */
function isCommentLine(line: string): boolean {
  return /^\s*#/.test(line);
}

/**
 * Why a line ending is refused where BuildKit's continuation pattern (`([^\\])\\[ \t]*$|^\\[ \t]*$`) and a plain
 * trailing escape read it differently: blanks after the escape (Docker continues), or more than one escape at the end
 * (Docker does not continue, and its parser notes an escape after an escaped one as unhandled). Undefined otherwise.
 */
function escapeProblem(line: string): string | undefined {
  if (/\\[ \t]+$/.test(line)) return 'it has an escape with blanks after it, which Docker still continues';
  if (line.endsWith('\\\\'))
    return "it has a line ending in more than one backslash: Docker continues a line only past a single escape, and its parser notes an escape after an escaped one as unhandled, so a command plugin's Dockerfile ends no line that way";
  return undefined;
}

/**
 * Why a line after an escape is refused. Inside a continuation BuildKit skips a comment line and an empty or
 * whitespace-only one WITHOUT ending the continuation (parser.go: `if isComment(...) { continue }`, `if
 * isEmptyContinuationLine(...) { ...; continue }`), so the instruction goes on past it; a line-based reading ends it
 * there, and a `RUN true \` before an empty line and `USER 1000:1000` was one RUN to Docker, a last USER to it.
 * Refused rather than read as Docker does: Docker already warns that an empty continuation line will become an error.
 */
function continuedLineProblem(line: string): string | undefined {
  if (isCommentLine(line))
    return "it has a comment line inside a line continuation: Docker skips it and continues the instruction past it, so a command plugin's Dockerfile keeps its comments outside a continued instruction";
  if (/^\s*$/.test(line))
    return "it has an empty line inside a line continuation: Docker skips it and continues the instruction past it, so a command plugin's Dockerfile has no empty continuation line";
  return escapeProblem(line);
}

/**
 * The instruction that starts at `lines[start]`, a line that is not a comment: while a line ends in one escape, the
 * escape is dropped and the next line joined with no separator, its leading blanks kept, as BuildKit joins it; with
 * the index of its last line. Refused when a line of it fails {@link escapeProblem} or {@link continuedLineProblem}.
 */
function continuedInstruction(lines: readonly string[], start: number): Continued {
  let text = '';
  for (let i = start; i < lines.length; i += 1) {
    const line = present(lines[i], 'a line of the Dockerfile (i < lines.length)');
    const problem = i === start ? escapeProblem(line) : continuedLineProblem(line);
    if (problem !== undefined) return { refusal: problem };
    if (!line.endsWith('\\')) return { text: text + line, last: i };
    text += line.slice(0, -1);
  }
  // A trailing escape with no following line: BuildKit drops the escape and keeps the line. Refused instead — a
  // crafted ending hides its last instruction's real reading from any line-based check.
  return { refusal: 'it ends with a line-continuation escape and nothing after it' };
}

/**
 * A Dockerfile's instructions as BuildKit's parser reads them (moby/buildkit frontend/dockerfile/parser/parser.go,
 * Parse, read at b1ab902b on 2026-10-22; the s2 review's R1-SECURITY-001). BuildKit drops a leading byte-order mark,
 * splits at LF and trims every CR that ends a line; it drops a comment line before it looks for an escape, so a
 * comment never continues; it continues a line ending in one escape, joining the next with no separator; and inside a
 * continuation it skips a comment line or an empty one without ending the continuation. Fail-closed wherever a reading
 * could differ: a comment line or an empty one inside a continuation, an escape with blanks after it, a line ending in
 * more than one escape, a continuation past the last line, any space but a blank, a tab, a CR or an LF, and a U+FFFD
 * (a byte that is not UTF-8) are refused outright, so no reading of the file can hide an instruction or a flag. So is
 * a comment line ending in a backslash: Docker never continues it, so the line after it is an instruction, though to
 * a reader it looks like part of the comment.
 */
function tokeniseDockerfile(text: string): Tokenised {
  const refusal = (message: string): Tokenised => ({ refusal: message });
  const body = text.startsWith('\ufeff') ? text.slice(1) : text; // BuildKit's discardBOM, of the first line only
  const odd = ODD_SPACE.exec(body)?.[0];
  if (odd !== undefined)
    return refusal(
      `it has the character U+${odd.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}, a space Docker and this check could read differently: a command plugin's Dockerfile spaces with blanks and tabs only`,
    );
  // A byte that is not UTF-8 reaches this check as U+FFFD (the install decodes the file with toString('utf8')), but
  // BuildKit's flag reader reads the byte itself, as a rune of its value: a lone 0x85 or 0xA0 is a space to it, so
  // `RUN <0x85>--mo\unt=…` is a RUN --mount there (split_command.go, unicode.IsSpace(rune(line[pos]))).
  if (body.includes('\ufffd'))
    return refusal(
      "it has the character U+FFFD, as a byte that is not UTF-8 decodes: Docker's flag reader takes such a byte as it is, a lone 0x85 or 0xA0 as a space, so a command plugin's Dockerfile is UTF-8 throughout",
    );
  const physical = body.split('\n');
  if (physical.at(-1) === '') physical.pop(); // a final LF ends the last line and starts none (BuildKit's scanLines)
  const lines = physical.map(withoutTrailingCRs);
  const instructions: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = present(lines[i], 'a line of the Dockerfile (i < lines.length)');
    if (isCommentLine(line)) {
      if (/\\[ \t]*$/.test(line))
        return refusal(
          'it has a comment line ending in a backslash: Docker never continues a comment, so the next line is an instruction, though it reads as part of the comment',
        );
      i += 1;
      continue;
    }
    const instruction = continuedInstruction(lines, i);
    if (instruction.refusal !== undefined) return instruction;
    const t = instruction.text.trim();
    if (t !== '') instructions.push(t);
    i = instruction.last + 1;
  }
  return { instructions };
}

/**
 * A command plugin's Dockerfile (R26, R28): exactly one FROM, `FROM ${ASHA_PLUGIN_BASE}` after `ARG ASHA_PLUGIN_BASE`
 * — the harness's digest-pinned glibc base — and its last instruction `USER 1000:1000`, read as BuildKit reads it
 * ({@link tokeniseDockerfile}). Undefined when it passes.
 */
export function dockerfileProblem(text: string): string | undefined {
  // A parser directive (`# syntax=` names a remote BuildKit frontend, `# escape=` changes how the rest is read) is read
  // only before the first instruction: any such line there is refused (review of 2026-10-02, H2).
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t === '') continue;
    if (!t.startsWith('#')) break;
    if (/^#\s*[A-Za-z_-]+\s*=/.test(t))
      return `it has the parser directive "${t}": a command plugin's Dockerfile names no frontend or escape`;
  }
  const tokenised = tokeniseDockerfile(text);
  if (tokenised.refusal !== undefined) return tokenised.refusal;
  return (
    instructionProblem(tokenised.instructions) ??
    fromProblem(tokenised.instructions) ??
    (tokenised.instructions.at(-1) === 'USER 1000:1000'
      ? undefined
      : 'its last instruction must be USER 1000:1000, the user its files are copied for (R28)')
  );
}

/** One host entry, marked if it is a wildcard (helper of {@link installSummary}; avoids a nested template literal). */
function formatHost(host: string): string {
  return host.startsWith('*.') ? `${host} (wildcard)` : host;
}

/**
 * A parameter's line in the summary: its description and, for an enum, every value the model may be offered, each as
 * JSON with its invisible characters escaped (the cleanup review's R2-SECURITY-007: the values entered the model's
 * schema unseen). Undefined for a parameter with neither (helper of {@link toolSummaryLines}).
 */
function parameterSummary(p: { readonly description?: string; readonly enum?: readonly string[] }): string | undefined {
  const said = p.description === undefined ? [] : [visible(p.description)];
  if (p.enum !== undefined) said.push(`one of ${p.enum.map((v) => jsonVisible(JSON.stringify(v))).join(', ')}`);
  return said.length === 0 ? undefined : said.join('; ');
}

/** The summary's lines for every tool the manifest offers, and their described parameters (helper of {@link installSummary}). */
function toolSummaryLines(manifest: ModuleManifest): string[] {
  const lines: string[] = [];
  for (const tool of offeredTools(manifest)) {
    const classes = tool.classes.length === 0 ? 'no class' : tool.classes.join(', ');
    lines.push(`  tool ${manifest.id}/${tool.name} [${classes}], at most ${String(tool.timeoutMs)} ms:`);
    lines.push(`    ${visible(tool.description)}`);
    for (const [name, p] of Object.entries(tool.parameters.properties)) {
      // The name is checked against the parameter-name pattern at parse (shared/modules.ts), and printed with its
      // invisible characters shown regardless: the summary's line above the answer must be unrewritable (R1-SECURITY-002).
      const said = parameterSummary(p);
      if (said !== undefined) lines.push(`    - ${visible(name)}: ${said}`);
    }
  }
  return lines;
}

/** The summary's lines for a ModelProvider's models (helper of {@link installSummary}). */
function modelSummaryLines(manifest: ModelProviderManifest): string[] {
  return manifest.models.map(
    (m) =>
      `  model ${manifest.id}/${m.name}: ${m.id} (${m.kind}), $${String(m.prices.inputUsdPerMTok)}/$${String(m.prices.outputUsdPerMTok)} per million tokens`,
  );
}

/** The pack's own summary lines (3d-modeler R2): the members with their models, every environment, every command. */
function packSummaryLines(manifest: TeamPackManifest, pack: PackContents): string[] {
  const lines = [`  team:    ${pack.members.map(memberSummary).join(', ')}`];
  const catalogue =
    pack.catalogue.length === 0
      ? 'no catalogue entry'
      : 'catalogue: ' + pack.catalogue.map((c) => `${c.id} [${c.licence}]`).join(', ');
  for (const env of manifest.python)
    lines.push(`  python ${env.id}: ${env.mode}, python ${env.python}, ${env.lock} (${catalogue})`);
  for (const c of manifest.commands) {
    const classes = c.classes.length === 0 ? 'no class' : c.classes.join(', ');
    lines.push(`  command ${manifest.id}/${c.name} [${classes}] in ${c.env}, at most ${String(c.timeoutMs)} ms:`);
    lines.push(`    ${visible(c.description)}`);
  }
  if (pack.runModels !== undefined) lines.push(...runModelsSummaryLines(pack.runModels));
  return lines;
}

/** A member's summary: its channel name and its model (helper of {@link packSummaryLines}). */
function memberSummary(m: PackMember): string {
  if (m.model !== null) return `${m.name} (${m.model})`;
  // stage-e2e G3: a scripted member whose recipe names no model.
  return m.modelLadder === null ? `${m.name} (no model)` : `${m.name} (ladder ${m.modelLadder})`;
}

/** The summary R26 prints before anything is copied: id, version, hosts (wildcards marked), secrets, tool classes, cost, every description in full. A pack's summary (3d-modeler R2) adds its members with their models, its catalogue entries with their licence ids, and every environment and command. */
export function installSummary(manifest: ModuleManifest, pack?: PackContents): string {
  const lines = [`module ${manifest.id} ${manifest.version} (${manifest.kind})`];
  const hosts =
    manifest.hosts.length === 0 ? 'none (it reaches no network)' : manifest.hosts.map(formatHost).join(', ');
  lines.push(`  hosts:   ${hosts}`);
  lines.push(`  secrets: ${manifest.secrets.length === 0 ? 'none' : manifest.secrets.join(', ')}`);
  const cost = manifest.cost;
  // Every free-text string is shown with its invisible and control characters escaped, so none can rewrite the lines
  // above it before the user answers (review of 2026-10-02, B-16).
  const approved =
    'approved' in cost && cost.approved !== undefined
      ? `, approved by ${visible(cost.approved.by)} on ${cost.approved.date} up to $${String(cost.approved.capUsd)} a month`
      : '';
  lines.push(`  cost:    ${cost.model}${approved}`);
  if (manifest.kind === 'CommandTool')
    lines.push(
      `  runs:    ${manifest.executable.name} ${visible(manifest.executable.version)} (${manifest.executable.licence.id}; its bundled components are not assessed)`,
    );
  if (manifest.kind === 'TeamPack' && pack !== undefined) lines.push(...packSummaryLines(manifest, pack));
  lines.push(...toolSummaryLines(manifest));
  if (manifest.kind === 'ModelProvider') lines.push(...modelSummaryLines(manifest));
  return `${lines.join('\n')}\n`;
}

/**
 * module.json's bytes, read once from the descriptor {@link openRegular} checked — no link, no FIFO, socket or other
 * special file, at most 16 MiB — and no more than the size its fstat reported (the cleanup review's R1-DESIGN-012: a
 * plain readFile waited forever for a FIFO's writer, holding daemon.lock). Helper of {@link readManifest}.
 */
async function readManifestBytes(source: string): Promise<Buffer> {
  const path = join(source, MANIFEST_FILE);
  let opened;
  try {
    opened = await openRegular(path, path, { bytes: MAX_MANIFEST_BYTES, shown: '16 MiB' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new InstallRefused(`✗ ${source} holds no ${MANIFEST_FILE}`);
    throw error;
  }
  try {
    const bytes = Buffer.alloc(opened.size);
    let read = 0;
    while (read < opened.size) {
      const { bytesRead } = await opened.handle.read(bytes, read, opened.size - read, read);
      if (bytesRead === 0) break; // it shrank since fstat: what was read is parsed, and is what is installed
      read += bytesRead;
    }
    return bytes.subarray(0, read);
  } finally {
    await opened.handle.close();
  }
}

/**
 * The manifest at `props.source`, parsed and validated, with its raw bytes (helper of {@link installModule}): these
 * are what is summarised, confirmed and installed — read once (review of 2026-10-02, B-7: a manifest re-read after
 * the confirmation could differ from the one confirmed).
 */
async function readManifest(
  props: InstallProps,
): Promise<{ readonly manifest: ModuleManifest; readonly manifestBytes: Buffer }> {
  const manifestBytes = await readManifestBytes(props.source);
  let raw: unknown;
  try {
    raw = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    throw new InstallRefused(
      `✗ ${join(props.source, MANIFEST_FILE)} does not read as JSON: ${(error as Error).message}`,
    );
  }
  try {
    return { manifest: parseModuleManifest(raw, join(props.source, MANIFEST_FILE)), manifestBytes };
  } catch (error) {
    throw new InstallRefused(`✗ ${(error as Error).message}`);
  }
}

/** R4: the directory holds exactly the files its manifest lists, each with its sha256; no link or special file (helper of {@link installModule}). */
async function checkDirectoryFiles(props: InstallProps, manifest: ModuleManifest): Promise<void> {
  const foundFiles = (await listDirectory(props.source)).filter((p) => p !== MANIFEST_FILE);
  const missing = foundFiles.find((p) => !Object.hasOwn(manifest.files, p));
  if (missing !== undefined)
    throw new InstallRefused(`✗ module ${manifest.id}: ${missing} is in its directory and not in its manifest's files`);
  for (const [path, sha] of Object.entries(manifest.files)) {
    if (!foundFiles.includes(path))
      throw new InstallRefused(`✗ module ${manifest.id}: ${path} is in its manifest's files and not in its directory`);
    const actual = await sha256Of(join(props.source, path));
    if (actual !== sha)
      throw new InstallRefused(`✗ module ${manifest.id}: ${path} has sha256 ${actual}, and its manifest says ${sha}`);
  }
}

/** The module's content, its licences and the user's confirmation (R4, R26, R28), after its files match (helper of {@link installModule}). */
async function checkModuleContent(props: InstallProps, manifest: ModuleManifest): Promise<void> {
  if (manifest.kind === 'ToolModule' || manifest.kind === 'ModelProvider') await checkPackages(props.source, manifest);
  else if (manifest.kind === 'CommandTool') {
    const problem = dockerfileProblem((await readListed(props.source, 'Dockerfile', manifest)).toString('utf8'));
    if (problem !== undefined)
      throw new InstallRefused(`✗ command plugin ${manifest.id}: its Dockerfile is refused: ${problem}`);
  }
  const off = licencesOffAllowlist(manifest);
  if (off.length > 0)
    throw new InstallRefused(
      `✗ module ${manifest.id}: a licence is off the permissive allowlist (MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, 0BSD): ${off.join('; ')}`,
    );
}

/** What the pack summary lists and the install carries on with: the team's members and the pack's catalogue entries. */
/**
 * A pack's member as its install reads it (docs/plans/archive/model-ladder.md R10): exactly one of its recipe's model and its
 * model ladder, the other null. A ladder's model is chosen, and downloaded, at its first launch.
 */
interface PackMember {
  readonly name: string;
  readonly model: string | null;
  readonly modelLadder: string | null;
}

export interface PackContents {
  readonly members: readonly PackMember[];
  readonly catalogue: readonly { readonly id: string; readonly licence: string }[];
  /** The manifest's `runModels` as the load accepted it (docs/plans/archive/model-training-team.md R33); absent when it names none. */
  readonly runModels?: LoadedRunModels;
}

/**
 * A TeamPack's checks that precede its summary (3d-modeler R2 (a), (b)): the team and its members' recipes parse with
 * the daemon's own loader — a pack's folder is shaped like a team folder, and parseTeam's id-equals-folder check is
 * team id equals pack id (R3) — its catalogue entries parse with the daemon's own parser, and every environment's
 * licences file matches its lock (R8), both read from the bytes the files check hashed.
 */
async function checkPack(props: InstallProps, manifest: TeamPackManifest): Promise<PackContents> {
  let team: Team;
  try {
    team = await loadTeam(dirname(props.source), manifest.id);
  } catch (error) {
    throw new InstallRefused(`✗ pack ${manifest.id}: its team does not load: ${(error as Error).message}`);
  }
  const members = team.members.map((m) => ({
    name: m.name,
    model: m.recipe.model,
    modelLadder: m.recipe.modelLadder,
  }));
  const catalogue: { id: string; licence: string }[] = [];
  const catalogueDir = join(props.source, 'catalogue');
  let entries: string[];
  try {
    entries = (await readdir(catalogueDir)).filter((f) => f.endsWith('.json')).sort(byCodeUnit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    entries = [];
  }
  for (const entry of entries) {
    const file = join(catalogueDir, entry);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      throw new InstallRefused(
        `✗ pack ${manifest.id}: catalogue/${entry} does not read as JSON (${(error as Error).message})`,
      );
    }
    let parsed: CatalogueEntry;
    try {
      parsed = parseCatalogueEntry(raw, file);
    } catch (error) {
      throw new InstallRefused(`✗ pack ${manifest.id}: ${(error as Error).message}`);
    }
    catalogue.push({ id: parsed.id, licence: parsed.license.id });
  }
  checkMemberModels(manifest, members, catalogue);
  const runModels = await checkRunModels(props, manifest, team);
  // docs/plans/archive/model-builds.md R27: the pack's engines, and each engineTool argument's engine, checked as the load does.
  try {
    packEngineTools(manifest, props.source, packReader(props.source), await readEngines(props.root));
  } catch (error) {
    if (!(error instanceof DefinitionError)) throw error;
    throw new InstallRefused(`✗ pack ${manifest.id}: ${error.message}`);
  }
  for (const env of manifest.python) await checkEnvLock(props, manifest, env);
  return { members, catalogue, ...(runModels === undefined ? {} : { runModels }) };
}

/**
 * docs/plans/archive/model-training-team.md R33: a pack's `runModels`, its member the team's own and a scripted image's, each
 * base a chat entry of the pack or the tree with a recorded peak; refused naming the field (helper of {@link checkPack}).
 */
async function checkRunModels(
  props: InstallProps,
  manifest: TeamPackManifest,
  team: Team,
): Promise<LoadedRunModels | undefined> {
  if (manifest.runModels === undefined) return undefined;
  const definitions = new Definitions(props.root, [{ id: manifest.id, manifest, dir: props.source }]);
  try {
    return await loadRunModels(manifest.runModels, { dir: props.source, team }, definitions);
  } catch (error) {
    if (!(error instanceof RunModelsRefused)) throw error;
    throw new InstallRefused(`✗ pack ${manifest.id}: ${error.message}`);
  }
}

/** R3: a pack member's model names one the tree or the pack defines (helper of {@link checkPack}). */
function checkMemberModels(
  manifest: TeamPackManifest,
  members: readonly PackMember[],
  catalogue: readonly { readonly id: string; readonly licence: string }[],
): void {
  const packNamespaced = `${manifest.id}/`;
  for (const member of members) {
    // A ladder is a bare id (parseRecipe refuses any other), found in the pack's own ladders/ or the tree's at launch
    // (model-ladder R2, R10): nothing to check, and nothing downloaded, here.
    const model = member.model;
    if (model === null) continue;
    // A namespaced ref the pack's own catalogue does not hold is neither (a tree model is a bare id, resolved at
    // launch; the installer sees no tree).
    if (model.includes('/') && !model.startsWith(packNamespaced))
      throw new InstallRefused(
        `✗ pack ${manifest.id}: member ${member.name}'s model "${model}" names another module's model; a pack member runs a model the tree or the pack defines (R3)`,
      );
    if (model.startsWith(packNamespaced) && !catalogue.some((c) => c.id === model.slice(packNamespaced.length)))
      throw new InstallRefused(
        `✗ pack ${manifest.id}: member ${member.name}'s model "${model}" is not one of the pack's catalogue entries`,
      );
  }
}

/** R2 (b): one environment's licences file against its lock, both read from the bytes the files check hashed. */
async function checkEnvLock(
  props: InstallProps,
  manifest: TeamPackManifest,
  env: TeamPackManifest['python'][number],
): Promise<void> {
  const lock = parseLock((await readListed(props.source, env.lock, manifest)).toString('utf8'));
  if (lock.problem !== undefined) throw new InstallRefused(`✗ pack ${manifest.id}: ${env.lock} ${lock.problem}`);
  let licences: unknown;
  try {
    licences = JSON.parse((await readListed(props.source, env.licences, manifest)).toString('utf8'));
  } catch (error) {
    throw new InstallRefused(
      `✗ pack ${manifest.id}: ${env.licences} does not read as JSON (${(error as Error).message})`,
    );
  }
  const problem = lockLicencesProblem(lock.distributions, licences);
  if (problem !== undefined) throw new InstallRefused(`✗ pack ${manifest.id}: ${env.licences}: ${problem}`);
}

/** The module's confirmation (R2, R26): the summary, shown with everything the user is agreeing to run. */
async function confirmModule(
  props: InstallProps,
  manifest: ModuleManifest,
  pack: PackContents | undefined,
): Promise<void> {
  if (!(await props.io.confirm(installSummary(manifest, pack))))
    throw new InstallRefused(`✗ module ${manifest.id} was not installed: not confirmed`);
}

/**
 * Stages and promotes the checked module (R28): a fresh staging directory, every file copied and hashed, the
 * archive if any, then promoted; a failure removes the staging directory (helper of {@link installModule}).
 */
async function stageAndPromote(
  props: InstallProps,
  manifest: ModuleManifest,
  manifestBytes: Buffer,
  archive: CheckedArchive | undefined,
): Promise<Installed> {
  await props.beforeStaging();
  await mkdir(props.modulesDir, { recursive: true, mode: 0o700 });
  const staging = join(props.modulesDir, `.staging-${randomBytes(8).toString('hex')}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeExclusive(join(staging, MANIFEST_FILE), manifestBytes);
    // Every other file is hashed as it is copied and refused unless it is the manifest's sha256 — the bytes checked.
    for (const path of Object.keys(manifest.files))
      await copyChecked(
        join(props.source, path),
        join(staging, path),
        present(
          manifest.files[path],
          `module ${manifest.id}'s sha256 for ${path} (path is one of manifest.files's own keys)`,
        ),
      );
    if (archive !== undefined)
      await stageArchive(
        archive,
        staging,
        present(props.archive, `module ${manifest.id}'s archive= path (checkArchive already required it)`),
        props.readArchive,
      );
    return await promote(props, manifest, staging);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Installs a module (R1, R2, R4, R26, R28): every check, the summary and the confirmation, the staged copy hashed as
 * copied, and its promotion. The caller holds daemon.lock and has checked that no daemon of the home answers.
 */
export async function installModule(props: InstallProps): Promise<Installed> {
  await repairLeftovers(props.modulesDir, props.logger, props.io);
  const { manifest, manifestBytes } = await readManifest(props);
  // R28 (1): archive= is a command plugin's alone.
  if (props.archive !== undefined && manifest.kind !== 'CommandTool')
    throw new InstallRefused(`archive= is for a command plugin; module ${manifest.id} is a ${manifest.kind}`, true);
  const archive = manifest.kind === 'CommandTool' ? await checkArchive(props, manifest) : undefined;
  try {
    await checkDirectoryFiles(props, manifest);
    await checkModuleContent(props, manifest);
    // A pack's team, recipes, catalogue and Python locks are checked before the summary lists them (R2); the
    // environments' image and venv, and the pack's own images, are built after the confirmation (R2 (c)–(e)).
    const pack = manifest.kind === 'TeamPack' ? await checkPack(props, manifest) : undefined;
    if (archive === undefined && (await props.current?.(manifest)) === true)
      return { manifest, dir: join(props.modulesDir, manifest.id), upgraded: false, current: true };
    await confirmModule(props, manifest, pack);
    let hostVenvs: ReadonlyMap<string, HostEnvBuilt> = new Map();
    if (manifest.kind === 'TeamPack') {
      if (manifest.python.some((e) => e.mode === 'host') && props.packRuntime === undefined)
        throw new InstallRefused(
          `✗ pack ${manifest.id}: it declares a host environment, and this install has no host runtime to build its venv (docs/plans/archive/nonneural-3d-modeler.md R2 (d))`,
        );
      hostVenvs = await buildPackEnvironments(props, manifest);
    }
    const installed = await stageAndPromote(props, manifest, manifestBytes, archive);
    // The bundle is signed after the promotion (R7): its entitlements name the installed pack's python/<env>/ folder.
    if (manifest.kind === 'TeamPack') await signHostBundles(props, manifest, installed.dir, hostVenvs);
    return installed;
  } finally {
    await archive?.handle.close();
  }
}

/**
 * The runtime a pack's install acts through (R2 (c)–(e)): the images builder (the bases and the environments'
 * images), the image-present probe that lets an install skip a download, and the wheel download. The CLI composes
 * it; a test fakes it.
 */
export interface PackRuntime {
  readonly images: ModuleImages;
  readonly imagePresent: (repository: string, digest: string) => Promise<boolean>;
  readonly downloadWheels: (lockPath: string, dir: string, python: '3.13' | '3.14') => Promise<void>;
  readonly ensureImage: (spec: ImageSpec) => Promise<EnsuredImage>;
  /**
   * A `host` environment's venv at `<models>/python-<12 hex of the lock's sha256>`, created when absent (R2 (d), R7):
   * the venv's path, and whether it was found rather than built.
   */
  readonly ensureHostVenv: (
    lockText: string,
    python: '3.13' | '3.14',
    envId: string,
  ) => Promise<{ readonly venv: string; readonly found: boolean }>;
  /**
   * This home's App-Sandbox bundle of the environment built and signed ad hoc (R7, B7), the entitlements as rendered:
   * `bundle` and `bundleId` are `hostBundleOf`'s, in the shared venv (host-pack-auto-install R10).
   */
  readonly signHostBundle: (props: {
    readonly venv: string;
    readonly bundle: string;
    readonly bundleId: string;
    readonly lockSha256: string;
    readonly python: '3.13' | '3.14';
    readonly entitlements: string;
  }) => Promise<void>;
  /**
   * The memory a laddered host environment's rungs could have on this machine beside the pack's own team
   * (docs/plans/archive/image-generation.md R6): the machine's less the system's 4 GiB, colima's allocation and the team's
   * chat models' resident peaks, rounded down to one decimal. Asked only of a pack with a ladder.
   */
  readonly installBudgetGiB: (packDir: string, manifest: TeamPackManifest) => Promise<number>;
  /**
   * A `host` environment's models (R7, step 8): the pack's catalogue entries naming the environment are verified
   * into the model cache first — the entitlements admit their folders, and a path that does not exist is refused by
   * the render — and returned for the render and the log, each its id, folder and the store's status.
   */
  readonly ensureHostModels: (
    catalogueDir: string,
    envId: string,
    /** Whether to take the entry `id` (docs/plans/archive/image-generation.md R6: a laddered environment's fitting rungs'). */
    wanted: (id: string) => boolean,
    /**
     * The models the environment declares (model-training-team Answered 93), the pack's or the tree's, verified after
     * its own entries; one among them is not verified twice.
     */
    declared: readonly CatalogueEntry[],
  ) => Promise<readonly { readonly id: string; readonly dir: string; readonly status: CachedModel['status'] }[]>;
}

/** A host environment as the build step leaves it for the sign: its venv and its models' cache folders. */
interface HostEnvBuilt {
  readonly venv: string;
  readonly modelFolders: readonly string[];
}

/**
 * R2 (c): every `container` environment's image, `asha-env-<pack>-<env>:<digest>` — the digest over the lock, the wheels'
 * declared hashes and the pack's checks/, computed before any download, so an install whose colima holds the tag
 * downloads and builds nothing (`module.image_found`). Otherwise the wheels are downloaded by hash into a staging
 * context and the image built `--network=none` FROM the version's python-base; the context, wheels included, is
 * removed after (R5: the wheels are not kept). A `host` environment's venv is step 4's next part (R7). A pack's own
 * images/<name>/ are built by the daemon at launch (R2 (e) records them; the launch needs them verified anyway).
 */
async function buildPackEnvironments(
  props: InstallProps,
  manifest: TeamPackManifest,
): Promise<ReadonlyMap<string, HostEnvBuilt>> {
  if (manifest.python.length === 0) return new Map();
  const runtime = props.packRuntime;
  if (runtime === undefined)
    throw new InstallRefused(
      `✗ pack ${manifest.id}: it declares Python environments, and this install has no container runtime to build them (docs/plans/archive/nonneural-3d-modeler.md R2 (c))`,
    );
  const checks = await packChecksDigest(props.source);
  const hostVenvs = new Map<string, HostEnvBuilt>();
  for (const env of manifest.python) {
    if (env.mode === 'host') {
      // R2 (d): the environment's venv at <models>/python-<12 hex>, created when absent, the CLI's own process.
      const lockText = (await readListed(props.source, env.lock, manifest)).toString('utf8');
      const { venv, found } = await runtime.ensureHostVenv(lockText, env.python, env.id);
      props.logger.info(found ? 'module.venv_found' : 'module.venv_built', {
        module: manifest.id,
        env: env.id,
        venv,
      });
      props.io.progress(`› python ${env.id}: venv ${found ? 'found' : 'built'} at ${venv}\n`);
      // Its models verified into the cache before the pack is promoted (host-pack-auto-install R7): an install
      // stopped or failed mid-download leaves no promoted pack to be taken for current. The source's catalogue is
      // the one the staging copies.
      const wanted = await rungsToDownload(props, manifest, env.id);
      // The models it declares (model-training-team Answered 93): an id of no catalogue, or an entry not pinned, is
      // refused here, before anything is downloaded, naming the file.
      const declared = await declaredHostModels(props.source, props.root, manifest, env.id);
      const models = await runtime.ensureHostModels(join(props.source, 'catalogue'), env.id, wanted, declared);
      // Logged here, under the pack being installed, the one that owns the catalogue entry.
      for (const model of models)
        props.logger.info('module.model_verified', {
          module: manifest.id,
          env: env.id,
          model: model.id,
          dir: model.dir,
          status: model.status,
        });
      hostVenvs.set(env.id, { venv, modelFolders: models.map((m) => m.dir) });
      continue;
    }
    await buildContainerEnv(props, manifest, runtime, env, checks);
  }
  return hostVenvs;
}

/**
 * Which of a host environment's catalogue entries the install downloads (docs/plans/archive/image-generation.md R6): every
 * one when no command of it has a ladder; otherwise {@link rungDownloads}' at the install's budget, each rung that
 * could not fit logged `module.pipeline_skipped` and said in the progress.
 */
async function rungsToDownload(
  props: InstallProps,
  manifest: TeamPackManifest,
  envId: string,
): Promise<(id: string) => boolean> {
  if (!manifest.commands.some((c) => c.env === envId && c.ladder !== undefined)) return () => true;
  const runtime = present(props.packRuntime, 'the pack runtime (checked by the caller)');
  const budgetGiB = await runtime.installBudgetGiB(props.source, manifest);
  const { wanted, skipped } = rungDownloads(manifest, envId, budgetGiB);
  skipped.forEach((rung) => {
    props.logger.info('module.pipeline_skipped', {
      pack: manifest.id,
      pipeline: rung.value,
      needsGiB: rung.peakGiB,
      hasGiB: budgetGiB,
    });
    props.io.progress(
      `› pipeline ${rung.value}: skipped — it needs ${String(rung.peakGiB)} GiB and this machine has ${String(budgetGiB)} GiB for it beside the team, so its models are not downloaded\n`,
    );
  });
  return wanted;
}

/** One `container` environment's image (R5), extracted from {@link buildPackEnvironments} for its complexity. */
async function buildContainerEnv(
  props: InstallProps,
  manifest: TeamPackManifest,
  runtime: PackRuntime,
  env: TeamPackManifest['python'][number],
  checks: string,
): Promise<void> {
  {
    const lockText = (await readListed(props.source, env.lock, manifest)).toString('utf8');
    const lock = envLock(lockText);
    if (lock.problem !== undefined) throw new InstallRefused(`✗ pack ${manifest.id}: ${env.lock} ${lock.problem}`);
    const digest = envSourceDigest(lockText, lock.wheels, checks);
    const repository = envRepository(manifest.id, env.id);
    if (await runtime.imagePresent(repository, digest)) {
      props.logger.info('module.image_found', {
        module: manifest.id,
        env: env.id,
        tag: `${repository}:${digest.slice('sha256:'.length)}`,
      });
      props.io.progress(`› python ${env.id}: image found, nothing downloaded or built\n`);
      return;
    }
    const base = await runtime.images.harness(`python-base-${env.python}`);
    const context = await mkdtemp(join(tmpdir(), 'asha-env-'));
    try {
      await runtime.downloadWheels(join(props.source, env.lock), join(context, 'wheels'), env.python);
      const hasChecks = await copyChecks(props.source, context);
      await writeFile(
        join(context, 'Dockerfile'),
        [
          `# ${manifest.id}'s ${env.id} environment (docs/plans/archive/nonneural-3d-modeler.md R5), built by the installer.`,
          `FROM ${base.tag}`,
          'COPY wheels /wheels',
          ...(hasChecks ? ['COPY checks /opt/asha/checks'] : []),
          'USER root',
          'RUN pip install --no-index --no-cache-dir --find-links /wheels --require-hashes --no-deps -r wheels/requirements.lock',
          'USER 1000:1000',
          '',
        ].join('\n'),
      );
      await copyFile(join(props.source, env.lock), join(context, 'wheels', 'requirements.lock'));
      await runtime.ensureImage({ repository, contextDir: context, sourceDigest: digest, labels: {} });
      props.io.progress(`› python ${env.id}: image built\n`);
    } finally {
      await rm(context, { recursive: true, force: true });
    }
  }
}

/**
 * Every `host` environment's App-Sandbox bundle, built and signed after the pack's promotion (R7, B7): the
 * entitlements admit the venv, the Homebrew keg its `pyvenv.cfg` names, the installed pack's `python/<env>/` folder,
 * each model folder the pack's catalogue names for the environment (verified into the cache first), the path of each
 * engine tool its commands' `engineTool` arguments name (docs/plans/archive/model-builds.md R26: computed from the engine
 * files, the engine not yet built — the owner's answer (d) to `model-builds-engine-sandbox-path`), and the work folder
 * read-write. The work folder is created 0700 here, so the rendered folders all exist.
 */
async function signHostBundles(
  props: InstallProps,
  manifest: TeamPackManifest,
  installedDir: string,
  hostVenvs: ReadonlyMap<string, HostEnvBuilt>,
): Promise<void> {
  const runtime = props.packRuntime;
  if (runtime === undefined) return;
  // checkPack ran the same read on the source; these are the promoted files, hash-checked again by the read.
  const tools = packEngineTools(manifest, installedDir, packReader(installedDir), await readEngines(props.root));
  const enginesDir = join(await realpath(props.home), 'engines');
  for (const env of manifest.python) {
    if (env.mode !== 'host') continue;
    const lockText = (await readListed(installedDir, env.lock, manifest)).toString('utf8');
    const lockSha256 = createHash('sha256').update(lockText).digest('hex');
    const { venv, modelFolders } = present(
      hostVenvs.get(env.id),
      `environment ${env.id}'s venv, built by the pack step (d)`,
    );
    const work = pythonWorkDir(props.home, manifest.id, env.id);
    await mkdir(work, { recursive: true, mode: 0o700 });
    const entitlements = await renderEntitlements({
      readOnly: [
        await realDir(venv),
        homebrewPrefixOf(await kegOfVenv(venv)) + '/',
        await realDir(join(installedDir, 'python', env.id)),
        ...(await Promise.all(modelFolders.map((folder) => realDir(folder)))),
      ],
      readWrite: [await realDir(work)],
      engineTools: hostToolPaths(enginesDir, manifest, env.id, tools),
    });
    const { bundle, bundleId } = await hostBundleOf(venv, props.home, manifest.id, env.id);
    await runtime.signHostBundle({ venv, bundle, bundleId, lockSha256, python: env.python, entitlements });
    props.logger.info('module.bundle_signed', { module: manifest.id, env: env.id, venv, bundle });
    props.io.progress(`› python ${env.id}: bundle signed\n`);
  }
}

/** The sha256 line over the pack's checks/ files, or `''`-digest when it holds none (helper of R2 (c)). */
async function packChecksDigest(source: string): Promise<string> {
  try {
    return checksDigestLine(await hashDirectory(join(source, 'checks'), streamFile));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return checksDigestLine(new Map());
    throw error;
  }
}

/** The pack's checks/ into the build context; false when the pack holds none (helper of R2 (c)). */
async function copyChecks(source: string, context: string): Promise<boolean> {
  try {
    await cp(join(source, 'checks'), join(context, 'checks'), { recursive: true, errorOnExist: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * A listed file's bytes, refused unless they hash to its manifest's sha256: a file checked for its content (the
 * lockfile, a package.json, the Dockerfile) is checked as the bytes later copied, which are hashed again (B-7).
 */
async function readListed(source: string, path: string, manifest: ModuleManifest): Promise<Buffer> {
  const bytes = await readFile(join(source, path));
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== manifest.files[path])
    throw new InstallRefused(
      `✗ module ${manifest.id}: ${path} has sha256 ${actual}, and its manifest says ${String(manifest.files[path])}`,
    );
  return bytes;
}

async function writeExclusive(to: string, bytes: Buffer): Promise<void> {
  const target = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await target.write(bytes);
    await target.sync();
  } finally {
    await target.close();
  }
}

/** Copies a file with exclusive create, hashing the copy (the bytes installed), refused when it differs from `sha`. */
async function copyChecked(from: string, to: string, sha: string): Promise<void> {
  await mkdir(join(to, '..'), { recursive: true, mode: 0o700 });
  const source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
  const target = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const hash = createHash('sha256');
  try {
    for await (const chunk of source.createReadStream({ autoClose: false })) {
      hash.update(chunk as Buffer);
      await target.write(chunk as Buffer);
    }
    await target.sync();
  } finally {
    await source.close();
    await target.close();
  }
  if (hash.digest('hex') !== sha) throw new InstallRefused(`✗ ${from} changed while it was copied`);
}

/**
 * R28's staged archive: read from the one descriptor checked, written with exclusive create, at most the size fstat
 * reported — a descriptor that yields more is refused — hashed as copied and compared with the manifest's sha256;
 * then the install record beside it.
 */
async function stageArchive(
  archive: CheckedArchive,
  staging: string,
  path: string,
  read: InstallProps['readArchive'],
): Promise<void> {
  const target = await open(
    join(staging, archive.entry.file),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  const hash = createHash('sha256');
  let copied = 0;
  try {
    const buffer = Buffer.alloc(1 << 20);
    // At most the size fstat reported is read; a file that grew is found by a second fstat, never by reading past it.
    while (copied < archive.size) {
      const bytesRead = await read(archive.handle, buffer, Math.min(buffer.length, archive.size - copied), copied);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      await target.write(buffer.subarray(0, bytesRead));
      copied += bytesRead;
    }
    await target.sync();
  } finally {
    await target.close();
  }
  const now = (await archive.handle.stat()).size;
  if (now > archive.size)
    throw new InstallRefused(
      `✗ archive=${path}: it grew while it was copied, past the ${String(archive.size)} bytes it held when checked`,
    );
  const actual = hash.digest('hex');
  if (actual !== archive.entry.sha256)
    throw new InstallRefused(
      `✗ archive=${path}: its sha256 is ${actual}, and the manifest expects ${archive.entry.sha256}`,
    );
  const record = await open(
    join(staging, INSTALL_RECORD),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    await record.writeFile(
      `${JSON.stringify({ architecture: archive.architecture, archive: { file: archive.entry.file, sha256: archive.entry.sha256 } })}\n`,
    );
  } finally {
    await record.close();
  }
}

/** Promotes a staging directory to `<id>/` (R28): one rename, or an upgrade's three steps, each rename then an fsync. */
async function promote(props: InstallProps, manifest: ModuleManifest, staging: string): Promise<Installed> {
  const target = join(props.modulesDir, manifest.id);
  let exists = true;
  try {
    await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    exists = false;
  }
  if (!exists) {
    await rename(staging, target);
    await syncDir(props.modulesDir);
    props.logger.info('module.installed', { module: manifest.id, version: manifest.version, kind: manifest.kind });
    return { manifest, dir: target, upgraded: false };
  }
  const replaced = join(props.modulesDir, `.replaced-${manifest.id}-${randomBytes(6).toString('hex')}`);
  await rename(target, replaced);
  await syncDir(props.modulesDir);
  await rename(staging, target);
  await syncDir(props.modulesDir);
  await rm(replaced, { recursive: true, force: true });
  props.logger.info('module.installed', {
    module: manifest.id,
    version: manifest.version,
    kind: manifest.kind,
    upgraded: true,
  });
  return { manifest, dir: target, upgraded: true };
}

/** Removes an installed module's directory (R4): renamed aside first, so a killed uninstall leaves a `.removed-*` the next install removes. */
export async function removeModuleDirectory(modulesDir: string, id: string, logger: Logger): Promise<void> {
  const aside = join(modulesDir, `.removed-${id}-${randomBytes(6).toString('hex')}`);
  await rename(join(modulesDir, id), aside);
  await syncDir(modulesDir);
  await rm(aside, { recursive: true, force: true });
  logger.info('module.uninstalled', { module: id });
}

/** The default file reader, re-exported for the CLI's composition. */
export { insideGitTree };
