// A command plugin's call (docs/plans/archive/extension-modules.md R30–R33): the one place a third-party program runs for an
// agent. Every layer holds on its own:
//
// 1. The harness builds the command (R31, arguments.ts): typed values, no shell, no option the manifest does not name.
// 2. Paths are checked on the host with no link followed (R32, paths.ts): each component lstat'ed, a link anywhere or a
//    hard-linked file refused, the copy made through an O_NOFOLLOW descriptor whose identity is the checked file's;
//    the credential deny list and every stored secret value refused in what is read.
// 3. Only copies exist (R30): the command runs in a fresh container in which no host path is mounted — its read set
//    streamed in as one tar owned 1000:1000, its write paths copied out after it exits, read by the tar reader's entry
//    rules, and written back only once the whole tar is read within its bounds.
// 4. Credentials live for one command (R33): set on its container alone; its output redacted, then cut.
// 5. The network is the plugin's (R6): its container is on the (plugin, channel) network, reaching only the proxy.
//
// The call — checks, copy in, command, copy out, and each write-back up to its move into the channel space — is
// bounded by the command's timeoutMs, each copy also by 60 s; past either, what runs is killed, the container removed,
// nothing more written back, and the call ends `timeout` whatever step it was in, a wait for the space's lock included
// (the cleanup review's R2-DESIGN-021). A consequential call whose command had started ends `unknown_outcome` whatever
// failed, its write-back refused too (R12 (c); R2-DESIGN-020). A move into the space once begun, and its staging
// folder's removal, run to their own bound (WRITE_BACK_FINISH_MS in files/index.ts, 60 s) rather than be cut short
// half-moved, and the container's removal to its own 60 s (the cleanup review's R1-DOCS-004: this said the whole call
// was bounded by timeoutMs).

import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, readlink, realpath, rename, rm, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';

import { present } from '../../shared/assert-present.js';
import { hasErrno } from '../../shared/errno.js';
import type { ChannelBounds } from '../../shared/allowance.js';
import { fileNameProblem } from '../../shared/files.js';
import { canonicalJson } from '../../shared/jcs.js';
import type { CommandDeclaration, TeamPackManifest } from '../../shared/modules.js';
import { byCodeUnit } from '../../shared/order.js';
import type { ContainerRuntime, CopyOutcome, PluginContainer, PluginSpec } from '../container-runtime/index.js';
import { envRepository, installedEnvDigest } from '../python/env-image.js';
import { PythonServerRefused, pythonWorkDir, type HostCallResult, type HostEnvironment } from '../python/server.js';
import { SpaceNotMade, type FileSpaces } from '../files/index.js';
import type { Logger } from '../log.js';
import {
  TarParser,
  padOf,
  tarEntryHeader,
  tarHardLink,
  tarSymlink,
  type TarFormatFailure,
  type TarHeader,
  type TarReader,
} from '../state/index.js';
import type { JobArgument, PathArgument } from './arguments.js';
import { EngineFailed } from '../engine-store/index.js';
import { buildArguments } from './arguments.js';
import { cutResult } from './cut.js';
import type { CallOutcome, SetTimer } from './host.js';
import type { InstalledModule } from './images.js';
import { normalPluginPath, resolvePluginPath, writeRefusal, type AllowedRoot, type ResolvedPath } from './paths.js';
import { redact } from './redact.js';
import type { StepProgress } from './tool-progress.js';
import { deniedBy } from '../../shared/credentials.js';

/** A call's read set at most, and a named root's write-back at most (R30). */
export interface PluginBounds {
  /** The read set's regular files; a folder is not counted. */
  readonly readFiles: number;
  readonly readBytes: number;
  /** A root write-back's tar entries, its folders and its top folder each counted. */
  readonly writeEntries: number;
  readonly writeBytes: number;
}

/** R30's bounds: 10,000 files and 1 GiB read, 10,000 entries and 1 GiB written back into a root. */
export const PLUGIN_BOUNDS: PluginBounds = {
  readFiles: 10_000,
  readBytes: 1024 * 1024 * 1024,
  writeEntries: 10_000,
  writeBytes: 1024 * 1024 * 1024,
};
/** Each copy's own bound (R30: DOCKER_TIMEOUT_MS). */
const COPY_TIMEOUT_MS = 60_000;
/** A command's stdout and stderr, each, at most (R33). */
export const MAX_CAPTURE_BYTES = 256 * 1024;

/** A folder of the call folder as the write-back first saw it (R2-SECURITY-003): its path, device and inode. */
interface OutFolder {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

/**
 * darwin's `O_NOFOLLOW_ANY` (`#define O_NOFOLLOW_ANY 0x20000000` in `MacOSX27.2.sdk` `usr/include/sys/fcntl.h:159`, read
 * 2026-11-14; macOS 11 and later): an open fails ELOOP when **any** component of its path is a
 * symbolic link, not only the last as `O_NOFOLLOW` does (the two together are EINVAL). Every file the daemon opens in
 * a host call's folder — written into `in/`, read back from `out/` — is opened with it, on a path built from the
 * realpath of the pack's work folder, so nothing a running server swaps in can point the open outside the call
 * folder (the code review's R2-SECURITY-003, R1-SECURITY-001/002). A host call runs only on macOS: its server runs
 * under the App Sandbox, signed by `codesign` (`python/bundle.ts`).
 */
const O_NOFOLLOW_ANY = 0x2000_0000;

/**
 * The peak of the rung a laddered command's call names, or its default's when it names none (image-generation R2;
 * resource-scheduler R11): buildArguments has held the argument to the ladder's values. Undefined with no ladder.
 */
function calledRungPeak(request: PluginCallRequest): number | undefined {
  const manifest = request.plugin.manifest;
  if (manifest.kind !== 'TeamPack') return undefined;
  const ladder = manifest.commands.find((c) => c.name === request.command.name)?.ladder;
  if (ladder === undefined) return undefined;
  const given = (request.arguments as Readonly<Record<string, unknown>>)[ladder.argument];
  const called = typeof given === 'string' ? given : ladder.default;
  return present(
    ladder.rungs.find((r) => r.value === called),
    `${request.command.name}'s called rung (buildArguments checked it)`,
  ).peakGiB;
}

/**
 * A refusal or failure of the call, as the reason the model sees and the detail the log keeps; the agent is answered
 * the detail as {@link asAgentSees} maps it, no host path in it.
 */
class CallFailed extends Error {
  constructor(
    readonly reason:
      | 'invalid_arguments'
      | 'path_refused'
      | 'engine'
      | 'input_too_large'
      | 'output_too_large'
      | 'space_full'
      | 'timeout'
      | 'module_unavailable'
      | 'insufficient_resources'
      | 'unknown_outcome',
    readonly detail: string,
  ) {
    super(detail);
    this.name = 'CallFailed';
  }
}

/**
 * Finds any of `secrets` in a stream of chunks, across chunk boundaries (R32's content check); the coding agent's copy-in
 * scans every object of the branch with it (docs/plans/archive/coding-agent.md R12).
 */
export class SecretScanner {
  private tail = Buffer.alloc(0);
  private readonly needles: readonly Buffer[];
  private readonly keep: number;
  found = false;
  constructor(secrets: readonly string[]) {
    this.needles = secrets.filter((s) => s.length > 0).map((s) => Buffer.from(s, 'utf8'));
    this.keep = Math.max(0, ...this.needles.map((n) => n.length - 1));
  }
  push(chunk: Buffer): void {
    if (this.found || this.needles.length === 0) return;
    const window = Buffer.concat([this.tail, chunk]);
    if (this.needles.some((n) => window.includes(n))) this.found = true;
    this.tail = window.subarray(Math.max(0, window.length - this.keep));
  }
}

/** One regular file of the read set: where it lies on the host (named roots), its identity and size, its name in the container's tar. */
interface HostFile {
  readonly host: string;
  readonly tarName: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
}

/** A file a write-back has open for one entry: its descriptor and its host path. */
interface OpenFile {
  readonly handle: FileHandle;
  readonly path: string;
}

/** What a tar entry's type is, when it is none of the ones EntryRules allows (helper of {@link EntryRules.entry}). */
function kindOfDisallowedEntry(type: string): string {
  if (type === '1') return 'a hard link';
  if (type === '2') return 'a symbolic link';
  return `a special file (type ${JSON.stringify(type)})`;
}

/** A reader of a tar copied out of a container or the space: only directories and regular files, under one top name. */
class EntryRules implements TarReader {
  constructor(
    private readonly onEntry: (name: string, header: TarHeader) => Promise<TarFormatFailure | undefined>,
    private readonly onData: (chunk: Buffer) => Promise<void>,
    private readonly onEnd: () => Promise<TarFormatFailure | undefined>,
  ) {}
  async entry(header: TarHeader): Promise<TarFormatFailure | undefined> {
    if (header.type !== '0' && header.type !== '\0' && header.type !== '5') {
      const kind = kindOfDisallowedEntry(header.type);
      return { entry: header.name, detail: `${kind} is not a directory or a regular file` };
    }
    const name = header.name.replace(/\/$/, '');
    const parts = name.split('/');
    if (name.startsWith('/') || parts.some((p) => p === '' || p === '.' || p === '..'))
      return { entry: header.name, detail: 'a name that is absolute or climbs out' };
    return this.onEntry(name, header);
  }
  async data(chunk: Buffer): Promise<void> {
    await this.onData(chunk);
  }
  async entryEnd(): Promise<TarFormatFailure | undefined> {
    return this.onEnd();
  }
  async end(): Promise<void> {}
}

export interface PluginCallRequest {
  readonly agent: string;
  readonly channel: string;
  readonly plugin: InstalledModule;
  readonly command: CommandDeclaration;
  readonly arguments: unknown;
  readonly roots: readonly AllowedRoot[];
  /**
   * The team spaces its member is a member of (model-training-team R29): a `space:<name>/…` path argument is accepted
   * only for one of these. Absent, or [], for an agent of no team or a member of none, which every such path refuses.
   */
  readonly spaces?: readonly string[];
  readonly consequential: boolean;
  readonly idempotencyKey?: string;
  /** Aborted when the call must end at once: its agent gone (not for a consequential call), or the daemon stopping. */
  readonly abandon: AbortSignal;
  /** Where a `host` command's step lines go while it runs (docs/plans/archive/image-generation.md R25); a container's has none. */
  readonly onStep?: (progress: StepProgress) => void;
  /**
   * Each `engineTool` argument's tool, by argument name, its path checked again at this call (docs/plans/archive/model-builds.md
   * R26: EngineStore.tool or packTool); absent for a command that has none. Called first, before anything runs: an
   * EngineFailed it throws answers `engine`, its detail `<reason>: <detail>`.
   */
  readonly engineTools?: () => Promise<ReadonlyMap<string, string>>;
}

/** A job's arguments at its start (resource-scheduler R15–R17; {@link PluginRunner.jobArguments}). */
export type JobArguments =
  | {
      readonly ok: true;
      readonly argumentsSha256: string;
      /** The arguments' canonical text, whose sha256 `argumentsSha256` is (R29: kept for the collect). */
      readonly argumentsJson: string;
      readonly jobs: readonly JobArgument[];
      readonly environment: HostEnvironment;
      /** The environment's `job.entry`, absolute (R17). */
      readonly jobEntry: string;
      /** The command's job block (R14), its peak the called rung's for a laddered command. */
      readonly job: {
        readonly gpu: boolean;
        readonly resumable: boolean;
        readonly diskGiB: number;
        readonly floorGiB: number;
        readonly peakGiB: number;
      };
      readonly fill: (
        folders: { readonly in: string; readonly out: string },
        stop: AbortSignal,
      ) => Promise<Record<string, string | readonly string[]>>;
    }
  | { readonly ok: false; readonly reason: 'invalid_arguments' | 'module_unavailable'; readonly detail: string };

/** What one collect copies at most, in bytes (resource-scheduler R29): 4 GiB. */
const COLLECT_MAX_BYTES = 4 * 2 ** 30;
/** R29's bound on a collect. */
const COLLECT_TIMEOUT_MS = 600_000;

/** A job's collect (resource-scheduler R29; {@link PluginRunner.collectJob}): the call's request, the job's sealed output. */
export type JobCollectRequest = PluginCallRequest & {
  /** `ASHA_HOME/jobs/<channel>/<id>/out/`, which no sandbox can write (R35). */
  readonly sealedOut: string;
  /** The record's `outputs`: each sealed file's path under `out/`, and its size. */
  readonly outputs: readonly { readonly path: string; readonly size: number }[];
};

/** A collect's answer: the write paths copied, as the agent named them, or a host call's write-back refusal. */
export type JobCollected =
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly reason: CallFailed['reason']; readonly detail: string };

/**
 * A call's path arguments once checked ({@link PluginRunner.checkReadSet}): every one resolved, in the order built;
 * the reads among them, each file or folder once; the writes; and the read set's host files and folders.
 */
interface CheckedPaths {
  readonly resolved: readonly ResolvedPath[];
  readonly reads: readonly ResolvedPath[];
  readonly writes: readonly ResolvedPath[];
  readonly hostFiles: readonly HostFile[];
  readonly hostDirs: ReadonlySet<string>;
}

/** The host executor's server (3d-modeler R7): one `POST /call` per command, the server started on the first call. */
export interface PythonCaller {
  call(
    env: HostEnvironment,
    command: string,
    args: Readonly<Record<string, string | readonly string[]>>,
    dir: string,
    timeoutMs: number,
    onStep?: (progress: StepProgress) => void,
    /** A laddered call's rung peak, admitted before it is posted (resource-scheduler R11). */
    rungPeakGiB?: number,
  ): Promise<HostCallResult>;
}

export interface PluginRunnerProps {
  readonly runtime: Pick<ContainerRuntime, 'pluginContainer'>;
  /** Whether the image `<repository>:<digest hex>` exists (3d-modeler R4): a pack command's env image. */
  readonly imagePresent: (repository: string, digest: string) => Promise<boolean>;
  /** The host executor's server (3d-modeler R7): a pack `host` command's call goes through it. */
  readonly pythonServer: PythonCaller;
  /** A pack `host` environment's server-side identity (R7): its venv, entry, bundle id and models, composed by the daemon. */
  readonly pythonHostEnv: (plugin: InstalledModule, envId: string) => Promise<HostEnvironment>;
  /** The command that installs a module (host-pack-auto-install R5): its tree folder when the repository ships it. */
  readonly installCommand: (id: string) => string;
  readonly slot: (
    module: string,
    channel: string,
  ) => Promise<
    { readonly network: string; readonly image: string; readonly secrets: Readonly<Record<string, string>> } | undefined
  >;
  readonly files: Pick<FileSpaces, 'readForPlugin' | 'writeFromPlugin' | 'boundsOf'>;
  /** Every value the secret store holds (R32: a file holding one is refused). */
  readonly storedSecrets: () => Promise<readonly string[]>;
  readonly logger: Logger;
  readonly ashaHome: string;
  /** The model cache (`ASHA_MODELS_DIR`, which may lie outside the home): named `$ASHA_MODELS_DIR` to the agent. */
  readonly modelsDir: string;
  /** The checkout or release root the tree's modules ship in: named `<asha>` to the agent. */
  readonly checkout: string;
  /** The user's home, which holds a host server's socket (`~/Library/Containers/…`): named `~` to the agent. */
  readonly userHome: string;
  readonly stagingDir: string;
  readonly newId: () => string;
  readonly now: () => number;
  /** The call's bound (R30): injected, so a test passes it on its own clock. */
  readonly setTimer: SetTimer;
  /** Between the read set's checks and its copy: a test swaps a file for a link here (A28); production does nothing. */
  readonly afterChecks: () => Promise<void>;
  /** The read and write-back bounds: {@link PLUGIN_BOUNDS} unless a test sets its own, so it needs no 10,000 files. */
  readonly bounds?: PluginBounds;
}

/** A stream's capture, redacted before the cut's marker is added, so a secret cut at the capture's end is still found (B-14). */
export function captureText(kept: Buffer, total: number, secrets: readonly string[]): string {
  const text = redact(kept.toString('utf8'), secrets);
  return total > kept.length
    ? `${text} [${String(total - kept.length)} bytes past the ${String(MAX_CAPTURE_BYTES)}-byte capture]`
    : text;
}

/**
 * A host call's stdout or stderr as it reaches the model: redacted, cut when past the capture bound (R4, R7), and
 * mapped by `map` ({@link asAgentSees}). Only the kept bytes are mapped, so the mapping's work is bounded whatever the
 * server sent; a mapping may lengthen its text, so the mapped text is cut to the bound again. The marker counts the
 * bytes not shown: the host's cut before the mapping and the mapped text's after it (the code review's R1-DESIGN-002).
 */
export function captureHostText(
  text: string,
  secrets: readonly string[],
  map: (kept: string) => string = (kept) => kept,
): string {
  const redacted = redact(text, secrets);
  const bytes = Buffer.byteLength(redacted, 'utf8');
  const kept = bytes <= MAX_CAPTURE_BYTES ? redacted : prefixOfBytes(redacted, MAX_CAPTURE_BYTES);
  const mapped = map(kept);
  const mappedBytes = Buffer.byteLength(mapped, 'utf8');
  const shown = mappedBytes <= MAX_CAPTURE_BYTES ? mapped : prefixOfBytes(mapped, MAX_CAPTURE_BYTES);
  const past = bytes - Buffer.byteLength(kept, 'utf8') + mappedBytes - Buffer.byteLength(shown, 'utf8');
  return past === 0 ? shown : `${shown} [${String(past)} bytes past the ${String(MAX_CAPTURE_BYTES)}-byte capture]`;
}

/** The host places the agent is told of by name, from the composition root (see {@link asAgentSees}). */
interface HostPlaces {
  readonly ashaHome: string;
  readonly modelsDir: string;
  readonly checkout: string;
  readonly userHome: string;
}

/**
 * One host prefix and what the agent is shown in its place; `agent` when what it is shown is a path of the agent's
 * own (`/channel/…`, `/roots/…`, a path it gave), kept as it is.
 */
interface Naming {
  readonly host: string;
  readonly as: string;
  readonly agent: boolean;
}

/** The characters that end a word of host text: a blank, a quote, a bracket, a comma or a semicolon. */
const STOP = String.raw`\s'"\x60<>()[\]{},;`;
/** The two private-use characters that bracket a named place's number while the floor runs (see {@link asAgentSees}). */
const MARK_OPEN = '\uE000';
const MARK_CLOSE = '\uE001';
/**
 * The characters that join two words of a command line or a list without a blank: a pipe, a glob's `*`, an `&` and
 * NUL. A kept path (a named place's rest, the agent's own) ends at one, and a word may start after it, so no host
 * path rides through on a kept one (the code review's R2-SECURITY-003: `~/x|/Users/someone/y`).
 */
const JOINERS = String.raw`|*&\x00`;
/**
 * Where a word may start: the text's start, or after a {@link STOP}, an `=`, a `:` (`HOME=/x`, `error:/x`) or one of
 * the {@link JOINERS}.
 */
const WORD_START = String.raw`(?<![^${STOP}=:${JOINERS}])`;
/** {@link WORD_START} as one character's test: whether a word may start after `c`. */
const WORD_BEFORE = new RegExp(String.raw`^[${STOP}=:${JOINERS}]$`, 'u');
/**
 * A character of a kept path (a named place's rest, the agent's own): not a stop, `:`, `=` or one of the
 * {@link JOINERS}; `.` not ending it.
 */
const KEPT_CHAR = String.raw`(?:[^${STOP}.:=${JOINERS}\uE000\uE001]|\.(?=[^${STOP}]))`;
/** {@link KEPT_CHAR} at the start of a string: whether a kept path goes on there. */
const KEPT_AT = new RegExp(`^${KEPT_CHAR}`, 'u');
/** A character of an unknown path's name: not a stop; `.` and `:` not ending it; `'` before a letter (`o'brien`). */
const PATH_NAME_CHAR = String.raw`(?:[^${STOP}.:\uE000\uE001]|[.:](?=[^${STOP}])|'(?=[\p{L}\p{N}]))`;
/** A character of an unknown path: blanks too, when a name goes on after them (`/Volumes/John Smith/x.png`). */
const PATH_CHAR = String.raw`(?:${PATH_NAME_CHAR}|[ \t]+${PATH_NAME_CHAR})`;
/**
 * The top-level folders of a macOS or Linux host: a `/` inside a word (`-L/private/…`, `3/var/…`) followed by one
 * starts a host path, where one followed by any other name (`i/o`, `pack_host/mesh`) is the word's own.
 */
const HOST_TOP_FOLDERS = [
  'Applications',
  'Library',
  'Network',
  'System',
  'Users',
  'Volumes',
  'bin',
  'cores',
  'dev',
  'etc',
  'home',
  'lib',
  'media',
  'mnt',
  'nix',
  'opt',
  'private',
  'proc',
  'root',
  'run',
  'sbin',
  'snap',
  'srv',
  'sys',
  'tmp',
  'usr',
  'var',
];
/**
 * What may follow a named place for it to be that place and not a longer name sharing its spelling: a `/` (or the
 * `\` of a JSON-escaped one), the text's or the line's end, a quote, a bracket, `,`, `;`, or a full stop or colon
 * ending a sentence. Not a blank: a blank may continue a name (`/Volumes/data copy`), so a place followed by one is
 * left to the floor.
 */
const PLACE_END = String.raw`(?=\/|\\(?=\/)|$|[\r\n'"\x60<>()[\]{},;]|[.:](?:$|[${STOP}]))`;
/**
 * A `..` segment of a named place's rest (`~/../bob`, `\/..\/`): the rest is kept up to it and hidden from it, as it
 * may climb out of the place to any other (the code review's R2-SECURITY-003).
 */
const CLIMB = /\\?\/\.\.(?=\\?\/|$)/u;

/** `name` matched whatever its letters' case, as a case-insensitive file system (APFS's default) finds it. */
function anyCase(name: string): string {
  return Array.from(name, (c) =>
    c.toLowerCase() === c.toUpperCase() ? c : `[${c.toLowerCase()}${c.toUpperCase()}]`,
  ).join('');
}

/**
 * The floor, one pass over the text with each named place replaced by its mark: a mark and the rest of its path
 * (kept); a URL with a host (kept); a `file://`-style URL's path (hidden); the agent's own `/channel` or `/roots`
 * path (kept); a `/` (or `\/`) starting a word and followed by a name, or inside a word and followed by a host's
 * top-level folder or a named place's first folder, through to the end of its line or a stop (hidden).
 */
function floorOf(tops: readonly string[]): RegExp {
  const top = [...new Set([...HOST_TOP_FOLDERS, ...tops])].map((name) => anyCase(literal(name))).join('|');
  // Matches "/private/x y" whole, "-L/var/lib"'s "/var/lib", "\/Users\/x" and "/channel/a.txt" (then kept); rejects
  // the "/o" of "i/o" and the "/mesh" of "pack_host/mesh".
  return new RegExp(
    [
      String.raw`\uE000(?<mark>\d+)\uE001(?<rest>${KEPT_CHAR}*)`,
      String.raw`${WORD_START}(?<url>[A-Za-z][A-Za-z\d+.-]*:\/\/[^${STOP}\/\uE000\uE001][^${STOP}\uE000\uE001]*)`,
      String.raw`${WORD_START}(?<scheme>[A-Za-z][A-Za-z\d+.-]*:\/\/)\/${PATH_CHAR}*`,
      String.raw`${WORD_START}(?<own>\/(?:channel|roots)(?!(?!\/)${KEPT_CHAR})${KEPT_CHAR}*)`,
      String.raw`${WORD_START}\\?\/(?=${PATH_NAME_CHAR})${PATH_CHAR}*`,
      String.raw`\\?\/(?:${top})(?![^${STOP}\/\\.:])${PATH_CHAR}*`,
    ].join('|'),
    'gu',
  );
}
/** What the agent is shown for an absolute host path none of the named places holds. */
const UNNAMED_HOST_PATH = '<host path>';

/** `text` with every regular-expression syntax character escaped. */
function literal(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** A place's spelling without its trailing separator (`/` itself kept), so `<place>/x` is matched whatever was given. */
function placeOf(path: string): string {
  return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
}

/**
 * The paths an agent gave as a call's path arguments — those its command declares `path`, checked by
 * buildArguments, so each is at most 1,024 bytes — as given and as a refusal names them (normalPluginPath: `..` and
 * a trailing slash removed — the code review's R1-DESIGN-001): a detail naming one tells it nothing it did not know,
 * so {@link asAgentSees} keeps it. A string argument is not one: kept, it would confirm a host path the agent guessed
 * (the code review's R2-SECURITY-004).
 */
function pathsGiven(paths: readonly PathArgument[]): ReadonlySet<string> {
  return new Set(paths.flatMap(({ value }) => [value, normalPluginPath(value)]));
}

/** The mark of the naming numbered `index`, as the floor finds it (see {@link asAgentSees}). */
function markOf(index: number): string {
  return `${MARK_OPEN}${String(index)}${MARK_CLOSE}`;
}

/** Every index of `text` at which `part` starts, overlapping ones too. */
function indexesOf(text: string, part: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) found.push(at);
  return found;
}

/**
 * `text` with each path the agent gave (numbered from `first`) replaced by its mark where it is a whole word: a word
 * starts where it starts ({@link WORD_START}) and ends where it ends (no {@link KEPT_CHAR} follows), the leftmost
 * first and, of two at one place, the longer. Matched as literal text, never as a pattern: a given path is the
 * agent's own text, and compiled into one it made the mapping's time grow with its length and, past about 40,000
 * characters, throw (the code review's R2-SECURITY-001).
 */
function markedGiven(text: string, given: readonly string[], first: number): string {
  const found = given
    .flatMap((path, i) => indexesOf(text, path).map((at) => ({ at, end: at + path.length, index: first + i })))
    .filter(
      ({ at, end }) => (at === 0 || WORD_BEFORE.test(text.charAt(at - 1))) && !KEPT_AT.test(text.slice(end, end + 2)),
    )
    .toSorted((a, b) => a.at - b.at || b.end - a.end);
  const chosen = found.reduce<typeof found>((kept, f) => {
    if ((kept.at(-1)?.end ?? 0) <= f.at) kept.push(f);
    return kept;
  }, []);
  const between = chosen.map((f, k) => text.slice(chosen[k - 1]?.end ?? 0, f.at) + markOf(f.index));
  return between.join('') + text.slice(chosen.at(-1)?.end ?? 0);
}

/**
 * `text` with each of `namings` (matched at a word's start, longest first, ended by `end`) replaced by its mark. The
 * namings are the composition root's places and a recipe's roots, never the agent's text ({@link markedGiven}).
 */
function marked(text: string, namings: readonly Naming[], first: number, end: (n: Naming) => string): string {
  if (namings.length === 0) return text;
  const order = namings.map((n, i) => ({ n, i: first + i })).toSorted((a, b) => b.n.host.length - a.n.host.length);
  // For the home /Users/u: matches "/Users/u" in "cd /Users/u/x" and "/Users/u." at a sentence's end; rejects it in
  // "/Users/u copy/x", "/Users/u-old" and "/channel/Users/u".
  const alternatives = order.map(({ n }) => literal(n.host) + end(n)).join('|');
  const pattern = new RegExp(`${WORD_START}(?:${alternatives})`, 'gu');
  const byHost = new Map(order.toReversed().map(({ n, i }) => [n.host, i]));
  return text.replace(pattern, (match) => markOf(present(byHost.get(match), 'the mark of a place just matched')));
}

/**
 * Host text as the agent may see it (docs/architecture/modules.md, "an agent never sees … a host path"): a failed
 * call's detail, and a host server's stdout and stderr. Three steps.
 *
 * 1. The paths the agent gave as path arguments are kept as given, each where a word starts and as a whole word,
 *    found as literal text ({@link markedGiven}).
 * 2. Each place the agent is told of is named where a word starts, the longest first so a place inside another is
 *    named as itself: a host call folder's `in/` and `out/` as the command was given them (`/channel/…`,
 *    `/roots/<root>/…`), each named root as `/roots/<name>`, the model cache as `$ASHA_MODELS_DIR`, the asha home as
 *    `$ASHA_HOME`, the checkout the tree's modules ship in as `<asha>` and the user's home as `~` (a host server's
 *    socket lies in `~/Library/Containers/<bundle id>/Data/`) — the home JSON-escaped (`\/Users\/<name>`) and
 *    root-relative (`Users/<name>`, as tar prints it) too. A place's own spelling is matched literally, a blank in it
 *    too; it is that place only when a `/`, a quote, a bracket, `,`, `;`, a sentence's end or the line's end follows
 *    it — never a blank or a letter, which may go on to a longer name (`/Volumes/data copy`, `~-old`).
 * 3. The floor: any other absolute path is shown as `<host path>` — a `/` (or `\/`) starting a word, or inside a word
 *    followed by a host's top-level folder or a named place's first folder (`-L/private/…`, `3/var/…`) — from that
 *    `/` to the end of its line or the next quote, bracket, `,`, `;` or sentence end, blanks included: a host path's
 *    name may hold a blank, and hiding a sentence's tail is better than leaking a path's. Kept: the agent's own
 *    `/channel` and `/roots/…` paths whole (a place's spelling inside one too), a URL with a host, and a word's own
 *    relative path (`i/o`, `pack_host/mesh`). The named places are only the common ones; a host error can name any
 *    path (a temporary folder, a dylib, `/private/var/…`), and only the floor makes the promise hold for all of them.
 *    In a named place's rest or a URL, the user's home in any of its three forms is `~` too. A named place's rest ends
 *    at a stop, a `:`, an `=` or one of the {@link JOINERS} (`|`, `*`, `&`, NUL), after which a word starts again;
 *    from a `..` segment in it on, it is hidden as `<host path>`.
 *
 * While the floor runs, each place is a private-use mark (U+E000, its number, U+E001); those two characters in the
 * host's own text are shown as U+FFFD, so no text can pose as a mark.
 *
 * Since 2026-11-04, the code review's R1-SECURITY-001 and -002 (an absolute path after a letter, digit or `:`, a
 * JSON-escaped or relative home, a sibling with a blank, a path with a blank, the agent's own path named) and before
 * that its R3-SECURITY-001: the model cache outside the home, a tree pack's folder in the checkout and the server's
 * socket reached the agent whole, the user's home and name in them; before that, the unit-test review's R2-SEM-002
 * (a root's or a call folder's host path) and the code review of text-to-image step 4's R1-SECURITY-001.
 */
export function asAgentSees(
  text: string,
  places: HostPlaces,
  roots: readonly AllowedRoot[],
  callFolder: string | undefined,
  given: ReadonlySet<string>,
): string {
  const givenPaths = [...given];
  const ownGiven: readonly Naming[] = givenPaths.map((path) => ({ host: path, as: path, agent: true }));
  // The user's home as it is, JSON-escaped (`\/Users\/<name>`) and root-relative (`Users/<name>`, as tar prints it).
  const home = placeOf(places.userHome);
  const homeForms = [home, home.replaceAll('/', String.raw`\/`), home.slice(1)].filter((form) => form.includes('/'));
  const folder: readonly Naming[] =
    callFolder === undefined
      ? []
      : [
          { host: `${join(callFolder, 'in')}${sep}`, as: '/', agent: true },
          { host: `${join(callFolder, 'out')}${sep}`, as: '/', agent: true },
        ];
  const named: readonly Naming[] = [
    ...folder,
    ...roots.map((root) => ({ host: placeOf(root.host), as: `/roots/${root.name}`, agent: true })),
    { host: placeOf(places.modelsDir), as: '$ASHA_MODELS_DIR', agent: false },
    { host: placeOf(places.ashaHome), as: '$ASHA_HOME', agent: false },
    { host: placeOf(places.checkout), as: '<asha>', agent: false },
    ...homeForms.map((form) => ({ host: form, as: '~', agent: false })),
  ];
  const all = [...ownGiven, ...named];
  const unmarked = text.replaceAll(MARK_OPEN, '\uFFFD').replaceAll(MARK_CLOSE, '\uFFFD');
  const withGiven = markedGiven(unmarked, givenPaths, 0);
  const withPlaces = marked(withGiven, named, ownGiven.length, (n) => (n.host.endsWith(sep) ? '' : PLACE_END));
  const withoutHome = (rest: string): string => homeForms.reduce((t, form) => t.replaceAll(form, '~'), rest);
  // Each place's first folder: split at "/" or "\\" ("/Volumes/data" -> "Volumes"; "\\/Users\\/a" -> "Users").
  const tops = named.flatMap((n) =>
    n.host
      .split(/[\\/]/)
      .filter((part) => part !== '')
      .slice(0, 1),
  );
  return withPlaces.replace(floorOf(tops), (match, ...args: unknown[]) => {
    const groups = args.at(-1) as Record<string, string | undefined>;
    if (groups['mark'] !== undefined) {
      const naming = present(all[Number(groups['mark'])], `the naming marked ${groups['mark']}`);
      const whole = present(groups['rest'], 'the rest of a marked place (its group always takes part)');
      const climb = CLIMB.exec(whole);
      const rest = climb === null ? whole : whole.slice(0, climb.index);
      const hidden = climb === null ? '' : UNNAMED_HOST_PATH;
      return naming.agent ? `${naming.as}${rest}${hidden}` : `${naming.as}${withoutHome(rest)}${hidden}`;
    }
    if (groups['url'] !== undefined) return withoutHome(match);
    if (groups['scheme'] !== undefined) return `${groups['scheme']}${UNNAMED_HOST_PATH}`;
    if (groups['own'] !== undefined) return match;
    return UNNAMED_HOST_PATH;
  });
}

/** The longest prefix of `text` (whole characters) whose UTF-8 bytes are at most `bytes`. */
function prefixOfBytes(text: string, bytes: number): string {
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(chars.slice(0, mid).join(''), 'utf8') <= bytes) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join('');
}

/**
 * A consequential call's failure once its command has started (R12 (c)): whatever failed — its write-back refused
 * `path_refused`, `output_too_large` or `space_full` too — it ends `unknown_outcome`, since the command may have taken
 * effect, the reason it would have had kept at the head of its detail (the cleanup review's R2-DESIGN-020: a refused
 * write-back kept its own reason, and the user saw a call that had run as one that had not). Helper of
 * {@link PluginRunner.call}.
 */
function unknownOutcome(failed: CallFailed): CallFailed {
  return new CallFailed('unknown_outcome', `${failed.reason}: ${failed.detail}`);
}

/**
 * The call's engineTool paths (docs/plans/archive/model-builds.md R26), checked before anything runs; none for a command that
 * has no such argument. An EngineFailed is the call's `engine`, its detail `<reason>: <detail>`; any other error is
 * thrown as it is (helper of {@link PluginRunner.call}).
 */
async function engineToolPaths(request: PluginCallRequest): Promise<ReadonlyMap<string, string>> {
  if (request.engineTools === undefined) return new Map();
  try {
    return await request.engineTools();
  } catch (error) {
    if (error instanceof EngineFailed) throw new CallFailed('engine', error.message);
    throw error;
  }
}

export class PluginRunner {
  private readonly bounds: PluginBounds;

  constructor(private readonly props: PluginRunnerProps) {
    this.bounds = props.bounds ?? PLUGIN_BOUNDS;
  }

  /**
   * Resolves every argument path and checks the whole read set (R30, R32), before anything is created: each read
   * path walked (a root) or scanned (the channel), each host file scanned again for a stored secret, the set's size
   * counted throughout. `pathsIn` is pushed into as each read path starts, so a failure midway still names what was
   * read so far (helper of {@link call}, split out to keep its cognitive complexity down).
   */
  private async checkReadSet(
    request: PluginCallRequest,
    built: { readonly argv: readonly string[]; readonly paths: readonly PathArgument[] },
    secrets: readonly string[],
    signal: AbortSignal,
    pathsIn: string[],
  ): Promise<CheckedPaths> {
    const resolved: ResolvedPath[] = [];
    for (const path of built.paths) {
      const r = resolvePluginPath(path, request.roots, this.props.ashaHome, request.spaces ?? []);
      if ('problem' in r) throw new CallFailed(r.reason ?? 'path_refused', `argument ${path.name}: ${r.problem}`);
      resolved.push(r);
    }
    // A read path named twice in the same way — a `paths` list may repeat a file (docs/plans/archive/film-crew.md R24b) — is
    // read, counted and copied once: the command is still given it at each place it was named, each mapped from its
    // own resolution (`resolved`). Named once recursively and once not, it is two reads, each with its own check: a
    // folder a list names is refused as a directory whatever else names it.
    const sameRead = (a: ResolvedPath, b: ResolvedPath): boolean =>
      b.mode === 'read' && a.container === b.container && a.recursive === b.recursive;
    const reads = resolved.filter((r, i) => r.mode === 'read' && resolved.findIndex((o) => sameRead(r, o)) === i);
    const writes = resolved.filter((r) => r.mode === 'write');
    const hostFiles: HostFile[] = [];
    const hostDirs = new Set<string>();
    let readBytes = 0;
    let readFiles = 0;
    const count = (bytes: number): void => {
      readFiles += 1;
      readBytes += bytes;
      if (readFiles > this.bounds.readFiles || readBytes > this.bounds.readBytes)
        throw new CallFailed(
          'input_too_large',
          `the read set is over ${String(this.bounds.readFiles)} files or ${String(this.bounds.readBytes)} bytes`,
        );
    };
    for (const r of reads) {
      pathsIn.push(r.container);
      if (r.kind === 'root') await this.walkRoot(r, hostFiles, hostDirs, count, signal);
      else await this.scanChannel(request.channel, r, secrets, count, signal);
    }
    for (const file of hostFiles) await this.scanHostFile(file, secrets, signal);
    return { resolved, reads, writes, hostFiles, hostDirs };
  }

  /**
   * Streams the read set into the container (R30), bounded by the call's clock; a failure found while streaming
   * (`failure`, set by {@link readSet}) takes priority over the copy's own outcome (helper of {@link call}).
   */
  private async copyIntoContainer(
    channel: string,
    container: PluginContainer,
    reads: readonly ResolvedPath[],
    hostFiles: readonly HostFile[],
    hostDirs: ReadonlySet<string>,
    writes: readonly ResolvedPath[],
    secrets: readonly string[],
    signal: AbortSignal,
    started: number,
    timeoutMs: number,
  ): Promise<void> {
    const failure: { value?: CallFailed } = {};
    // The read set's producers end with the copy, whatever ended it: a channel read waiting for the copy to take its
    // chunks is woken and stops, so it releases the channel's lock (review of 2026-10-02, H5).
    const readDone = new AbortController();
    const archive = this.readSet(
      channel,
      reads,
      hostFiles,
      hostDirs,
      writes,
      secrets,
      failure,
      AbortSignal.any([signal, readDone.signal]),
    );
    let copied: Awaited<ReturnType<PluginContainer['copyIn']>>;
    try {
      copied = await container.copyIn(archive, this.left(started, timeoutMs), signal);
    } finally {
      readDone.abort();
    }
    if (failure.value !== undefined) throw failure.value;
    if (copied.kind === 'timeout') throw new CallFailed('timeout', 'the copy into the container passed its bound');
    if (copied.code !== 0)
      throw new CallFailed('module_unavailable', `the copy into the container failed: ${copied.stderr}`);
  }

  /** One call (R30–R33). Every outcome is data; a refused path never starts a container. */
  async call(request: PluginCallRequest): Promise<CallOutcome> {
    const started = this.props.now();
    const { plugin, command } = request;
    const module = plugin.manifest.id;
    const argumentsSha256 = createHash('sha256').update(canonicalJson(request.arguments)).digest('hex');
    const pathsIn: string[] = [];
    const pathsBack: string[] = [];
    // A host call's folder, once made: a failure's detail is mapped out of it before the agent sees it.
    const hostFolder: { value?: string } = {};
    let commandStarted = false;
    const bound = new CallFailed('timeout', `the call passed its bound of ${String(command.timeoutMs)} ms`);
    const deadline = new AbortController();
    const cancelBound = this.props.setTimer(() => {
      deadline.abort(bound);
    }, command.timeoutMs);
    const signal = AbortSignal.any([deadline.signal, request.abandon]);
    const fields = () => ({
      agent: request.agent,
      plugin: module,
      command: command.name,
      argumentsSha256,
      pathsIn,
      pathsBack,
      durationMs: this.props.now() - started,
    });
    let container: PluginContainer | undefined;
    // The path arguments the agent gave, once checked: a failure's detail keeps them as given.
    let given: ReadonlySet<string> = new Set();
    try {
      const tools = await engineToolPaths(request);
      const built = buildArguments(command, request.arguments, tools);
      if (!built.ok) throw new CallFailed('invalid_arguments', `argument ${built.field} ${built.problem}`);
      given = pathsGiven(built.paths);
      const secrets = await this.props.storedSecrets();
      // R30, R32: every file of the read set checked — and the set's size counted — before anything is created.
      const checked = await this.checkReadSet(request, built, secrets, signal, pathsIn);
      const { reads, writes, hostFiles, hostDirs } = checked;
      await this.props.afterChecks();
      // A team pack's `host` command runs on the environment's server (docs/plans/archive/nonneural-3d-modeler.md R7): the read set
      // copied into the call folder, one POST /call over the socket, the write paths read back by the same rules.
      const packEnv = this.packEnvOf(plugin, command);
      if (packEnv !== undefined && packEnv.mode === 'host') {
        commandStarted = true;
        return await this.hostCallOutcome(request, fields, checked, packEnv, built, tools, signal, started, {
          pathsBack,
          hostFolder,
        });
      }
      const { spec, redactValues } = await this.containerSpecFor(request, module, command, built.argv);
      container = this.props.runtime.pluginContainer(spec);
      await container.create(signal);
      await this.copyIntoContainer(
        request.channel,
        container,
        reads,
        hostFiles,
        hostDirs,
        writes,
        secrets,
        signal,
        started,
        command.timeoutMs,
      );
      commandStarted = true;
      const run = await container.run(this.left(started, command.timeoutMs), MAX_CAPTURE_BYTES, signal);
      if (run.kind === 'timeout')
        throw new CallFailed('timeout', `the command passed its bound of ${String(command.timeoutMs)} ms`);
      for (const w of writes) {
        pathsBack.push(w.container);
        await this.writeBack(request.channel, w, container, signal, started, command.timeoutMs, readRootsOf(reads, w));
      }
      const stdout = captureText(run.stdout, run.stdoutBytes, redactValues);
      const stderr = captureText(run.stderr, run.stderrBytes, redactValues);
      const result = cutResult({ exit_code: run.code, stdout, stderr });
      this.props.logger.info('plugin.call', { ...fields(), exitCode: run.code, outcome: 'ok' });
      return { ok: true, result };
    } catch (error) {
      const reasoned = this.reasonOf(error, signal, deadline.signal.aborted ? bound : undefined);
      const failed = request.consequential && commandStarted ? unknownOutcome(reasoned) : reasoned;
      this.props.logger.error('plugin.failed', {
        ...fields(),
        outcome: failed.reason,
        reason: failed.reason,
        error: new Error(failed.detail),
      });
      return {
        ok: false,
        reason: failed.reason,
        detail: asAgentSees(failed.detail, this.props, request.roots, hostFolder.value, given),
        logged: true,
      };
    } finally {
      cancelBound();
      if (container !== undefined)
        await container.remove().catch((error: unknown) => {
          this.props.logger.error('plugin.remove_failed', { plugin: module, error });
        });
    }
  }

  /**
   * A pack command's job (resource-scheduler R14): its environment, the environment's `job.entry`, its job block and
   * its peak — the block's, or the called rung's when the command has a ladder (the call's rung, else the default;
   * buildArguments has already held it to the ladder's enum).
   * Undefined for a command that is not a job.
   */
  private jobOf(
    plugin: InstalledModule,
    command: CommandDeclaration,
    args: Readonly<Record<string, unknown>>,
  ):
    | {
        readonly env: TeamPackManifest['python'][number];
        readonly entry: string;
        readonly job: { gpu: boolean; resumable: boolean; diskGiB: number; floorGiB: number };
        readonly peakGiB: number;
      }
    | undefined {
    const manifest = plugin.manifest;
    if (manifest.kind !== 'TeamPack') return undefined;
    const declared = manifest.commands.find((c) => c.name === command.name);
    const env = manifest.python.find((e) => e.id === declared?.env);
    if (declared?.job === undefined || env?.job === undefined) return undefined;
    const { peakGiB, ...job } = declared.job;
    const ladder = declared.ladder;
    const called = ladder === undefined ? undefined : (args[ladder.argument] ?? ladder.default);
    const rung = ladder?.rungs.find((r) => r.value === called);
    const peak = present(peakGiB ?? rung?.peakGiB, `${command.name}'s peak: its job block's or its called rung's`);
    return { env, entry: env.job.entry, job, peakGiB: peak };
  }

  /** A pack command's environment, when the command names one (helper of the call's two executor paths). */
  private packEnvOf(
    plugin: InstalledModule,
    command: CommandDeclaration,
  ): TeamPackManifest['python'][number] | undefined {
    const manifest = plugin.manifest;
    if (manifest.kind !== 'TeamPack') return undefined;
    const declared = manifest.commands.find((c) => c.name === command.name);
    return manifest.python.find((e) => e.id === declared?.env);
  }

  /** A host call's outcome: the server's result captured, cut and mapped, logged `plugin.call` with its `env` (R4, R7). */
  private async hostCallOutcome(
    request: PluginCallRequest,
    fields: () => Record<string, unknown>,
    sets: CheckedPaths,
    packEnv: TeamPackManifest['python'][number],
    built: { readonly argv: readonly string[]; readonly paths: readonly PathArgument[] },
    tools: ReadonlyMap<string, string>,
    signal: AbortSignal,
    started: number,
    trace: { readonly pathsBack: string[]; readonly hostFolder: { value?: string } },
  ): Promise<CallOutcome> {
    const hostResult = await this.hostCall(request, sets, packEnv, tools, signal, started, trace);
    // The server's text is cut to the capture bound before it is mapped, so a host path in it never reaches the agent
    // and the mapping never sees more than the bound (the code review's R1-DESIGN-002).
    const given = pathsGiven(built.paths);
    const asSeen = (kept: string): string =>
      asAgentSees(kept, this.props, request.roots, trace.hostFolder.value, given);
    const stdout = captureHostText(hostResult.stdout, [], asSeen);
    const stderr = captureHostText(hostResult.stderr, [], asSeen);
    this.props.logger.info('plugin.call', {
      ...fields(),
      env: packEnv.id,
      exitCode: hostResult.exit_code,
      outcome: 'ok',
    });
    return { ok: true, result: cutResult({ exit_code: hostResult.exit_code, stdout, stderr }) };
  }

  /**
   * A pack `host` command's call (R7, B6): the read set unpacked into `<work>/<call id>/in/`, the arguments mapped
   * into the call folder, one `POST /call` over the socket, each write path read back from `out/` through the
   * write-back rules (a link refused), the call folder removed on every path.
   */
  private async hostCall(
    request: PluginCallRequest,
    sets: CheckedPaths,
    packEnv: TeamPackManifest['python'][number],
    tools: ReadonlyMap<string, string>,
    signal: AbortSignal,
    started: number,
    trace: { readonly pathsBack: string[]; readonly hostFolder: { value?: string } },
  ): Promise<HostCallResult> {
    const manifest = request.plugin.manifest;
    if (manifest.kind !== 'TeamPack') throw new Error(`hostCall(${manifest.id}): not a TeamPack`);
    // The work folder's realpath, so every O_NOFOLLOW_ANY open below names no link the daemon itself went through.
    const workDir = pythonWorkDir(this.props.ashaHome, manifest.id, packEnv.id);
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const callFolder = join(await realpath(workDir), this.props.newId().slice(0, 12));
    trace.hostFolder.value = callFolder;
    const inDir = join(callFolder, 'in');
    const outDir = join(callFolder, 'out');
    try {
      // A fresh name, made here and never one the server made first (an existing one fails the call).
      await mkdir(callFolder, { mode: 0o700 });
      await mkdir(inDir, { mode: 0o700 });
      await mkdir(outDir, { mode: 0o700 });
      // The read set as one tar, unpacked into in/ (R7: the read paths copied from the channel space).
      const failure: { value?: CallFailed } = {};
      const archive = this.readSet(request.channel, sets.reads, sets.hostFiles, sets.hostDirs, [], [], failure, signal);
      await this.unpack(archive, inDir, signal);
      if (failure.value !== undefined) throw failure.value;
      const args = this.hostArguments(request, sets, inDir, outDir, tools);
      const hostEnv = await this.props.pythonHostEnv(request.plugin, packEnv.id);
      const rungPeakGiB = calledRungPeak(request);
      const result = await this.props.pythonServer
        .call(
          hostEnv,
          request.command.name,
          args,
          callFolder,
          this.left(started, request.command.timeoutMs),
          request.onStep,
          rungPeakGiB,
        )
        .catch((error: unknown) => {
          // A laddered call the scheduler refuses (resource-scheduler R11): its rung did not fit the memory free now. A
          // refused start of its server is the server's refusal, as for any command (the rs4 review's R1-DESIGN-003).
          if (rungPeakGiB !== undefined && error instanceof PythonServerRefused && error.of === 'rung')
            throw new CallFailed('insufficient_resources', error.detail);
          throw error;
        });
      // Each write path read back from out/ by the write-back rules (R7, R30, R32): a link, a hard link or a special
      // file the server made is refused by name, and a link at the write path or above it refuses the call
      // (R2-SECURITY-003); the bounds are the write path's own.
      for (const w of sets.writes) {
        trace.pathsBack.push(w.container);
        const outPath = this.hostPathOf(w, outDir);
        await this.writeBack(
          request.channel,
          w,
          this.hostCopyOut(outDir, outPath, basename(outPath), signal),
          signal,
          started,
          request.command.timeoutMs,
          readRootsOf(sets.reads, w),
        );
      }
      return {
        exit_code: result.exit_code,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } finally {
      await rm(callFolder, { recursive: true, force: true }).catch((error: unknown) => {
        this.props.logger.error('plugin.cleanup_failed', { path: callFolder, error });
      });
    }
  }

  /**
   * A host command's arguments (B6's POST body, a job's `args.json`): every path mapped into the folder — a read into
   * `inDir`, a write into `outDir` — the rest as given; a `job` or `jobs` argument is left to the job's start
   * (resource-scheduler R15, R15a).
   */
  private hostArguments(
    request: PluginCallRequest,
    sets: CheckedPaths,
    inDir: string,
    outDir: string,
    tools: ReadonlyMap<string, string>,
  ): Record<string, string | readonly string[]> {
    const args: Record<string, string | readonly string[]> = {};
    const given = request.arguments as Record<string, unknown>;
    for (const [name, value] of Object.entries(given)) {
      const type = request.command.arguments[name]?.type;
      if (type === 'job' || type === 'jobs') continue;
      // Every path argument is mapped from its own resolution, whether or not another argument names the same file
      // (the read set holds that file once): a path is never given to the server as the agent spelt it.
      const mapped = sets.resolved
        .filter((r) => r.name === name)
        .map((r) => this.hostPathOf(r, r.mode === 'read' ? inDir : outDir));
      if (type === 'paths') {
        // A list of channel files (docs/plans/archive/film-crew.md R24b): each mapped into in/, in the order given.
        args[name] = mapped;
        continue;
      }
      args[name] = mapped[0] ?? String(value);
    }
    // Each engineTool argument is the tool's absolute path, checked at this call (docs/plans/archive/model-builds.md R26);
    // a call never gives one (buildArguments refused it), so none of these names is among the arguments above.
    for (const [name, path] of tools) args[name] = path;
    return args;
  }

  /**
   * A job's arguments at its start (docs/plans/archive/resource-scheduler.md R15–R17), checked as a host call's are before
   * anything is created: built (each `job` argument kept apart as a job id), the engine tools checked, the read set
   * checked file by file. `fill`, called once the job's folders exist, unpacks the read set into its `in/`, stopping where it is at the job's stop, and answers
   * every argument mapped into its folder. A refusal is `invalid_arguments`, its detail led by the host call's own
   * reason when it is another (`path_refused: …`; the implementing agent's reading: R16's start answers only the
   * reasons its route names), or `module_unavailable`; it is logged `plugin.failed` as a call's is.
   */
  async jobArguments(request: PluginCallRequest): Promise<JobArguments> {
    const { command } = request;
    const argumentsJson = canonicalJson(request.arguments);
    const argumentsSha256 = createHash('sha256').update(argumentsJson).digest('hex');
    let given: ReadonlySet<string> = new Set();
    try {
      const tools = await engineToolPaths(request);
      const built = buildArguments(command, request.arguments, tools, { forJob: true });
      if (!built.ok) throw new CallFailed('invalid_arguments', `argument ${built.field} ${built.problem}`);
      given = pathsGiven(built.paths);
      const declared = this.jobOf(request.plugin, command, request.arguments as Record<string, unknown>);
      if (declared === undefined)
        throw new CallFailed('invalid_arguments', `${command.name} is not a job: call it with modules/call`);
      const sets = await this.checkReadSet(request, built, await this.props.storedSecrets(), request.abandon, []);
      const environment = await this.props.pythonHostEnv(request.plugin, declared.env.id);
      const fill = async (folders: { readonly in: string; readonly out: string }, stop: AbortSignal) => {
        // The job's stop (R20) ends the unpack where it is, as the agent's leaving does.
        const abandon = AbortSignal.any([request.abandon, stop]);
        const failure: { value?: CallFailed } = {};
        const archive = this.readSet(
          request.channel,
          sets.reads,
          sets.hostFiles,
          sets.hostDirs,
          [],
          [],
          failure,
          abandon,
        );
        await this.unpack(archive, folders.in, abandon);
        if (failure.value !== undefined) throw failure.value;
        return this.hostArguments(request, sets, folders.in, folders.out, tools);
      };
      return {
        ok: true,
        argumentsSha256,
        argumentsJson,
        jobs: built.jobs ?? [],
        environment,
        jobEntry: join(request.plugin.dir, declared.entry),
        job: { ...declared.job, peakGiB: declared.peakGiB },
        fill,
      };
    } catch (error) {
      const failed = this.reasonOf(error, request.abandon, undefined);
      this.props.logger.error('plugin.failed', {
        agent: request.agent,
        plugin: request.plugin.manifest.id,
        command: command.name,
        argumentsSha256,
        outcome: failed.reason,
        reason: failed.reason,
        error: new Error(failed.detail),
      });
      const detail = asAgentSees(failed.detail, this.props, request.roots, undefined, given);
      if (failed.reason === 'module_unavailable') return { ok: false, reason: 'module_unavailable', detail };
      return {
        ok: false,
        reason: 'invalid_arguments',
        detail: failed.reason === 'invalid_arguments' ? detail : `${failed.reason}: ${detail}`,
      };
    }
  }

  /**
   * `POST /agent/v1/jobs/<id>/collect`'s copy (resource-scheduler R29): the job's arguments built again, as they were
   * at its start, and each `write` path — nothing else of the output — read from the sealed output by the host call's
   * write-back source, which follows no link, into the place it named, by the write-back rules, within its own bounds
   * and the space's; at most 4 GiB in all, by the record's sizes, else refused naming the total and nothing copied;
   * bounded at 600,000 ms, its passing a `timeout` as a call's is. Answers the write paths as the agent named them; a
   * failure is answered as data and logged `plugin.failed` as a call's is (the late short review's R1-RELIABILITY-002).
   */
  async collectJob(request: JobCollectRequest): Promise<JobCollected> {
    const started = this.props.now();
    const bound = new CallFailed('timeout', `the collect passed its bound of ${String(COLLECT_TIMEOUT_MS)} ms`);
    const deadline = new AbortController();
    const cancelBound = this.props.setTimer(() => {
      deadline.abort(bound);
    }, COLLECT_TIMEOUT_MS);
    const signal = AbortSignal.any([deadline.signal, request.abandon]);
    try {
      const built = buildArguments(request.command, request.arguments, await engineToolPaths(request), {
        forJob: true,
      });
      if (!built.ok) throw new CallFailed('invalid_arguments', `argument ${built.field} ${built.problem}`);
      const writes: ResolvedPath[] = [];
      for (const path of built.paths.filter((p) => p.mode === 'write')) {
        const r = resolvePluginPath(path, request.roots, this.props.ashaHome, request.spaces ?? []);
        if ('problem' in r) throw new CallFailed(r.reason ?? 'path_refused', `argument ${path.name}: ${r.problem}`);
        writes.push(r);
      }
      // The job's reads, as at its start, for what each write-back's eviction keeps (image-generation R40, low 11): one
      // that no longer resolves is in no space now, so it has nothing there to keep.
      const reads = built.paths
        .filter((p) => p.mode === 'read')
        .map((p) => resolvePluginPath(p, request.roots, this.props.ashaHome, request.spaces ?? []))
        .filter((r): r is ResolvedPath => !('problem' in r));
      const under = writes.map((w) => relative(request.sealedOut, this.hostPathOf(w, request.sealedOut)));
      const total = request.outputs
        .filter((o) => under.some((u) => o.path === u || o.path.startsWith(`${u}/`)))
        .reduce((sum, o) => sum + o.size, 0);
      if (total > COLLECT_MAX_BYTES)
        throw new CallFailed(
          'output_too_large',
          `the write paths hold ${String(total)} bytes, over the ${String(COLLECT_MAX_BYTES)} one collect copies (R29)`,
        );
      for (const w of writes) {
        const from = this.hostPathOf(w, request.sealedOut);
        await this.writeBack(
          request.channel,
          w,
          this.hostCopyOut(request.sealedOut, from, basename(from), signal),
          signal,
          started,
          COLLECT_TIMEOUT_MS,
          readRootsOf(reads, w),
        );
      }
      return { ok: true, paths: writes.map((w) => w.container) };
    } catch (error) {
      const failed = this.reasonOf(error, signal, deadline.signal.aborted ? bound : undefined);
      this.props.logger.error('plugin.failed', {
        agent: request.agent,
        plugin: request.plugin.manifest.id,
        command: request.command.name,
        argumentsSha256: createHash('sha256').update(canonicalJson(request.arguments)).digest('hex'),
        outcome: failed.reason,
        reason: failed.reason,
        error: new Error(failed.detail),
      });
      return {
        ok: false,
        reason: failed.reason,
        detail: asAgentSees(failed.detail, this.props, request.roots, undefined, new Set()),
      };
    } finally {
      cancelBound();
    }
  }

  /** A resolved path's host path inside the call folder: `in/` for a read, `out/` for a write (B6). */
  private hostPathOf(r: ResolvedPath, dir: string): string {
    const under = placeIn(r);
    return r.rel === '' ? join(dir, under) : join(dir, under, ...r.rel.split('/'));
  }

  /**
   * Unpacks the call's own read-set tar into `in/` (R7): only the directories and regular files it wrote, each name
   * relative and inside `base`, a hard link, a link or a special file refused as itself.
   *
   * The server still runs and may change `in/` while it is filled, and the daemon writing it is unsandboxed, so no
   * link is followed (the code review's R1-SECURITY-001): each folder's parent is opened O_NOFOLLOW_ANY before the
   * folder is made and the folder itself after, and each file is created O_EXCL | O_NOFOLLOW_ANY; a link anywhere in
   * the path refuses the call, naming the entry. What a server can still do — swap a folder for a link and back
   * between the parent's check and `mkdir` — makes at most an empty folder elsewhere: D171's residual.
   */
  private async unpack(archive: AsyncIterable<Uint8Array>, base: string, signal: AbortSignal): Promise<void> {
    let current: { handle: FileHandle; left: number; name: string } | undefined;
    let failure: TarFormatFailure | undefined;
    const reader: TarReader = {
      entry: async (header) => {
        const name = header.name.replace(/\/$/, '');
        if (name.startsWith('/') || name.split('/').some((p) => p === '' || p === '.' || p === '..'))
          return { entry: header.name, detail: 'a name that is absolute or climbs out' };
        const at = join(base, ...name.split('/'));
        if (header.type === '5') {
          await this.inFolder(dirname(at), name);
          await mkdir(at, { mode: 0o700 }).catch((error: unknown) => {
            if (!hasErrno(error, 'EEXIST')) throw error;
          });
          await this.inFolder(at, name);
          return undefined;
        }
        current = { handle: await this.inFile(at, name), left: header.size, name };
        return undefined;
      },
      data: async (chunk) => {
        if (current === undefined) return;
        await current.handle.write(chunk.subarray(0, current.left));
        current.left -= chunk.length;
      },
      entryEnd: async () => {
        if (current !== undefined) await current.handle.close();
        current = undefined;
        return undefined;
      },
      end: async () => {
        // The call's own tar is consumed whole above; nothing ends it early.
      },
    };
    const parser = new TarParser(reader);
    for await (const chunk of archive) {
      if (signal.aborted) throw signal.reason;
      failure = await parser.push(chunk);
      if (failure !== undefined) break;
    }
    if (failure === undefined) failure = parser.finish();
    if (current !== undefined) await this.closeHandle(current.handle, current.name, true);
    if (failure !== undefined) throw new CallFailed('path_refused', `${failure.entry}: ${failure.detail}`);
  }

  /** A folder of `in/` checked to be reached through no link (helper of {@link unpack}; R1-SECURITY-001). */
  private async inFolder(at: string, name: string): Promise<void> {
    let handle: FileHandle;
    try {
      handle = await open(at, constants.O_RDONLY | constants.O_DIRECTORY | O_NOFOLLOW_ANY);
    } catch (error) {
      if (hasErrno(error, 'ELOOP', 'ENOTDIR'))
        throw new CallFailed('path_refused', `/${name}: the call folder was changed while the read set was copied in`);
      throw error;
    }
    await handle.close();
  }

  /** A new file of `in/`, created through no link (helper of {@link unpack}; R1-SECURITY-001). */
  private async inFile(at: string, name: string): Promise<FileHandle> {
    try {
      return await open(at, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW_ANY, 0o600);
    } catch (error) {
      if (hasErrno(error, 'ELOOP', 'ENOTDIR', 'EEXIST'))
        throw new CallFailed('path_refused', `/${name}: the call folder was changed while the read set was copied in`);
      throw error;
    }
  }

  /**
   * The host call's write-back source (R7): `out/`'s subtree for one write path, as a tar whose top name is the
   * write path's last segment — what `writeBack`'s reader maps back into the space or the root. A symbolic link, a
   * hard link or a special file below the write path is emitted as itself, so the entry rules refuse it by name.
   *
   * The server made `out/` and everything in it, and the daemon reading it is unsandboxed, so nothing in it is
   * followed (the code review's R2-SECURITY-003): every folder from `out/` down to the write path must be a real
   * folder, the call folder above it included, or the call is refused; each folder walked is the one lstat saw
   * before and after it is listed; each file is opened O_NOFOLLOW_ANY | O_NONBLOCK on the realpath'd call folder, so
   * no link in any component is followed, its descriptor must be the file lstat saw, and exactly the size its header
   * gives is read. What a server can still do — swap a folder
   * for a link and back between two checks — shows an outside folder's names, never a file's bytes: D171's residual.
   */
  private hostCopyOut(
    outRoot: string,
    outDir: string,
    base: string,
    signal: AbortSignal,
  ): Pick<PluginContainer, 'copyOut'> {
    return {
      copyOut: async (container, onChunk, _timeoutMs, copySignal) => {
        const live = AbortSignal.any([signal, copySignal]);
        const mtime = Math.floor(this.props.now() / 1_000);
        const stopped = { value: false };
        const emit = async (chunk: Buffer): Promise<CopyOutcome | undefined> => {
          if (stopped.value) return { ok: false, detail: `${base}: the reader stopped` };
          if ((await onChunk(chunk)) === 'stop') {
            stopped.value = true;
            return { ok: false, detail: `${base}: the reader stopped` };
          }
          return undefined;
        };
        const changed = (shown: string): CallFailed =>
          new CallFailed('path_refused', `${shown}: it changed while its writes were read back`);
        /** Each folder of `chain` still the one first seen: lstat'ed again, the same dev and inode, still a folder. */
        const unchanged = async (chain: readonly OutFolder[], shown: string): Promise<void> => {
          for (const folder of chain) {
            const now = await lstat(folder.path);
            if (!now.isDirectory() || now.dev !== folder.dev || now.ino !== folder.ino) throw changed(shown);
          }
        };
        const visitEntry = async (
          at: string,
          entryName: string,
          info: Stats,
          chain: readonly OutFolder[],
        ): Promise<CopyOutcome | undefined> => {
          if (info.isSymbolicLink()) return emit(tarSymlink(entryName, await readlink(at), mtime));
          if (info.isDirectory()) {
            const refused = await emit(tarEntryHeader(entryName, 'directory', 0, mtime));
            if (refused !== undefined) return refused;
            return visit([...chain, { path: at, dev: info.dev, ino: info.ino }], entryName);
          }
          return this.emitOutFile(emit, at, entryName, info, mtime, live);
        };
        const visit = async (chain: readonly OutFolder[], name: string): Promise<CopyOutcome> => {
          if (live.aborted) return { ok: false, detail: 'the call ended while its writes were read back' };
          const dir = present(chain.at(-1), 'the folder being walked').path;
          await unchanged(chain, name);
          const entries = (await readdir(dir)).toSorted(byCodeUnit);
          await unchanged(chain, name);
          for (const entry of entries) {
            const outcome = await visitEntry(
              join(dir, entry),
              `${name}/${entry}`,
              await lstat(join(dir, entry)),
              chain,
            );
            if (outcome !== undefined && !outcome.ok) return outcome;
          }
          return { ok: true };
        };
        try {
          const chain = await this.outChain(outRoot, outDir, container);
          const refused = await emit(tarEntryHeader(base, 'directory', 0, mtime));
          if (refused !== undefined) return refused;
          // The server made nothing under the write path: the write-back is the empty folder itself.
          if (chain !== 'missing') {
            const walked = await visit(chain, base);
            if (!walked.ok) return walked;
          }
          const end = await emit(Buffer.alloc(1024));
          return end ?? { ok: true };
        } catch (error) {
          // A refusal keeps its reason (writeBack rethrows it as caught); any other failure is the copy's own.
          if (error instanceof CallFailed) throw error;
          return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
      },
    };
  }

  /**
   * Every folder from the call folder through `out/` down to the write path, each lstat'ed: `'missing'` when one is
   * not there (the server made nothing under the write path), and the call refused, naming the write path as the
   * agent gave it, when one is a symbolic link or not a folder (helper of {@link hostCopyOut}; R2-SECURITY-003, and
   * the call folder itself by R1-SECURITY-002).
   */
  private async outChain(
    outRoot: string,
    outDir: string,
    container: string,
  ): Promise<readonly OutFolder[] | 'missing'> {
    const parts = outDir.slice(outRoot.length + 1).split(sep);
    const paths = [dirname(outRoot), outRoot, ...parts.map((_, i) => join(outRoot, ...parts.slice(0, i + 1)))];
    const chain: OutFolder[] = [];
    for (const path of paths) {
      let info: Stats;
      try {
        info = await lstat(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
        throw error;
      }
      if (!info.isDirectory())
        throw new CallFailed(
          'path_refused',
          path === outDir
            ? `${container} is a symbolic link or not a directory`
            : `${container}: a folder above it is a symbolic link or not a directory`,
        );
      chain.push({ path, dev: info.dev, ino: info.ino });
    }
    return chain;
  }

  /**
   * One regular file of `out/` emitted as itself, or a hard link or special file as what the entry rules refuse
   * (helper of {@link hostCopyOut}); `undefined` when the entry was emitted whole. The file is opened O_NOFOLLOW_ANY
   * | O_NONBLOCK and must be the very file walked — so its bytes are a file of the call folder's own tree, whatever
   * the server swaps — exactly `info.size` bytes are read, and a file whose size moved is refused (R2-SECURITY-003).
   */
  private async emitOutFile(
    emit: (chunk: Buffer) => Promise<CopyOutcome | undefined>,
    at: string,
    entryName: string,
    info: Stats,
    mtime: number,
    live: AbortSignal,
  ): Promise<CopyOutcome | undefined> {
    if (!info.isFile())
      return {
        ok: false,
        detail: `${entryName} is a special file (${info.isBlockDevice() ? 'a block device' : 'a character device or a socket'})`,
      };
    if (info.nlink > 1) return emit(tarHardLink(entryName, entryName, mtime));
    const handle = await this.openOutFile(at, entryName, info);
    let failed = true;
    try {
      const refusedHeader = await emit(tarEntryHeader(entryName, 'file', info.size, mtime));
      if (refusedHeader !== undefined) return refusedHeader;
      const outcome = await this.emitExactly(handle, info.size, entryName, emit, live);
      if (outcome !== undefined) return outcome;
      failed = false;
    } finally {
      await this.closeHandle(handle, at, failed);
    }
    if (padOf(info.size) > 0) return emit(Buffer.alloc(padOf(info.size)));
    return undefined;
  }

  /**
   * Exactly `size` bytes of an open file of `out/`, emitted as they are read: a call ended while it reads stops it,
   * and a file whose size moved since the walk is refused `path_refused` (helper of {@link emitOutFile};
   * R2-SECURITY-003); `undefined` when every byte was emitted.
   */
  private async emitExactly(
    handle: FileHandle,
    size: number,
    entryName: string,
    emit: (chunk: Buffer) => Promise<CopyOutcome | undefined>,
    live: AbortSignal,
  ): Promise<CopyOutcome | undefined> {
    let read = 0;
    if (size > 0)
      for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, end: size - 1 })) {
        if (live.aborted) return { ok: false, detail: 'the call ended while its writes were read back' };
        read += (chunk as Buffer).length;
        const refused = await emit(chunk as Buffer);
        if (refused !== undefined) return refused;
      }
    if (read !== size || (await handle.stat()).size !== size)
      throw new CallFailed('path_refused', `${entryName}: it changed while it was read back`);
    return undefined;
  }

  /**
   * One file of `out/` opened O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK, its descriptor checked to be the very file the
   * walk lstat'ed — the same device and inode, a regular file of one link — or the call refused `path_refused` (helper of
   * {@link emitOutFile}; R2-SECURITY-003). A FIFO swapped in opens without blocking and fails the check.
   */
  private async openOutFile(at: string, entryName: string, info: Stats): Promise<FileHandle> {
    const changed = new CallFailed('path_refused', `${entryName}: it changed after it was checked`);
    let handle: FileHandle;
    try {
      handle = await open(at, constants.O_RDONLY | O_NOFOLLOW_ANY | constants.O_NONBLOCK);
    } catch (error) {
      // A link at any component (ELOOP), or a socket swapped in (EOPNOTSUPP on macOS, ENXIO on Linux), since lstat saw a file.
      if (hasErrno(error, 'ELOOP', 'ENXIO', 'EOPNOTSUPP')) throw changed;
      throw error;
    }
    let opened: Stats;
    try {
      opened = await handle.stat();
    } catch (error) {
      await this.closeHandle(handle, at, true);
      throw error;
    }
    if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile() || opened.nlink > 1) {
      await this.closeHandle(handle, at, true);
      throw changed;
    }
    return handle;
  }

  /**
   * The call's container: a team pack's runs in its environment's image (docs/plans/archive/nonneural-3d-modeler.md R4–R6) — no module
   * container, no (plugin, channel) network, no proxy, no secret — and a module plugin's on its slot's (R30).
   */
  private async containerSpecFor(
    request: PluginCallRequest,
    module: string,
    command: CommandDeclaration,
    argv: readonly string[],
  ): Promise<{ readonly spec: PluginSpec; readonly redactValues: readonly string[] }> {
    const plugin = request.plugin;
    if (plugin.manifest.kind === 'TeamPack')
      return { spec: await this.packContainerSpec(plugin, request, command, argv), redactValues: [] };
    const slot = await this.props.slot(module, request.channel);
    if (slot === undefined)
      throw new CallFailed('module_unavailable', `plugin ${module} is not ready on channel ${request.channel}`);
    return {
      spec: this.pluginContainerSpec(plugin, module, request, argv, slot),
      redactValues: Object.values(slot.secrets),
    };
  }

  /** A module plugin's container (R30): the slot's image and (plugin, channel) network, the executable, the secrets. */
  private pluginContainerSpec(
    plugin: InstalledModule,
    module: string,
    request: PluginCallRequest,
    argv: readonly string[],
    slot: { readonly image: string; readonly network: string; readonly secrets: Readonly<Record<string, string>> },
  ): PluginSpec {
    return {
      name: `asha-plugin-${module}-${this.props.newId().slice(0, 12)}`,
      image: slot.image,
      network: slot.network,
      entrypoint: plugin.manifest.kind === 'CommandTool' ? plugin.manifest.executable.name : '',
      args: argv,
      env: { ...(plugin.manifest.kind === 'CommandTool' ? plugin.manifest.executable.env : {}), ...slot.secrets },
      labels: { 'asha.module': module, 'asha.channel': request.channel },
    };
  }

  /**
   * A team pack command's container (docs/plans/archive/nonneural-3d-modeler.md R4–R6): the environment's image
   * `asha-env-<pack>-<env>:<digest>` — the digest over the installed pack's lock and `checks/`, the one the installer built —
   * present, else `module_unavailable` naming the install command; `--network none`; the prefix's words before the
   * arguments, each one argv element; no environment variable and no secret, a pack reaching nothing and holding none.
   */
  private async packContainerSpec(
    plugin: InstalledModule,
    request: PluginCallRequest,
    command: CommandDeclaration,
    argv: readonly string[],
  ): Promise<PluginSpec> {
    const manifest = plugin.manifest;
    if (manifest.kind !== 'TeamPack') throw new Error(`packContainerSpec(${manifest.id}): not a TeamPack`);
    const declared = manifest.commands.find((c) => c.name === command.name);
    const envId = declared?.env ?? '';
    const env = manifest.python.find((e) => e.id === envId);
    if (env === undefined)
      throw new CallFailed('module_unavailable', `pack ${manifest.id} declares no environment ${envId}`);
    if (env.mode !== 'container')
      throw new CallFailed(
        'module_unavailable',
        `environment ${env.id} of pack ${manifest.id} is a host environment: its executor is not built yet (docs/plans/archive/nonneural-3d-modeler.md R7)`,
      );
    const digest = await installedEnvDigest(plugin.dir, env.lock);
    const repository = envRepository(manifest.id, env.id);
    if (!(await this.props.imagePresent(repository, digest)))
      throw new CallFailed(
        'module_unavailable',
        `the image of environment ${env.id} of pack ${manifest.id} is not built: ${this.props.installCommand(manifest.id)} builds it (docs/plans/archive/nonneural-3d-modeler.md R4)`,
      );
    const prefix = command.prefix;
    return {
      name: `asha-env-${manifest.id}-${env.id}-${this.props.newId().slice(0, 12)}`,
      image: `${repository}:${digest.slice('sha256:'.length)}`,
      network: 'none',
      // built.argv opens with the prefix's words (arguments.ts): the first is the entrypoint, the rest its arguments.
      entrypoint: present(prefix[0], "a container command's non-empty prefix (R1's parse)"),
      args: argv.slice(1),
      env: {},
      labels: { 'asha.module': manifest.id, 'asha.channel': request.channel },
      // R5, R6: the environment's declared memory and CPU, the container running as 1000:1000 like the image's user.
      limits: env.limits,
      user: '1000:1000',
    };
  }

  /**
   * Why the call failed (helper of {@link call}). Once it has passed its bound (`passed`, the bound's own failure), it
   * ends `timeout` whatever step it was in: a step the bound cut short fails as that step's own refusal — a wait for
   * the space's lock answered "the call ended before the space was free", read as path_refused or module_unavailable
   * — which is kept after the bound's detail (the cleanup review's R2-DESIGN-021); a timeout a step reports itself is
   * kept as it is.
   */
  private reasonOf(error: unknown, signal: AbortSignal, passed: CallFailed | undefined): CallFailed {
    if (passed !== undefined) {
      if (!(error instanceof CallFailed)) return passed;
      return error.reason === 'timeout' ? error : new CallFailed('timeout', `${passed.detail}; ${error.detail}`);
    }
    if (error instanceof CallFailed) return error;
    if (signal.aborted)
      return new CallFailed('module_unavailable', 'abandoned: its agent left, or the daemon is stopping');
    return new CallFailed('module_unavailable', error instanceof Error ? error.message : String(error));
  }

  /** The time left of the call's bound, at least 1 ms. */
  private left(started: number, timeoutMs: number): number {
    return Math.max(1, timeoutMs - (this.props.now() - started));
  }

  /**
   * A named root's read path, walked on the host (R32): every component lstat'ed — a link at any depth refused — a
   * regular file with more than one link refused, a directory read only when its argument is recursive, every entry
   * of it walked the same way; each file's identity kept for the copy.
   */
  private async walkRoot(
    r: Extract<ResolvedPath, { kind: 'root' }>,
    files: HostFile[],
    dirs: Set<string>,
    count: (bytes: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let at = r.root.host;
    const parts = r.rel === '' ? [] : r.rel.split('/');
    for (const [i, part] of parts.entries()) {
      at = join(at, part);
      const info = await this.lstatOrRefuse(at, r.container);
      if (info.isSymbolicLink())
        throw new CallFailed('path_refused', `${r.container}: a symbolic link at ${parts.slice(0, i + 1).join('/')}`);
      if (i < parts.length - 1 && !info.isDirectory())
        throw new CallFailed('path_refused', `${r.container}: ${parts.slice(0, i + 1).join('/')} is not a directory`);
    }
    const relSuffix = r.rel === '' ? '' : `/${r.rel}`;
    const tarBase = `roots/${r.root.name}${relSuffix}`;
    const visit = async (host: string, tarName: string, info: Stats): Promise<void> => {
      if (signal.aborted) throw signal.reason;
      const denied =
        deniedBy(host, { ashaHome: this.props.ashaHome }) ?? deniedBy(`/${tarName}`, { ashaHome: this.props.ashaHome });
      if (denied !== undefined)
        throw new CallFailed('path_refused', `/${tarName} matches the credential deny list (${denied})`);
      if (info.isSymbolicLink()) throw new CallFailed('path_refused', `/${tarName}: a symbolic link`);
      if (info.isDirectory()) {
        if (!r.recursive && host === join(r.root.host, ...parts))
          throw new CallFailed(
            'path_refused',
            `${r.container} is a directory, and argument ${r.name} is not read recursively`,
          );
        dirs.add(tarName);
        let names: string[];
        try {
          names = await readdir(host);
        } catch (error) {
          throw new CallFailed(
            'path_refused',
            `/${tarName}: the host refused to read it (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
          );
        }
        for (const child of names.toSorted(byCodeUnit)) {
          const childHost = join(host, child);
          await visit(childHost, `${tarName}/${child}`, await this.lstatOrRefuse(childHost, `/${tarName}/${child}`));
        }
        return;
      }
      if (!info.isFile()) throw new CallFailed('path_refused', `/${tarName} is not a regular file or a directory`);
      if (info.nlink > 1)
        throw new CallFailed('path_refused', `/${tarName} is a hard-linked file (${String(info.nlink)} links)`);
      count(info.size);
      files.push({ host, tarName, dev: info.dev, ino: info.ino, size: info.size });
    };
    await visit(at, tarBase, await this.lstatOrRefuse(at, r.container));
  }

  private async lstatOrRefuse(path: string, shown: string): Promise<Stats> {
    try {
      return await lstat(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new CallFailed('path_refused', `${shown}: no such file`);
      // macOS's protection of ~/Documents, ~/Desktop and ~/Downloads, among others (M25).
      throw new CallFailed('path_refused', `${shown}: the host refused to read it (${code ?? 'error'})`);
    }
  }

  /** Opens a checked file by O_NOFOLLOW and checks the descriptor is the very file walked (R32; agent-tools correction 3). */
  private async openChecked(file: HostFile): Promise<FileHandle> {
    let handle: FileHandle;
    try {
      handle = await open(file.host, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP')
        throw new CallFailed('path_refused', `/${file.tarName}: it became a symbolic link after it was checked`);
      // A regular file when it was walked, now a socket, which no open succeeds on: ENXIO on Linux, EOPNOTSUPP on macOS,
      // which Node gives no name, so it is known by its number (hasErrno). It was refused as "the host refused to read
      // it (Unknown system error -102)" (the modules-install fix's leftovers).
      if (hasErrno(error, 'ENXIO', 'EOPNOTSUPP'))
        throw new CallFailed('path_refused', `/${file.tarName}: it changed after it was checked`);
      throw new CallFailed('path_refused', `/${file.tarName}: the host refused to read it (${code ?? 'error'})`);
    }
    let info: Stats;
    try {
      info = await handle.stat();
    } catch (error) {
      // Closed, not left open until GC (the s2 review's R1-DESIGN-079), and the fstat's own failure thrown.
      await this.closeHandle(handle, file.host, true);
      throw error;
    }
    if (info.dev !== file.dev || info.ino !== file.ino || !info.isFile() || info.nlink > 1) {
      await this.closeHandle(handle, file.host, true);
      throw new CallFailed('path_refused', `/${file.tarName}: it changed after it was checked`);
    }
    return handle;
  }

  /**
   * Closes a descriptor the call is done with. Once its use has failed (`failed`, also a reader stopped early), the
   * failure in flight is the one its caller throws: a close that fails too is logged `plugin.close_failed`, never
   * thrown over it nor discarded (the s2 review's R1-DESIGN-079: it was discarded, or thrown in its place). After a
   * use that succeeded, a failed close throws, and fails the call.
   */
  private async closeHandle(handle: FileHandle, path: string, failed: boolean): Promise<void> {
    if (!failed) {
      await handle.close();
      return;
    }
    try {
      await handle.close();
    } catch (error) {
      this.props.logger.error('plugin.close_failed', { path, error });
    }
  }

  /** Reads a checked host file once to look for every stored secret value (R32): a file holding one is refused, naming it. */
  private async scanHostFile(file: HostFile, secrets: readonly string[], signal: AbortSignal): Promise<void> {
    if (secrets.length === 0) return;
    const handle = await this.openChecked(file);
    const scanner = new SecretScanner(secrets);
    let failed = true;
    try {
      for await (const chunk of handle.createReadStream({
        autoClose: false,
        end: Math.max(0, file.size - 1),
        start: 0,
      })) {
        if (signal.aborted) throw signal.reason;
        scanner.push(chunk as Buffer);
      }
      failed = false;
    } finally {
      await this.closeHandle(handle, file.host, failed);
    }
    if (scanner.found) throw new CallFailed('path_refused', `/${file.tarName} holds a value of the secret store`);
  }

  /** A channel read path, read out of the space through the entry rules (R30, R32): counted, deny-listed and scanned; nothing kept. */
  private async scanChannel(
    channel: string,
    r: SpacePath,
    secrets: readonly string[],
    count: (bytes: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let scanner: SecretScanner | undefined;
    let current = '';
    const top = present(r.rel === '' ? 'channel' : r.rel.split('/').at(-1), `${r.rel}'s last path segment`);
    const parent = r.rel === '' ? '' : r.rel.split('/').slice(0, -1).join('/');
    const reader = new EntryRules(
      (name, header): Promise<TarFormatFailure | undefined> => {
        const parentPrefix = parent === '' ? '' : `${parent}/`;
        const relativeName = r.rel === '' ? name.slice('channel'.length + 1) : name;
        current = `/${placeIn(r)}/${parentPrefix}${relativeName}`.replace(/\/$/, '');
        if (name !== top && !name.startsWith(`${top}/`))
          return Promise.resolve({ entry: name, detail: `outside ${top}` });
        const denied = deniedBy(current, { ashaHome: this.props.ashaHome });
        if (denied !== undefined)
          return Promise.resolve({ entry: current, detail: `matches the credential deny list (${denied})` });
        if (header.type === '5') {
          if (name === top && !r.recursive)
            return Promise.resolve({
              entry: current,
              detail: `a directory, and argument ${r.name} is not read recursively`,
            });
          return Promise.resolve(undefined);
        }
        count(header.size);
        scanner = new SecretScanner(secrets);
        return Promise.resolve(undefined);
      },
      (chunk): Promise<void> => {
        scanner?.push(chunk);
        return Promise.resolve();
      },
      (): Promise<TarFormatFailure | undefined> => {
        if (scanner?.found === true)
          return Promise.resolve({ entry: current, detail: 'holds a value of the secret store' });
        scanner = undefined;
        return Promise.resolve(undefined);
      },
    );
    const parser = new TarParser(reader);
    let failure: TarFormatFailure | undefined;
    const copied = await this.props.files.readForPlugin(
      channel,
      r.rel,
      async (chunk) => {
        failure = await parser.push(chunk);
        return failure === undefined ? 'more' : 'stop';
      },
      signal,
      spaceOf(r),
    );
    if (failure !== undefined) throw new CallFailed('path_refused', `${failure.entry}: ${failure.detail}`);
    if (!copied.ok)
      throw new CallFailed(
        'path_refused',
        `${r.container}: ${/Could not find|no such/i.test(copied.detail) ? 'no such file in the space' : copied.detail}`,
      );
    const end = parser.finish();
    if (end !== undefined) throw new CallFailed('path_refused', `${end.entry}: ${end.detail}`);
  }

  /** `name`'s missing ancestor directories, as tar entries, each emitted once (helper of {@link readSet}). */
  private *dirEntries(name: string, emitted: Set<string>, mtime: number): Iterable<Uint8Array> {
    const parts = name.split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      const d = parts.slice(0, i).join('/');
      if (emitted.has(d)) continue;
      emitted.add(d);
      yield tarEntryHeader(d, 'directory', 0, mtime);
    }
  }

  /**
   * One checked host file's tar entry and content, read again through an O_NOFOLLOW descriptor whose identity is the
   * walk's, scanned again for a stored secret as it is read (R32; helper of {@link readSet}, split out to keep its
   * cognitive complexity down).
   */
  private async *yieldHostFile(
    file: HostFile,
    secrets: readonly string[],
    mtime: number,
    signal: AbortSignal,
  ): AsyncIterable<Uint8Array> {
    const handle = await this.openChecked(file);
    const scanner = new SecretScanner(secrets);
    // Still true in the `finally` when the read failed, or the copy stopped taking the tar before its end.
    let failed = true;
    try {
      yield tarEntryHeader(file.tarName, 'file', file.size, mtime);
      let read = 0;
      const buffer = Buffer.alloc(1 << 20);
      while (read < file.size) {
        if (signal.aborted) throw signal.reason;
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, file.size - read), read);
        if (bytesRead === 0) throw new CallFailed('path_refused', `/${file.tarName}: it shrank after it was checked`);
        const chunk = Buffer.from(buffer.subarray(0, bytesRead));
        scanner.push(chunk);
        if (scanner.found) throw new CallFailed('path_refused', `/${file.tarName} holds a value of the secret store`);
        read += bytesRead;
        yield chunk;
      }
      if (padOf(file.size) > 0) yield Buffer.alloc(padOf(file.size));
      failed = false;
    } finally {
      await this.closeHandle(handle, file.host, failed);
    }
  }

  /**
   * The read set as one tar, owned 1000:1000 (R30): each named root's checked files read again through O_NOFOLLOW
   * descriptors whose identity is the walk's, at most the size checked, scanned again; each channel path read again
   * through the entry rules; an empty directory for each write path. A failure ends the stream without its end blocks
   * and is left in `failure` for the call to throw.
   */
  private async *readSet(
    channel: string,
    reads: readonly ResolvedPath[],
    hostFiles: readonly HostFile[],
    hostDirs: ReadonlySet<string>,
    writes: readonly ResolvedPath[],
    secrets: readonly string[],
    failure: { value?: CallFailed },
    signal: AbortSignal,
  ): AsyncIterable<Uint8Array> {
    const mtime = Math.floor(this.props.now() / 1_000);
    const emitted = new Set<string>();
    try {
      for (const d of [...hostDirs].sort(byCodeUnit)) yield* this.dirEntries(d, emitted, mtime);
      for (const file of hostFiles) {
        yield* this.dirEntries(dirname(file.tarName), emitted, mtime);
        yield* this.yieldHostFile(file, secrets, mtime, signal);
      }
      for (const r of reads) {
        if (r.kind === 'root') continue;
        yield* this.channelEntries(channel, r, secrets, signal, emitted, mtime);
      }
      for (const w of writes) yield* this.dirEntries(w.container.slice(1), emitted, mtime);
      yield Buffer.alloc(1024);
    } catch (error) {
      failure.value =
        error instanceof CallFailed ? error : new CallFailed('module_unavailable', (error as Error).message);
    }
  }

  /** One channel read path re-read and re-emitted under `channel/` (its checks made again: the space may have changed). */
  private async *channelEntries(
    channel: string,
    r: SpacePath,
    secrets: readonly string[],
    signal: AbortSignal,
    emitted: Set<string>,
    mtime: number,
  ): AsyncIterable<Uint8Array> {
    const parent = r.rel === '' ? '' : r.rel.split('/').slice(0, -1).join('/');
    const top = present(r.rel === '' ? 'channel' : r.rel.split('/').at(-1), `${r.rel}'s last path segment`);
    const out: Buffer[] = [];
    let wake: (() => void) | undefined;
    // A plain object property, not a `let`: the `.finally()` below mutates it from a callback this function never
    // calls directly, which would otherwise read as a literal `false` to @typescript-eslint/no-unnecessary-condition
    // in the loop below (TypeScript does not see a mutation through a callback — see host.ts's `send()`).
    const state = { done: false };
    let failure: CallFailed | undefined;
    let scanner: SecretScanner | undefined;
    let current = '';
    let pad = 0;
    // docker cp of the whole space names its entries `channel/…`, the holder's mount; each is re-emitted under its
    // place in the command's view, `channel/…` or `spaces/<name>/…` (model-training-team R29).
    const base = (name: string): string => {
      if (r.rel === '') return `${placeIn(r)}${name.slice('channel'.length)}`;
      const parentPrefix = parent === '' ? '' : `${parent}/`;
      return `${placeIn(r)}/${parentPrefix}${name}`;
    };
    const onAbort = (): void => wake?.();
    signal.addEventListener('abort', onAbort, { once: true });
    const reader = new EntryRules(
      (name, header): Promise<TarFormatFailure | undefined> => {
        if (name !== top && !name.startsWith(`${top}/`))
          return Promise.resolve({ entry: name, detail: `outside ${top}` });
        current = base(name);
        const denied = deniedBy(`/${current}`, { ashaHome: this.props.ashaHome });
        if (denied !== undefined)
          return Promise.resolve({ entry: current, detail: `matches the credential deny list (${denied})` });
        const parts = current.split('/');
        for (let i = 1; i < parts.length; i += 1) {
          const d = parts.slice(0, i).join('/');
          if (!emitted.has(d)) {
            emitted.add(d);
            out.push(tarEntryHeader(d, 'directory', 0, mtime));
          }
        }
        if (header.type === '5') {
          if (!emitted.has(current)) {
            emitted.add(current);
            out.push(tarEntryHeader(current, 'directory', 0, mtime));
          }
          return Promise.resolve(undefined);
        }
        scanner = new SecretScanner(secrets);
        out.push(tarEntryHeader(current, 'file', header.size, mtime));
        pad = padOf(header.size);
        return Promise.resolve(undefined);
      },
      (chunk): Promise<void> => {
        scanner?.push(chunk);
        out.push(Buffer.from(chunk));
        wake?.();
        return Promise.resolve();
      },
      (): Promise<TarFormatFailure | undefined> => {
        if (scanner?.found === true)
          return Promise.resolve({ entry: current, detail: 'holds a value of the secret store' });
        if (scanner !== undefined && pad > 0) out.push(Buffer.alloc(pad));
        scanner = undefined;
        pad = 0;
        wake?.();
        return Promise.resolve(undefined);
      },
    );
    const parser = new TarParser(reader);
    const copy = this.props.files
      .readForPlugin(
        channel,
        r.rel,
        async (chunk) => {
          const f = await parser.push(chunk);
          if (f !== undefined) {
            failure = new CallFailed('path_refused', `${f.entry}: ${f.detail}`);
            return 'stop';
          }
          // Backpressure: the reader waits while the container's copy has not taken what is queued; it stops when the
          // copy has ended (the signal), so the space's lock is released.
          while (out.length > 64 && !signal.aborted) await new Promise<void>((resolve) => (wake = resolve));
          return signal.aborted ? 'stop' : 'more';
        },
        signal,
        spaceOf(r),
      )
      .then((copied) => {
        if (failure === undefined && !copied.ok)
          failure = new CallFailed('path_refused', `${r.container}: ${copied.detail}`);
        const end = parser.finish();
        if (failure === undefined && end !== undefined)
          failure = new CallFailed('path_refused', `${end.entry}: ${end.detail}`);
      })
      .finally(() => {
        state.done = true;
        wake?.();
      });
    // `copy` rejects when the space's docker cp is aborted — by copyIntoContainer's finally (this copy-in having
    // ended early), the call's deadline, its agent leaving or the daemon's stop — even when the reader had already
    // returned 'stop'. The generator closing early (the caller's return at a throw) never reaches the await below,
    // so the rejection rides here, attached at creation (the s2 review's R1-DESIGN-002: floating, it was an
    // unhandled rejection — an uncaught exception — and the daemon process ended).
    const settled = copy.then(
      () => undefined,
      (error: unknown) => {
        failure ??= error instanceof CallFailed ? error : new CallFailed('module_unavailable', String(error));
      },
    );
    try {
      for (;;) {
        const next = out.shift();
        if (next !== undefined) {
          wake?.();
          yield next;
          continue;
        }
        if (state.done) break;
        await new Promise<void>((resolve) => (wake = resolve));
      }
      await settled;
    } finally {
      // An early close (the caller's return) waits here for the copy to settle before the generator is done.
      await settled;
    }
    signal.removeEventListener('abort', onAbort);
    if (failure !== undefined) throw failure;
  }

  /**
   * The two write-size bounds (R30, B-9): a root's bytes and entries (1 GiB and 10,000), or what the channel's file
   * space may hold — its own bounds, which an allowance raises (docs/plans/archive/film-crew.md R32) (helper of
   * {@link writeBack}'s entry reader).
   */
  private checkWriteSize(channel: string, w: ResolvedPath, entries: number, bytes: number): void {
    if (w.kind === 'root' && (entries > this.bounds.writeEntries || bytes > this.bounds.writeBytes))
      throw new CallFailed(
        'output_too_large',
        `${w.container}: the command wrote more than ${String(this.bounds.writeEntries)} entries or ${String(this.bounds.writeBytes)} bytes`,
      );
    // Into the channel's space: no more than the space could ever hold is staged on the host's disk (the space's
    // own measure, with what it holds, is checked once the tar is read; review of 2026-10-02, B-9).
    if (w.kind === 'root') return;
    const space = this.spaceBounds(channel, w);
    if (entries > space.entries || bytes > space.bytes)
      throw new CallFailed(
        'space_full',
        `${w.container}: the command wrote more than a file space holds (${String(space.entries)} entries, ${String(space.bytes)} bytes)`,
      );
  }

  /** The bounds of the space `w` writes back into; a team space the channel has not made refused, naming it (R29). */
  private spaceBounds(channel: string, w: ResolvedPath): ChannelBounds {
    try {
      return this.props.files.boundsOf(channel, spaceOf(w));
    } catch (error) {
      if (error instanceof SpaceNotMade) throw new CallFailed('path_refused', `${w.container}: ${error.message}`);
      throw error;
    }
  }

  /** Why a write entry is refused (R32): the credential deny list, then `writeRefusal` — the container path, and a root's host target too (helper of {@link writeBack}'s entry reader). */
  private writeEntryRefusal(containerPath: string, target: string | undefined): string | undefined {
    const denied = deniedBy(containerPath, { ashaHome: this.props.ashaHome });
    if (denied !== undefined) return `matches the credential deny list (${denied})`;
    return (
      writeRefusal(containerPath) ?? (target === undefined ? undefined : writeRefusal(target.split(sep).join('/')))
    );
  }

  /**
   * One root write entry's target opened or made (R32, B-23): a directory made in place, or a temp file opened
   * beside its target, for a rename into place only once the whole tar is read (helper of {@link writeBack}'s entry
   * reader, split out to keep its cognitive complexity down). `problem` is set instead when the target is the root
   * itself; `handle` is undefined for a directory.
   */
  private async openRootWriteEntry(
    w: Extract<ResolvedPath, { kind: 'root' }>,
    header: TarHeader,
    target: string,
    id: string,
    temps: { temp: string; target: string }[],
  ): Promise<{ readonly file?: OpenFile; readonly problem?: string }> {
    if (header.type === '5') {
      await this.mkdirInRoot(w.root.host, target);
      return {};
    }
    // A file in place of the root itself would put its temporary file in the root's parent, outside it (B-23).
    if (target === w.root.host) return { problem: 'a file in place of the root folder itself' };
    await this.mkdirInRoot(w.root.host, dirname(target));
    const temp = join(dirname(target), `.asha-plugin-${id}-${String(temps.length)}.tmp`);
    const handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    temps.push({ temp, target });
    return { file: { handle, path: temp } };
  }

  /** One space (channel) write entry staged (helper of {@link writeBack}'s entry reader): a directory recorded, or a file opened in the staging directory. */
  private async openSpaceWriteEntry(
    header: TarHeader,
    name: string,
    stageDir: string,
    staged: { name: string; file: string; size: number }[],
  ): Promise<OpenFile | undefined> {
    if (header.type === '5') {
      staged.push({ name, file: '', size: 0 });
      return undefined;
    }
    await mkdir(stageDir, { recursive: true, mode: 0o700 });
    const file = join(stageDir, `${String(staged.length)}.bin`);
    const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    staged.push({ name, file, size: header.size });
    return { handle, path: file };
  }

  /** Finishes a root write-back (R30): every temp file renamed into place, now that the whole tar is read within its bounds (helper of {@link writeBack}). */
  private async finishRootWrite(
    w: Extract<ResolvedPath, { kind: 'root' }>,
    temps: { temp: string; target: string }[],
  ): Promise<void> {
    for (const { temp, target } of temps) {
      await this.mkdirInRoot(w.root.host, dirname(target));
      await rename(temp, target);
    }
    temps.length = 0;
  }

  /** Finishes a space (channel) write-back (R30): the staged files archived and written in, through the file spaces' bounds (helper of {@link writeBack}). */
  private async finishSpaceWrite(
    channel: string,
    w: ResolvedPath,
    staged: readonly { readonly name: string; readonly file: string; readonly size: number }[],
    bytes: number,
    signal: AbortSignal,
    keep: readonly string[],
  ): Promise<void> {
    const mtime = Math.floor(this.props.now() / 1_000);
    const dirs = new Set<string>();
    for (const s of staged) {
      const parts = s.name.split('/');
      for (let i = 2; i < parts.length + (s.file === '' ? 1 : 0); i += 1) dirs.add(parts.slice(0, i).join('/'));
    }
    const closeHandle = (handle: FileHandle, path: string, failed: boolean): Promise<void> =>
      this.closeHandle(handle, path, failed);
    async function* archive(): AsyncIterable<Uint8Array> {
      for (const d of [...dirs].sort(byCodeUnit)) yield tarEntryHeader(d, 'directory', 0, mtime);
      for (const s of staged) {
        if (s.file === '') continue;
        yield tarEntryHeader(s.name, 'file', s.size, mtime);
        const h = await open(s.file, 'r');
        // Still true in the `finally` when the read failed, or the write stopped taking the archive before its end.
        let failed = true;
        try {
          for await (const chunk of h.createReadStream({ autoClose: false })) yield chunk as Buffer;
          failed = false;
        } finally {
          await closeHandle(h, s.file, failed);
        }
        if (padOf(s.size) > 0) yield Buffer.alloc(padOf(s.size));
      }
      yield Buffer.alloc(1024);
    }
    const written = await this.props.files.writeFromPlugin(
      channel,
      { entries: dirs.size + staged.filter((s) => s.file !== '').length, bytes },
      archive,
      signal,
      spaceOf(w),
      keep,
    );
    if (!written.ok)
      throw new CallFailed(
        written.reason === 'space_full' ? 'space_full' : 'module_unavailable',
        `${w.container}: ${written.detail}`,
      );
  }

  /**
   * A write path's copy-back (R30): `docker cp <c>:<path> -`, read by the entry rules — a link, a hard link or a special
   * file the command made refused — and every name checked by R32's write rules; into a named root as temporary files
   * beside their targets, renamed into place only once the whole tar is read within 1 GiB and 10,000 entries; into the
   * space through the file spaces' bounds (agent-files R11, R13).
   */
  private async writeBack(
    channel: string,
    w: ResolvedPath,
    container: Pick<PluginContainer, 'copyOut'>,
    signal: AbortSignal,
    started: number,
    timeoutMs: number,
    /** The root names the call read in the space it writes to: an eviction keeps their builds (image-generation R40). */
    keep: readonly string[],
  ): Promise<void> {
    const top = present(w.container.split('/').at(-1), `${w.container}'s last path segment`);
    const temps: { temp: string; target: string }[] = [];
    const staged: { name: string; file: string; size: number }[] = [];
    const stageDir = join(this.props.stagingDir, `plugin-${this.props.newId().slice(0, 12)}`);
    let entries = 0;
    let bytes = 0;
    /** The entry's file open now: set at its header, closed at its end. */
    let current: OpenFile | undefined;
    const id = this.props.newId().slice(0, 12);
    // Still true in the `finally` when the write-back failed: its failure is then the one in flight.
    let failed = true;
    try {
      const reader = new EntryRules(
        async (name, header) => {
          if (name !== top && !name.startsWith(`${top}/`)) return { entry: name, detail: `outside ${top}` };
          const rel = name.slice(top.length + 1);
          const containerPath = rel === '' ? w.container : `${w.container}/${rel}`;
          entries += 1;
          bytes += header.size;
          this.checkWriteSize(channel, w, entries, bytes);
          let target: string | undefined;
          if (w.kind === 'root') target = rel === '' ? w.host : join(w.host, ...rel.split('/'));
          const refusal = this.writeEntryRefusal(containerPath, target);
          if (refusal !== undefined) return { entry: containerPath, detail: refusal };
          for (const part of rel === '' ? [] : rel.split('/')) {
            const problem = fileNameProblem(part, { returned: false });
            if (problem !== undefined) return { entry: containerPath, detail: problem };
          }
          if (w.kind === 'root') {
            const opened = await this.openRootWriteEntry(
              w,
              header,
              present(target, "the root write target (computed above, since w.kind === 'root')"),
              id,
              temps,
            );
            if (opened.problem !== undefined) return { entry: containerPath, detail: opened.problem };
            current = opened.file;
            return undefined;
          }
          current = await this.openSpaceWriteEntry(header, holderName(w, containerPath), stageDir, staged);
          return undefined;
        },
        async (chunk) => {
          await current?.handle.write(chunk);
        },
        async () => {
          // No longer the open entry before its close: a close that fails fails the call, and is not tried again below.
          const done = current;
          current = undefined;
          await done?.handle.close();
          return undefined;
        },
      );
      const parser = new TarParser(reader);
      let failure: TarFormatFailure | undefined;
      let thrown: unknown;
      const copied = await container.copyOut(
        w.container,
        async (chunk) => {
          try {
            failure = await parser.push(chunk);
          } catch (error) {
            thrown = error;
            return 'stop';
          }
          return failure === undefined ? 'more' : 'stop';
        },
        Math.min(COPY_TIMEOUT_MS, this.left(started, timeoutMs)),
        signal,
      );
      // Rethrown exactly as caught (even when it is a CallFailed, so its specific reason is kept, not generalised):
      // `as Error` only satisfies @typescript-eslint/only-throw-error's static check, with no runtime effect.
      if (thrown !== undefined) throw thrown as Error;
      if (failure !== undefined) throw new CallFailed('path_refused', `${failure.entry}: ${failure.detail}`);
      if (!copied.ok)
        throw new CallFailed(
          signal.aborted ? 'timeout' : 'module_unavailable',
          `the copy out of ${w.container} failed: ${copied.detail}`,
        );
      const end = parser.finish();
      if (end !== undefined) throw new CallFailed('path_refused', `${end.entry}: ${end.detail}`);
      // Awaited here, not returned bare: the `finally` below must run only once this has (the rename, or the
      // archive and its write) has actually finished, not merely been scheduled.
      if (w.kind === 'root') await this.finishRootWrite(w, temps);
      else await this.finishSpaceWrite(channel, w, staged, bytes, signal, keep);
      failed = false;
    } finally {
      // An entry still open is a write-back that failed (its tar ended inside it, or a refusal or a write failed).
      if (current !== undefined) await this.closeHandle(current.handle, current.path, true);
      await this.removeLeftovers(
        [...temps.map(({ temp }) => ({ path: temp, recursive: false })), { path: stageDir, recursive: true }],
        failed,
      );
    }
  }

  /**
   * Removes what a write-back leaves on the host — its temporary files beside their targets, its staging folder — each
   * tried whatever the others do. Once the write-back has failed (`failed`), its failure in flight is the one its
   * caller throws: a removal that fails too is logged `plugin.cleanup_failed`, never thrown over it (the cleanup
   * review's R2-DESIGN-023: the first removal to fail replaced that failure, which was then never logged, and the
   * removals after it were not tried). After a write-back that succeeded, the first removal that failed is thrown,
   * failing the call, and any after it logged.
   */
  private async removeLeftovers(
    leftovers: readonly { readonly path: string; readonly recursive: boolean }[],
    failed: boolean,
  ): Promise<void> {
    const failures: { readonly path: string; readonly error: unknown }[] = [];
    for (const { path, recursive } of leftovers) {
      try {
        await rm(path, { recursive, force: true });
      } catch (error) {
        failures.push({ path, error });
      }
    }
    const [first, ...rest] = failures;
    const thrown = failed ? undefined : first;
    for (const { path, error } of thrown === undefined ? failures : rest)
      this.props.logger.error('plugin.cleanup_failed', { path, error });
    // `as Error` only satisfies @typescript-eslint/only-throw-error's static check: rm's own error, thrown as it came.
    if (thrown !== undefined) throw thrown.error as Error;
  }

  /** Creates the directories down to `dir` inside a root, refusing a symbolic link at any component (R32). */
  private async mkdirInRoot(root: string, dir: string): Promise<void> {
    const rel = dir === root ? '' : dir.slice(root.length + 1);
    let at = root;
    for (const part of rel === '' ? [] : rel.split(sep)) {
      at = join(at, part);
      let info: Stats | undefined;
      try {
        info = await lstat(at);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (info === undefined) await mkdir(at, { mode: 0o755 });
      else if (info.isSymbolicLink() || !info.isDirectory())
        throw new CallFailed('path_refused', `${at} is a symbolic link or not a directory`);
    }
  }
}

export type { PathArgument };

/** A read or write path of a file space: the channel's, or a team space (model-training-team R29). */
type SpacePath = Extract<ResolvedPath, { kind: 'channel' | 'space' }>;

/** Where a resolved path lies in a call folder and in the command's view: `channel`, `roots/<name>` or `spaces/<name>`. */
function placeIn(r: ResolvedPath): string {
  if (r.kind === 'channel') return 'channel';
  return r.kind === 'root' ? join('roots', r.root.name) : `spaces/${r.space}`;
}

/** The team space a path lies in (model-training-team R29); undefined for the channel's space or a root. */
function spaceOf(r: ResolvedPath): string | undefined {
  return r.kind === 'space' ? r.space : undefined;
}

/**
 * The root names a call read in the file space `w` writes to (image-generation R40, the round-2 short review's low 11):
 * each such read's first segment there — `b3.png` of an edit's `/channel/b3.png` — so the write-back's eviction never
 * takes the build it read. None for a write into a named root, and none for a read of the whole space.
 */
function readRootsOf(reads: readonly ResolvedPath[], w: ResolvedPath): string[] {
  if (w.kind === 'root') return [];
  return reads
    .filter((r) => r.kind !== 'root' && spaceOf(r) === spaceOf(w) && r.rel !== '')
    .map((r) => present(r.rel.split('/')[0], `${r.container}'s first segment`));
}

/** A write entry's name in its space's holder, whose mount is `/channel` for a team space too (model-training-team R29). */
function holderName(w: ResolvedPath, containerPath: string): string {
  if (w.kind !== 'space') return containerPath.slice(1);
  const under = '/spaces/'.length + w.space.length;
  return `channel${containerPath.slice(under)}`;
}
