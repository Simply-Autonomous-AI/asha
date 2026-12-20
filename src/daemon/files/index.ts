// The channel file spaces (docs/plans/archive/agent-files.md R3a, R4–R6, R10–R15): one Docker volume per channel, mounted at
// /channel in every agent container of the channel, created before the channel's first agent starts, filled and read
// through a holder container that is created and never started, and removed by the daemon's reclaim at its stop and
// start (R10a). Every operation on one channel's space runs under that channel's lock (lock.ts), each bounded.
//
// The daemon never writes attachment bytes to the host's disk (R4): an upload streams from the request through a tar
// built here into `docker cp - <holder>:/`, into a folder of its own, `/channel/upload-<16 hex>/`; a failed copy of
// any kind is undone by removing that folder as root (R3a). A returned file is read out of the space only to check
// it (R12) and again to stream it to the CLI that fetches it (R12a). Every failure is logged through the daemon's
// facade (R14), never with file content or a host path; `files.refused` never carries a user ID.

import { createHash, randomBytes } from 'node:crypto';

import {
  DOCKER_TIMEOUT_MS,
  type ContainerRuntime,
  type CopyOutcome,
  type DockerOutcome,
} from '../container-runtime/index.js';
import {
  LIST_CAPTURE_BYTES,
  LIST_PAGE_ENTRIES,
  parseListingPage,
  type ListedEntry,
  type ListedKind,
  type ListingPage,
} from '../container-runtime/list-space.js';
import type { Logger } from '../log.js';
import {
  RETURNED_FILE_ID,
  STATE_OWNER,
  TarParser,
  padOf,
  tarEntryHeader,
  tarHardLink,
  type TarFormatFailure,
  type SavedReturnedFile,
  type TarHeader,
  type TarReader,
} from '../state/index.js';
import {
  DEFAULT_CHANNEL_BOUNDS,
  RESTORE_ARCHIVE_BYTES,
  SPACE_USAGE_LOCK_WAIT_MS,
  returnMsFor,
  type ChannelBounds,
  type SizedFigures,
  type SpaceResponse,
} from '../../shared/allowance.js';
import {
  MANIFEST_MAX_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_FILES_PER_MESSAGE,
  UPLOAD_FOLDER_PATTERN,
  fileNameProblem,
  uniqueNames,
} from '../../shared/files.js';
import {
  NAME_PATTERN,
  UPLOAD_REFUSALS,
  type Attachment,
  type ReturnedFile,
  type UploadManifestEntry,
  type UploadRefusal,
} from '../../shared/protocol.js';
import { withTimeout } from '../../shared/abort.js';
import { present } from '../../shared/assert-present.js';
import { byCodeUnit } from '../../shared/order.js';
import { SPACE_NAME } from '../definitions/teams.js';
import { BYTES_PER_GIB } from '../resources/reader.js';
import { ChannelLock } from './lock.js';

export { ChannelLock } from './lock.js';

/** No body bytes for this long fails an upload (R3a). */
export const UPLOAD_STALL_MS = 30_000;
/**
 * An upload, and a plugin's write-back, waits at most this long for its channel's lock (R3a); `join`'s `timeoutMs`
 * counts it (docs/plans/archive/film-crew.md R23).
 */
export const UPLOAD_LOCK_WAIT_MS = 60_000;
/**
 * A command plugin write-back's finish (extension-modules R30; the cleanup review's R1-DESIGN-008, R1-DOCS-004): once
 * its staging copy has passed the deadline check, its move into place and its staging folder's removal together — or,
 * after a failure before the move, the folder's rollback — are bounded by this, one docker call's bound, and ended by
 * nothing but the daemon's stop or the channel's removal, never by the call's end. A write-back answers at most this
 * long after its call's end.
 */
export const WRITE_BACK_FINISH_MS = DOCKER_TIMEOUT_MS;
/**
 * The docker calls one measurement of a space makes (docs/plans/archive/film-crew.md R32b): a root one-shot for each page of
 * its listing, 10,000 entries a page, so one for every space within the default bound and `ceil(entries / 10,000)` for
 * one an allowance has raised (R32). `entries` is the space's entries bound: what it may hold. Each call is bounded
 * at 60 s, which the waits below count in full; a page of 10,000 entries took 0.21 to 0.34 s on the studio (`t_list`:
 * eighteen pages in spaces of 1, 5 and 10 GB, evals/probes/film-crew-step3-2026-11-16 at `24111ffb`, 2026-11-16).
 */
export function measureCalls(entries: number): number {
  return Math.max(1, Math.ceil(entries / LIST_PAGE_ENTRIES));
}

/**
 * The longest any holder keeps the lock of a space bounded at `entries` (R3a; the cleanup review's R1-DESIGN-007; debt
 * D186): a plugin's write-back — the removal of a staging folder an earlier write-back left, the measurement (a docker
 * call a page, {@link measureCalls}) and the staging copy, then its finish. An upload's docker calls are no more
 * (measurement, copy, rollback), a plugin read's and a removal's are two, a checkpoint's listing takes the lock a page
 * at a time, and a return's answer is 20 s. A fill in several archives (film-crew R34) makes more calls than these and
 * is not counted: it fills a space no agent is on yet, and it is ended between two archives by a removal's signal. A
 * creation's own steps are not counted either: nothing else can take the lock of a space not yet made.
 */
function longestLockHoldMs(entries: number): number {
  return (2 + measureCalls(entries)) * DOCKER_TIMEOUT_MS + WRITE_BACK_FINISH_MS;
}

/**
 * How long a creation, a fill or a removal waits for the lock of a space bounded at `entries`: past the longest
 * holder, with a minute to spare. The daemon's stop also ends a creation's or a fill's wait, never a removal's: its
 * own stop removes the spaces.
 */
export function spaceLockWaitMs(entries: number): number {
  return longestLockHoldMs(entries) + 60_000;
}

/**
 * The longest a `fillIfEmpty` into a space bounded at `entries` takes (agent-files R15): its wait for the channel's
 * lock, then its docker calls — the measurement, the copy and, after a failed copy, the emptying — and, for a space
 * saved in increments, one more for each archive its `savedBytes` restore in and one for the listing of the re-index
 * that follows (docs/plans/archive/film-crew.md R34 item 4). An archive closes when the next file does not fit its `C` bytes,
 * so two archives in a row hold more than `C` between them and a restore makes at most `2 × ceil(savedBytes / C) + 1`
 * — not R34's `ceil(savedBytes / C)`, which ten files of 600 MiB pass. A team's set-up holds its channel's
 * persistence lock through one, so the teams behind it wait past this (agents/index.ts's setupLockWaitMs).
 */
export function spaceFillLongestMs(entries: number, savedBytes: number): number {
  const archives = savedBytes === 0 ? 0 : 2 * Math.ceil(savedBytes / RESTORE_ARCHIVE_BYTES) + 1;
  const reindex = savedBytes === 0 ? 0 : measureCalls(entries);
  return spaceLockWaitMs(entries) + (2 + measureCalls(entries) + archives + reindex) * DOCKER_TIMEOUT_MS;
}

/** {@link spaceLockWaitMs} for a space no allowance has sized, 1,000 entries: 300 s. A space's creation waits this. */
export const SPACE_LOCK_WAIT_MS = spaceLockWaitMs(DEFAULT_CHANNEL_BOUNDS.entries);
/**
 * The most pages one measurement lists (docs/plans/archive/film-crew.md R32b): ten million entries, far past any space, so a
 * listing that never reaches its end fails its measure and is no wait without a bound.
 */
const MAX_LISTING_PAGES = 1_000;

/** A space as its listing measured it (R32b; {@link ChannelFileSpaces.measure}). */
interface Measured {
  readonly ok: true;
  readonly entries: number;
  readonly bytes: number;
  readonly top: ReadonlySet<string>;
  readonly kinds: ReadonlyMap<string, ListedKind>;
  /** Each regular file at the space's root, by name, with its size and the listing's mtime: what an eviction picks from. */
  readonly rootFiles: ReadonlyMap<string, { readonly size: number; readonly mtimeMs: number }>;
  /** Free bytes and size of colima's one data disk, as the listing's last walk read them. */
  readonly free: number;
  readonly volumeBytes: number;
}

/** An upload id no posted message used is rolled back after this long (R3a). */
const UPLOAD_UNUSED_MS = 600_000;
/** The most unused upload ids one channel keeps (R3a). */
const MAX_UNUSED_UPLOADS = 100;
/**
 * A return waits at most this long for the lock (R12), and is answered within the space's `returnMs` of its start: 20 s
 * until an allowance raises the largest file a reply may return (docs/plans/archive/film-crew.md R32). The most records a
 * channel's file table, and its returned files, keep is the space's `returned` figure: 1,000 until one raises it. A
 * plugin's read of a channel path waits as long (`readForPlugin`), and `join`'s `timeoutMs` counts each (R23).
 */
export const RETURN_LOCK_WAIT_MS = 10_000;
/**
 * The most a refused upload's body is read in all, the upload's own part included, before its drain stops
 * (docs/plans/archive/portal.md R8b): the largest body a valid manifest can name, MANIFEST_MAX_BYTES plus
 * MAX_FILES_PER_MESSAGE × MAX_ATTACHMENT_BYTES — 250,008,192 bytes.
 */
export const DRAIN_MAX_BYTES = MANIFEST_MAX_BYTES + MAX_FILES_PER_MESSAGE * MAX_ATTACHMENT_BYTES;
/** The longest a refused upload's drain runs (R8b): ten times what P5 took for 25 MB, and more. */
const DRAIN_MAX_MS = 60_000;
/**
 * The bounds of a refused upload's drain once its manifest is read (R8b as amended 2026-12-07): its whole body, the
 * manifest's line and every file it names, at least DRAIN_MAX_BYTES; and DRAIN_MAX_MS and the named bytes at half a
 * megabyte a second, so a browser sending a large image still reads the refusal.
 */
export function drainBounds(named: number): { readonly maxTotal: number; readonly maxMs: number } {
  const maxTotal = Math.max(DRAIN_MAX_BYTES, MANIFEST_MAX_BYTES + named);
  return { maxTotal, maxMs: DRAIN_MAX_MS + Math.ceil((named * MS_PER_S) / UPLOAD_MIN_BYTES_PER_S) };
}

/** The slowest an upload's body is taken to arrive, as its bounds assume: half a megabyte a second. */
const UPLOAD_MIN_BYTES_PER_S = 500_000;
const MS_PER_S = 1_000;
/** The free bytes an upload leaves on asha's VM disk past its own (2026-12-07): 1 GiB, so agents and images still fit. */
export const UPLOAD_DISK_HEADROOM_BYTES = BYTES_PER_GIB;

/** `bytes` in gigabytes to two places, as the disk's refusal says them: 1_273_741_824 is "1.27 GB". */
function gb(bytes: number): string {
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

/** The bound on an upload's copy into its space: docker's own 60 s, and its bytes at half a megabyte a second. */
export function uploadCopyMs(bytes: number): number {
  return DOCKER_TIMEOUT_MS + Math.ceil((bytes * MS_PER_S) / UPLOAD_MIN_BYTES_PER_S);
}

/**
 * A download's copy out of the space is paced by its reader: the cloud upload's `PUT`, at 10 Mbit/s through the A12
 * proxy. Measured 2026-11-30 on the studio (A12 step 1's throttle log, 30-second samples while the 150 MB file was
 * read): 0.6 to 1.23 MB/s, about 1.1 MB/s in a try. The bound assumes half a megabyte a second, a little over twice
 * slower than that, and a minute's floor for docker's own start; docker's fixed 60 s (DOCKER_TIMEOUT_MS) ended every
 * try of that file. It is capped at four hours, inside which the largest file an allowance can raise a space to,
 * 5 GiB (5,368,709,120 bytes: 10,797,419 ms), fits.
 */
const DOWNLOAD_FLOOR_MS = 60_000;
const DOWNLOAD_MIN_BYTES_PER_S = 500_000;
export const DOWNLOAD_BOUND_CAP_MS = 4 * 60 * 60 * 1000;

/** How long a download's copy of a file of `bytes` may run: the floor plus its bytes at the slowest rate, capped. */
export function downloadBoundMs(bytes: number): number {
  if (!Number.isSafeInteger(bytes) || bytes < 0)
    throw new Error(`downloadBoundMs: ${String(bytes)} is not a file size`);
  return Math.min(DOWNLOAD_BOUND_CAP_MS, DOWNLOAD_FLOOR_MS + Math.ceil((bytes * 1000) / DOWNLOAD_MIN_BYTES_PER_S));
}

/** One of asha's own secrets an upload must not hold (R8b): which it is, as the refusal names it, and its value. */
export interface OwnSecret {
  readonly which: string;
  readonly value: string;
}

/** How a refused upload's drain ended (R8b). */
export type DrainOutcome = 'ended' | 'hung_up' | 'stalled' | 'over_bound' | 'over_time' | 'closed';

/** One record of a channel's file table (R6): exactly these five fields. */
export interface FileTableRecord {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly user: string;
  /** ISO 8601. */
  readonly time: string;
}

/**
 * What fills a space from a persisted channel's saved generation (R15): its `channel/` tar and its file table. A space
 * saved in increments (docs/plans/archive/film-crew.md R34) is restored in bounded archives — `archive`, then each of `rest`,
 * none holding more than `C` bytes of files, each its own `docker cp` under its own 60 s — with its saved bounds (R32)
 * and returned files (R32a), which are in place before the first file.
 */
export interface SpaceFill {
  readonly archive: () => AsyncIterable<Uint8Array>;
  readonly table: readonly FileTableRecord[];
  /** The archives after the first, in order; absent for a space saved whole. */
  readonly rest?: readonly (() => AsyncIterable<Uint8Array>)[];
  /** The space's bounds as saved; absent, the space keeps the ones it has. */
  readonly bounds?: ChannelBounds;
  /** The returned files as saved: each downloads again by its id. */
  readonly returned?: readonly SavedReturnedFile[];
  /** Told as each archive begins: the 1-based `i` of `n`, for the launch's `restoring <i>/<n>` phase. */
  readonly onArchive?: (i: number, n: number) => void;
  /**
   * Places of returned files deleted from the saved state (docs/plans/archive/files-delete-rename.md R17), each removed once
   * the archives are copied in — a root file only while it is listed at `size`, as R16 keeps a file written again.
   */
  readonly deleted?: readonly { readonly path: string; readonly size: number }[];
}

/**
 * A space as a checkpoint lists it (docs/plans/archive/film-crew.md R34 item 1): every named entry outside the folders a
 * save leaves out — each upload of this run no posted message named, and each write-back's staging folder — with the
 * file table without those uploads' records, the returned files, and the space's bounds.
 */
export interface SaveListing {
  readonly ok: true;
  /** In code-unit order of their paths below the root, as the listing's pages gave them. */
  readonly entries: readonly ListedEntry[];
  /** Entries whose name is not UTF-8: counted, never listed, and so never saved. */
  readonly unnamed: number;
  readonly table: readonly FileTableRecord[];
  readonly returned: readonly SavedReturnedFile[];
  readonly bounds: ChannelBounds;
}

/** What a persisted snapshot leaves out (R15), decided under the lock before its first byte. */
export interface SnapshotPlan {
  /** Whether an entry of the copy (`channel/…`) is an unused upload's, to read past. */
  readonly skip: (name: string) => boolean;
  /** The file table without the unused uploads' records. */
  readonly table: readonly FileTableRecord[];
  /**
   * The returned files, each by its id (agent-files R15, as amended by image-generation R39 on 2026-12-06): saved with
   * the files whole as in increments, so a download by a reply's id answers across a restart, the channel up or down.
   */
  readonly returned: readonly SavedReturnedFile[];
}

/** A fill given for a space that already holds an entry: the saved files would mix with this run's (R15). */
export class SpaceHoldsFiles extends Error {
  constructor(readonly channel: string) {
    super(
      `channel ${channel}'s file space already holds files this run put there; the saved files are not filled into it`,
    );
    this.name = 'SpaceHoldsFiles';
  }
}

/**
 * A team space the channel has not made, asked for by name (model-training-team R29): a member's spaces are made at its
 * launch, so a call naming one not made is refused, naming it, as a read of it is.
 */
export class SpaceNotMade extends Error {
  constructor(
    readonly channel: string,
    readonly space: string,
  ) {
    super(`channel ${channel} has no space ${space}`);
    this.name = 'SpaceNotMade';
  }
}

/** A channel's space could not be removed (docs/plans/archive/portal-demo-stop.md R2); what is left is the reclaim's. */
export class FileSpaceRemoveFailed extends Error {
  constructor(
    readonly channel: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`the file space of channel ${channel} could not be removed: ${detail}`, options);
    this.name = 'FileSpaceRemoveFailed';
  }
}

/**
 * A space's lock stayed busy past the wait of a reading of its usage (docs/plans/archive/film-crew.md R32): a return, an
 * upload or a write-back held it. Expected, so data for the caller — `size` and `space` answer 503 `space_busy` —
 * and never a defect.
 */
export class SpaceBusy extends Error {
  constructor(
    readonly channel: string,
    readonly waitedMs: number,
  ) {
    super(`the space of channel ${channel} was busy past ${String(waitedMs)} ms`);
    this.name = 'SpaceBusy';
  }
}

/** A space could not be created; names the channel and the step (R10). Fails the launch or the space route loudly. */
export class FileSpaceUnavailable extends Error {
  constructor(
    readonly channel: string,
    readonly step: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`the file space of channel ${channel} could not be created (${step}): ${detail}`, options);
    this.name = 'FileSpaceUnavailable';
  }
}

/** An upload copied into a space (R3a): its id, and where each file now lies. */
export interface PlacedUpload {
  readonly upload: string;
  readonly files: readonly (UploadManifestEntry & { readonly path: string })[];
}

/**
 * An upload's answer: its response, or a refusal with its status and reason (R3a). A refusal met after the body began
 * to be read carries `drain`: once the refusal is answered, the rest of the body is read and discarded, bounded, so a
 * browser — which reads no answer before it has sent its whole body — reads it (docs/plans/archive/portal.md R8b, P5).
 */
export type UploadResult =
  | { readonly ok: true; readonly answer: PlacedUpload }
  | {
      readonly ok: false;
      readonly reason: UploadRefusal;
      readonly status: number;
      readonly detail: string;
      /**
       * `closed` settles when the request's connection closes: once a response is sent, Node no longer ends the request
       * when its client hangs up, so the drain watches the connection itself.
       */
      readonly drain?: (closed: Promise<void>) => Promise<DrainOutcome>;
    };

/** A message's attachments, once its upload id is checked (R3a): the files, to attach and to log. */
export type Claimed =
  { readonly ok: true; readonly attachments: readonly Attachment[] } | { readonly ok: false; readonly detail: string };

/**
 * A reply's files, copied out and checked (R12): their records, or the first refusal. `reason` is present for the one
 * refusal that is not a file's own: `returned_full`, a reply on a channel under an allowance whose files would take
 * its returned files past their figure (docs/plans/archive/film-crew.md R32a).
 */
export type ReturnResult =
  | { readonly ok: true; readonly files: readonly ReturnedFile[] }
  | { readonly ok: false; readonly file: string; readonly rule: string; readonly reason?: 'returned_full' };

/** A command plugin's write-back (extension-modules R30): written, or why not — the space's bounds, or any failure. */
export type WriteBackResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'space_full' | 'failed'; readonly detail: string };

/** A download (R12a): where its bytes go. `begin` once the file's entry is checked, before any byte. */
export interface DownloadSink {
  begin(file: { readonly name: string; readonly size: number }): void;
  write(chunk: Buffer): Promise<void>;
}

/** The rule of a download its reader ended: what the download answers, never a refusal of the file's. */
export const READER_ENDED = 'the reader ended the download';

/** A download cut short: the file, how many of its bytes its reader was given, the rule, and a failure of its own. */
export interface CutDownload {
  readonly channel: string;
  readonly name: string;
  readonly size: number;
  readonly sent: number;
  readonly rule: string;
  /** What failed as the download ended, when that was not the end itself. */
  readonly cause?: Error;
}

/**
 * Logs a download cut short. One its reader ended once it was given bytes is ordinary, `files.download_ended` at info:
 * the thumbnail check reads a picture's first bytes over the daemon's own route and hangs up (cloud/thumbnail.ts
 * `headOf`), and a client may leave. Anything else is the daemon not serving the file, `files.refused` at error: a rule,
 * a failure as its reader left, or a reader that gave up before its first byte.
 */
export function logCutDownload(logger: Logger, cut: CutDownload): void {
  const { channel, name, size, sent, rule, cause } = cut;
  if (rule === READER_ENDED && cause === undefined && sent > 0)
    logger.info('files.download_ended', { channel, name, sent, size });
  else logger.error('files.refused', { channel, reason: 'download_refused', name, error: cause ?? new Error(rule) });
}

/** `sink`, and how many bytes it has been handed. */
export function countedSink(sink: DownloadSink): { readonly sink: DownloadSink; readonly sent: () => number } {
  let sent = 0;
  return {
    sink: {
      begin: (file) => {
        sink.begin(file);
      },
      write: (chunk) => {
        sent += chunk.length;
        return sink.write(chunk);
      },
    },
    sent: () => sent,
  };
}

/** A download's outcome: every byte sent, or why not (unknown id: nothing sent; refused: the response is cut short). */
export type DownloadResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'unknown' | 'refused'; readonly rule: string };

/**
 * A returned file deleted (docs/plans/archive/files-delete-rename.md R14 to R16): every returned id of the same file that went
 * with it, its place in the space relative to `/channel`, the deleted record's size and sha256, and whether its bytes
 * were `removed`, or `kept` because the file was written again since. `unknown` for an id no space knows, `busy` when
 * the channel's lock stayed held, `failed` when the removal failed: nothing was dropped then.
 */
export type DeleteReturnedResult =
  | {
      readonly ok: true;
      readonly channel: string;
      readonly ids: readonly string[];
      readonly path: string;
      readonly size: number;
      readonly sha256: string;
      readonly bytes: 'removed' | 'kept';
    }
  | { readonly ok: false; readonly reason: 'unknown' | 'busy' | 'failed'; readonly rule: string };

/** The channel file spaces, as the server and the supervisor use them. */
export interface FileSpaces {
  /** Whether the channel has a space in this daemon run. */
  exists(channel: string): boolean;
  /** Whether a person's file was sent into the space, or an agent's returned from it, since it was made in this run. */
  handedOn(channel: string): boolean;
  /** The channel's volume, for an agent container's mount; undefined when it has no space. */
  volumeOf(channel: string): string | undefined;
  /**
   * Makes sure the channel has a space (R10): created from `image` (an agent image's exact tag, already present) under
   * the channel's lock, filled from `fill` when given (R15). Concurrent calls for one channel share one creation.
   */
  ensure(channel: string, image: string, fill?: SpaceFill): Promise<string>;
  /**
   * A team's space private to some members (model-training-team R29), made beside the channel's, filled from `fill`
   * when given (a persisted team's saved space, as R15 fills the channel's); answers its volume. A fill for a space
   * already made goes into it when it is empty, and is thrown SpaceHoldsFiles when it is not.
   */
  ensurePrivate(channel: string, space: PrivateSpaceSpec, image: string, fill?: SpaceFill): Promise<string>;
  /** Whether a team space of that name is made on the channel in this daemon run (R29). */
  privateExists(channel: string, space: string): boolean;
  /**
   * The space's measured usage (R11; docs/plans/archive/film-crew.md R32b): every entry below its root and its regular files'
   * bytes, with the free bytes and the size of the disk it is on — colima's one data disk, shared by every space and
   * image, so a figure for a threshold at the moment it is read and never the space's own share. It waits
   * SPACE_USAGE_LOCK_WAIT_MS for the space's lock, and rejects with SpaceBusy when it stays held. The disk's two
   * figures are the listing's, or what the composition root's {@link DiskReading} answers for them when it gave one
   * (docs/plans/archive/film-crew.md decision 63: only the agent suite's test daemon gives one).
   */
  usage(channel: string): Promise<SpaceResponse>;
  /**
   * The space's bounds (docs/plans/archive/film-crew.md R32): what it may hold, how many returned files and file-table records
   * it keeps, the largest file a reply may return and the bound on answering a return. The defaults for a channel with
   * no space, and for a space no allowance has sized. With `space`, a team space's of the channel (model-training-team
   * R29): its own bytes and entries; one the channel has not made is thrown SpaceNotMade, since a member's spaces are
   * made at its launch.
   */
  boundsOf(channel: string, space?: string): ChannelBounds;
  /** How many records the space keeps now (R32): the larger of its returned files and its file table, which one figure bounds each. */
  recordsHeld(channel: string): number;
  /**
   * Raises the space's bounds to `figures` (R32): each the larger of its current value and the one given, so no call
   * lowers one; the return's bound becomes the 20 s and the copy of the largest file at half the measured rate
   * (returnMsFor), 20,209 ms at the default 25,000,000 bytes. The bounds as they then are.
   */
  raise(channel: string, figures: Omit<SizedFigures, 'posts'>): ChannelBounds;
  /**
   * Whether the channel is under an allowance (docs/plans/archive/film-crew.md R32a): a team that declares one is on it. While
   * it is, no returned file and no file-table record is dropped to make room: a reply's files, or an upload's, that
   * would take either past the space's `returned` figure are refused `returned_full`, and a `size` call raises the
   * figure. Without one, the channel keeps its newest 1,000 of each, as before. Forgotten when the space is removed.
   */
  allow(channel: string): void;
  /** The channel is under no allowance any more (R32a): a team launch that failed takes its own back. */
  disallow(channel: string): void;
  /**
   * The channel's team evicts its oldest files (docs/plans/archive/image-generation.md R40, `"evict": "oldest"` in its
   * `team.json`): from a whole launch until the space is removed, an upload or a write-back that would pass the space's
   * bytes or entries first removes the root's oldest groups of files — a group the root's regular files that share a
   * stem — with every returned file and file-table record of them, so the newest is kept ({@link evictionPlan}).
   */
  evictOldest(channel: string): void;
  /**
   * Fills an existing, empty space from a persisted channel's saved files (R15); false, filling nothing, when it holds
   * any entry. With `space`, that team space of the channel's (model-training-team R29), which keeps its own bounds.
   */
  fillIfEmpty(channel: string, fill: SpaceFill, space?: string): Promise<boolean>;
  /** One message's attachments, uploaded (R3a). */
  upload(props: {
    readonly channel: string;
    readonly user: string;
    readonly body: AsyncIterable<Uint8Array>;
  }): Promise<UploadResult>;
  /** Checks a conversation's `attachments` id (R3a): known, unexpired, this channel's, unused. Marks it claimed. */
  claim(channel: string, upload: string): Claimed;
  /** The conversation naming a claimed upload was posted: it is used, kept, and its files logged `files.attached` (R8, R14). */
  used(channel: string, upload: string, props: { readonly user: string; readonly agents: readonly string[] }): void;
  /** The conversation naming a claimed upload was refused: rolled back, its records dropped (R3a). */
  refused(channel: string, upload: string): void;
  /** A reply's files (R12), copied out of the space and checked, under the lock; recorded for download (R12a). */
  returnFiles(props: {
    readonly channel: string;
    readonly conversation: string;
    readonly user: string;
    readonly handle: string;
    readonly paths: readonly string[];
  }): Promise<ReturnResult>;
  /**
   * Streams a returned file to `sink`, checking its size and sha256 against the record (R12a). `signal` is its
   * reader's: its abort ends the copy, refused {@link READER_ENDED} and logged by
   * {@link logCutDownload}.
   */
  download(id: string, sink: DownloadSink, signal?: AbortSignal): Promise<DownloadResult>;
  /**
   * Whether a space of this run holds a record of the returned file `id`: what `download` answers `unknown` for when
   * false (files-tab-redesign R4, Q8: the cloud's list says `gone` for a file the daemon no longer has). No byte is read.
   */
  knows(id: string): boolean;
  /**
   * Deletes the returned file `id` (docs/plans/archive/files-delete-rename.md R15, R16): under the channel's lock, waiting
   * RETURN_LOCK_WAIT_MS, the record's own place in its own channel's space — a root file, or an attachment in its
   * upload's folder — is removed by one root `rm -f` when every returned record of that place has the record's sha256
   * and, for a root file, the listing gives it the record's size; those records all go, an attachment's file-table
   * record with them. Otherwise the file was written again since: it is kept, and only the records of the deleted
   * sha256 go. Logged `files.deleted`, or `files.delete_failed` when the removal fails, which drops nothing.
   */
  deleteReturned(id: string, signal?: AbortSignal): Promise<DeleteReturnedResult>;
  /** The channel's file table (R6). */
  table(channel: string): readonly FileTableRecord[];
  /**
   * A persisted channel's snapshot of its space (R15): under the lock, `start` is told what to leave out — every upload
   * of this run no posted message named — and the file table without their records, before any byte; then
   * `docker cp <holder>:/channel -`, each chunk to the consumer `start` returns.
   */
  snapshot(
    channel: string,
    start: (taken: SnapshotPlan) => (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal: AbortSignal,
    /** A team space of the channel's (model-training-team R29), saved with its files; absent for the channel's own. */
    space?: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }>;
  /**
   * A checkpoint's listing of the space (docs/plans/archive/film-crew.md R34 item 1): a staging folder an earlier write-back
   * left retried once under the lock, then R32b's listing page by page, the lock taken for each page and released
   * between them, so nothing waits on a checkpoint for longer than one page. `signal` is the checkpoint's bound.
   */
  saveListing(
    channel: string,
    signal: AbortSignal,
    /** A team space of the channel's (model-training-team R29); absent for the channel's own. */
    space?: string,
  ): Promise<SaveListing | { readonly ok: false; readonly detail: string }>;
  /**
   * A checkpoint's copy of one file (R34 item 1): `docker cp <holder>:/channel/<rel> -` **without the space's lock**,
   * each chunk to `onChunk`. Safe because a file reaches the space only whole — a temp file renamed, a staged file
   * linked into place — or by an append, whose copy holds a version the file had; so a return, a plugin read or a
   * write-back never waits on a checkpoint.
   */
  copyForSave(
    channel: string,
    rel: string,
    onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal: AbortSignal,
    /** A team space of the channel's (model-training-team R29); absent for the channel's own. */
    space?: string,
  ): Promise<CopyOutcome>;
  /**
   * A command plugin call's read of the space (extension-modules R30): `docker cp <holder>:/channel/<rel> -` under the
   * channel's lock, each chunk to `onChunk` — the caller reads it with the tar reader's entry rules.
   */
  readForPlugin(
    channel: string,
    rel: string,
    onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal: AbortSignal,
    /** A private space of the channel's (model-training-team R29), read by the same rules; absent for the channel's own. */
    space?: string,
  ): Promise<CopyOutcome>;
  /**
   * A command plugin call's write-back into the space (R30, this plan's R11 and R13): under the channel's lock, the
   * space measured and refused `space_full` when `adds`, staged beside what it holds, would pass a bound, else the tar
   * staged into a folder of its own and moved into place. `signal` (the call's end) ends every step up to the move;
   * the move and the folder's removal are bounded by WRITE_BACK_FINISH_MS. A rejection is an end before the move, or
   * a tar that does not stage.
   */
  writeFromPlugin(
    channel: string,
    adds: { readonly entries: number; readonly bytes: number },
    archive: () => AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    /** A private space of the channel's (model-training-team R29), written by the same rules within its own bounds. */
    space?: string,
    /**
     * The root names the write's call read in that space (image-generation R40, the round-2 short review's low 11): an
     * eviction never takes their builds, so an edit's write-back keeps its source. None when absent.
     */
    keep?: readonly string[],
  ): Promise<WriteBackResult>;
  /** The daemon is stopping (R3a): refuse new uploads and returns, abort those in flight, cancel expiries, kill rollbacks. */
  stop(): void;
  /**
   * Removes one channel's space (docs/plans/archive/portal-demo-stop.md R2): its upload in flight killed and a new one refused
   * (503 `stopping`, "channel <name> is stopping"), as the daemon's stop does; then, under its lock, its unused uploads'
   * expiries cleared, its returned files forgotten, its holder container and its volume removed. A later launch on the channel
   * makes a new one. A channel with no space is refused: the caller checks `exists` first.
   */
  remove(channel: string): Promise<void>;
}

/** What ChannelFileSpaces is built with, at the daemon's one composition root (compose.ts). */
export interface ChannelFileSpacesProps {
  readonly runtime: ContainerRuntime;
  readonly logger: Logger;
  /** The home's id (8 hex): the volumes' label and names (R10). */
  readonly homeId: string;
  /** 8 hex characters drawn at each daemon start: a crashed run's volume is never reused (R10). */
  readonly runId: string;
  /** Random hex of `bytes` bytes: folders, upload and file ids, the space label. Injected so a test can draw a taken name. */
  readonly randomHex?: (bytes: number) => string;
  readonly clock: () => Date;
  /**
   * asha's own secrets no upload may hold (docs/plans/archive/portal.md R8b): today the running daemon's control credential
   * and, once made, this run's model-server key. Called once per upload, when it starts.
   */
  readonly ownSecrets: () => readonly OwnSecret[];
  /**
   * What a `usage` answer says of colima's data disk (docs/plans/archive/film-crew.md R32, decision 63). Absent — as
   * production composes it (`productionDependencies`, src/daemon/compose.ts) — the answer carries the listing's own
   * figures. Given, it is asked once a `usage`, after the listing and outside the space's lock, with the listing's
   * figures, and its answer is what the agent reads: the seam the agent suite's fx-k fills colima's disk through,
   * which no fixture command can fill without starving every other tenant (tests/agents/disk-reading-daemon.ts).
   */
  readonly diskReading?: DiskReading;
}

/** colima's data disk as a space's listing reads it (R32b): its free bytes and its size. */
export interface DiskFigures {
  readonly free: number;
  readonly volumeBytes: number;
}

/**
 * A disk reading (docs/plans/archive/film-crew.md decision 63): given the channel and the listing's figures, the figures a
 * `usage` answer carries. Its answer is checked — two safe integers, the size above 0 and the free bytes within it —
 * and one that is not fails the `usage` loudly, naming it.
 */
export type DiskReading = (request: { readonly channel: string } & DiskFigures) => Promise<DiskFigures>;

/** Why a disk reading's answer cannot stand (helper of `usage`): undefined when it is two figures a disk can have. */
function diskFiguresProblem(figures: DiskFigures): string | undefined {
  const { free, volumeBytes } = figures;
  if (!Number.isSafeInteger(free) || !Number.isSafeInteger(volumeBytes))
    return `free ${String(free)} and volumeBytes ${String(volumeBytes)} must be safe integers`;
  if (volumeBytes <= 0) return `volumeBytes ${String(volumeBytes)} must be above 0`;
  if (free < 0 || free > volumeBytes)
    return `free ${String(free)} must be from 0 to volumeBytes ${String(volumeBytes)}`;
  return undefined;
}

/** A channel's space in this daemon run. */
/** A team's space as its launch asks for it (model-training-team R29): its name and bounds. */
export interface PrivateSpaceSpec {
  readonly name: string;
  readonly bytes: number;
  readonly entries: number;
}

/**
 * A private space made on a channel (R29): its volume, its holder and its bounds, and its own write-back state — a
 * plugin call's read and write-back of it, a job's collect into it, are made by the rules the channel's space has
 * (R29), on this state and never on the channel's.
 */
interface PrivateSpace extends PrivateSpaceSpec {
  readonly volume: string;
  readonly holder: string;
  readonly state: Space;
}

/** What a volume's making has done so far (R10), for its failure's cleanup and log. */
interface VolumeProgress {
  made: 'nothing' | 'volume' | 'holder';
  step: string;
}

interface Space {
  readonly channel: string;
  readonly volume: string;
  readonly holder: string;
  /** The holder's image, by exact tag: every rollback runs it (R3a). */
  readonly image: string;
  readonly table: FileTableRecord[];
  /** Upload ids not yet named by a posted message, with their folder, files and expiry. */
  readonly unused: Map<string, Upload>;
  /**
   * The folders a persisted snapshot leaves out (R15): every upload's of this run no posted message named — failed,
   * rolled back or not — and every plugin write-back's staging folder until its removal succeeds.
   */
  readonly unusedFolders: Set<string>;
  /**
   * The staging folders of this run's plugin write-backs whose removal failed (the cleanup review's R1-DESIGN-011),
   * each with whether its move into place began (`moved`: its files may have second names in place, which docker's
   * copy of the space gives as hard links). Each is retried under the lock before the channel's next write-back, its
   * next read of the whole space and its next snapshot.
   */
  readonly unremoved: Map<string, 'staged' | 'moved'>;
  /** Returned files (R12a), oldest first, at most the bounds' `returned`. */
  readonly returned: ReturnedRecord[];
  /** Whether a message's file went into it, or an agent's was returned from it, in this run (see {@link FileSpaces.handedOn}). */
  handedOn: boolean;
  /** What the space may hold (docs/plans/archive/film-crew.md R32): the defaults until a `size` call raises them. */
  bounds: ChannelBounds;
  /** Aborted by the space's removal (portal-demo-stop R2): its upload in flight is killed, as the daemon's stop kills one. */
  readonly closing: AbortController;
}

interface Upload {
  readonly id: string;
  readonly folder: string;
  readonly attachments: readonly Attachment[];
  readonly user: string;
  timer: NodeJS.Timeout | undefined;
  claimed: boolean;
}

/** buildUploadArchive's own failure, read from `box.failure` by uploadLocked once the archive is fully consumed. */
export interface UploadFailure {
  readonly reason: 'body_short' | 'body_long' | 'body_stalled' | 'sha256_mismatch' | 'holds_asha_secret';
  readonly detail: string;
  readonly name?: string;
}

/**
 * One listed entry counted into a measurement (helper of `measure`): its kind kept by name, and a regular file at the
 * root kept with its size and mtime (image-generation R40). Its bytes: a regular file's size, else 0.
 */
function tally(
  entry: ListedEntry,
  kinds: Map<string, ListedKind>,
  rootFiles: Map<string, { readonly size: number; readonly mtimeMs: number }>,
): number {
  kinds.set(entry.name, entry.kind);
  if (entry.kind !== 'file') return 0;
  if (!entry.name.includes('/')) rootFiles.set(entry.name, { size: entry.size, mtimeMs: entry.mtimeMs });
  return entry.size;
}

/**
 * A root file's stem (image-generation R40): its name before its first `.` or `-` — `b12` of `b12.png`,
 * `b12-preview.png` and `b12.json`, `b12e` of `b12e.png`; a name that begins with either (`.asha-….tmp`, `-x`) has
 * none and is never evicted. Tester: https://regex101.com/?regex=%5E%5B%5E.-%5D%2B&testString=b12-preview.png%0A.hidden
 */
const STEM = /^[^.-]+/;

/**
 * A run of digits, captured so `split` keeps it: `b10e` splits to `b`, `10`, `e`; `png` holds none.
 * Tester: https://regex101.com/?regex=(%5Cd%2B)&testString=b10e%0Apng
 */
const DIGIT_RUN = /(\d+)/;
/** A digit run's leading zeros: `007` matches `00`; `70` matches nothing. Tester: https://regex101.com/?regex=%5E0%2B&testString=007%0A70 */
const LEADING_ZEROS = /^0+/;

/**
 * Stems in build order (image-generation R40; the round-2 short review's low 6): each run of digits compared by its
 * value, so `b9` comes before `b10`, every other run by code unit; equal values (`b07`, `b7`) by code unit. A
 * write-back's mtime is a whole second, and a restore keeps only that second, so two builds of one second are
 * ordinary.
 */
function byBuildOrder(a: string, b: string): number {
  const x = a.split(DIGIT_RUN);
  const y = b.split(DIGIT_RUN);
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    const p = present(x[i], `run ${String(i)} of ${a}`);
    const q = present(y[i], `run ${String(i)} of ${b}`);
    if (p === q) continue;
    // split with one capturing group puts the digit runs at the odd places.
    if (i % 2 === 0) return byCodeUnit(p, q);
    const [s, t] = [p.replace(LEADING_ZEROS, ''), q.replace(LEADING_ZEROS, '')];
    return s.length === t.length && s !== t ? byCodeUnit(s, t) : s.length - t.length || byCodeUnit(p, q);
  }
  return x.length - y.length;
}

/** No eviction: nothing to remove. */
const NO_EVICTION: Eviction = { names: [], bytes: 0 };

/** readOut's rule when docker finds no file at the returned file's place (R12). */
const NO_SUCH_FILE = 'no such file in the space';

/** What an eviction removes: the root's names, in code-unit order, and their bytes together. */
interface Eviction {
  readonly names: readonly string[];
  readonly bytes: number;
}

/**
 * What an eviction removes (image-generation R40): the root's regular files grouped by stem, each group as old as its
 * newest file's mtime, the oldest group first (equal ages in build order, {@link byBuildOrder}), taken whole until
 * removing them brings `over` — what the space would hold past its entries and bytes — to nothing or below on both. A
 * group whose stem is in `keep` — the build a write-back's call read, an edit's source (low 11) — is never taken.
 * Undefined when nothing is over, or when every group would not be enough: nothing is evicted then.
 */
function evictionPlan(
  rootFiles: ReadonlyMap<string, { readonly size: number; readonly mtimeMs: number }>,
  over: { readonly entries: number; readonly bytes: number },
  keep: ReadonlySet<string>,
): Eviction | undefined {
  if (over.entries <= 0 && over.bytes <= 0) return undefined;
  const groups = new Map<string, { names: string[]; bytes: number; newest: number }>();
  for (const [name, file] of rootFiles) {
    const stem = STEM.exec(name)?.[0];
    if (stem === undefined || keep.has(stem)) continue;
    const group = groups.get(stem) ?? { names: [], bytes: 0, newest: -Infinity };
    group.names.push(name);
    group.bytes += file.size;
    group.newest = Math.max(group.newest, file.mtimeMs);
    groups.set(stem, group);
  }
  const oldestFirst = [...groups].sort(([a, x], [b, y]) => x.newest - y.newest || byBuildOrder(a, b));
  const names: string[] = [];
  let bytes = 0;
  for (const [, group] of oldestFirst) {
    names.push(...group.names);
    bytes += group.bytes;
    if (names.length >= over.entries && bytes >= over.bytes) return { names: names.toSorted(byCodeUnit), bytes };
  }
  return undefined;
}

/**
 * A space's returned files as a save keeps them (R32a, R34; R15 as amended 2026-12-06), without any in a folder the
 * save leaves out (an unused upload's: none is returned, so none is dropped in practice).
 */
function savedReturnedOf(space: Space, out: ReadonlySet<string>): SavedReturnedFile[] {
  return space.returned
    .filter((r) => r.source.folder === undefined || !out.has(r.source.folder))
    .map((r) => ({
      id: r.id,
      name: r.name,
      size: r.size,
      sha256: r.sha256,
      conversation: r.conversation,
      ...(r.source.folder === undefined ? {} : { folder: r.source.folder }),
    }));
}

/** Where a returned file lies: top level, or an attachment in its upload's folder (R12). */
type ReturnSource = { readonly name: string; readonly folder?: string };

interface ReturnedRecord extends ReturnedFile {
  readonly channel: string;
  readonly conversation: string;
  readonly source: ReturnSource;
}

/**
 * `s` with every trailing NUL or space character removed (rootOwner's tar header fields are fixed-width, padded
 * with one or the other). A loop, not a `/[\0 ]+$/` regex (sonarjs/super-linear-regex): the regex is anchored and
 * only one character class deep, so it never actually backtracks super-linearly, but the loop removes the finding
 * without relying on that argument.
 */
function trimTrailingPad(s: string): string {
  let end = s.length;
  while (end > 0 && (s[end - 1] === '\0' || s[end - 1] === ' ')) end -= 1;
  return s.slice(0, end);
}

/** One entry of a plugin's write-back as {@link stagedArchive} staged it: its name below the space's `channel/`, its
 * kind, and its mtime, which its move into place keeps. */
interface StagedEntry {
  readonly rest: string;
  readonly kind: 'directory' | 'file';
  readonly mtime: number;
}

/**
 * `archive` — a plugin call's write tar, every name under `channel/` (plugins.ts's finishSpaceWrite) — with each entry
 * re-rooted into the staging folder: `channel/<rest>` written as `channel/<folder>/<rest>`, so `docker cp` puts the
 * command's write inside its own folder and the space's held names are untouched however the copy ends (agent-files
 * R3a's all-or-nothing write-back; the s2 review's R1-DESIGN-003). The tar is read by TarParser — the ustar prefix and
 * pax records applied, whatever the chunking — and each header written again by tarEntryHeader, which holds any name
 * (a ustar prefix, or a pax record), as finishSpaceWrite wrote it: owner 1000, folders 0755, files 0644, its size and
 * mtime kept; the data passes through untouched. Each entry is recorded in `staged` as it passes, for the move. The
 * folder itself is not in the tar: docker makes it, owned 0:0 (probe evals/probes/plugin-write-back-2026-10-22), so no
 * agent can write into it. A name not under `channel/`, an entry that is not a folder or a regular file, or a tar that
 * does not read — impossible from the copy-out the write rules passed — fails loudly.
 */
async function* stagedArchive(
  folder: string,
  archive: AsyncIterable<Uint8Array>,
  staged: StagedEntry[],
): AsyncIterable<Uint8Array> {
  const writer = new StagingWriter(folder, staged);
  const parser = new TarParser(writer);
  const refused = (failure: TarFormatFailure): Error =>
    new Error(`the write-back tar does not stage: ${failure.entry}: ${failure.detail}`);
  for await (const chunk of archive) {
    const failure = await parser.push(chunk);
    if (failure !== undefined) throw refused(failure);
    yield writer.take();
  }
  const end = parser.finish();
  if (end !== undefined) throw refused(end);
  yield writer.take();
}

/**
 * uploadLocked's own tar builder, pulled out of that method as its own function to keep its complexity down: the
 * folder, then each file, verified as its bytes pass; on a failure its input ends where it is, with no end blocks,
 * and docker cp's exit is awaited whatever its status (P8 B1, B2). Each file's bytes are scanned for asha's own
 * secrets before any byte of a chunk passes on (R8b). `box.failure` is set on a failure, for the caller to read
 * once this generator's consumer (docker cp) is done with it — a generator's return value is not otherwise visible
 * to a `for await` consumer, which is all `copyIn` gives this one.
 */
async function* buildUploadArchive(props: {
  readonly folder: string;
  readonly mtime: number;
  readonly files: readonly UploadManifestEntry[];
  readonly names: readonly string[];
  readonly body: BodyReader;
  readonly scan: SecretScan;
  readonly box: { failure: UploadFailure | undefined };
}): AsyncIterable<Uint8Array> {
  const { folder, mtime, files, names, body, scan, box } = props;
  yield tarEntryHeader(`channel/${folder}`, 'directory', 0, mtime);
  for (const [i, file] of files.entries()) {
    const name = present(names[i], `names[${String(i)}]`);
    yield tarEntryHeader(`channel/${folder}/${name}`, 'file', file.size, mtime);
    // The search starts afresh for each file.
    for await (const chunk of readUploadFile(file, body, scan.file(), box)) yield chunk;
    if (box.failure !== undefined) return;
    if (padOf(file.size) > 0) yield Buffer.alloc(padOf(file.size));
  }
  const extra = await body.take(1);
  if (extra === 'stalled') {
    box.failure = { reason: 'body_stalled', detail: `no body bytes for ${String(UPLOAD_STALL_MS)} ms` };
    return;
  }
  if (extra !== 'end') {
    box.failure = { reason: 'body_long', detail: 'the body holds more bytes than its manifest names' };
    return;
  }
  yield Buffer.alloc(1024);
}

/**
 * buildUploadArchive's read of one file's bytes, pulled out as its own function to keep that function's complexity
 * down: verified against its sha256 and scanned for asha's own secrets (R8b) as they pass. Sets `box.failure` and
 * stops yielding, without the trailing padding, on any problem — its caller checks `box.failure` once this ends.
 */
export async function* readUploadFile(
  file: UploadManifestEntry,
  body: BodyReader,
  scanning: ReturnType<SecretScan['file']>,
  box: { failure: UploadFailure | undefined },
): AsyncIterable<Uint8Array> {
  const hash = createHash('sha256');
  for (let left = file.size; left > 0;) {
    const chunk = await body.take(left);
    if (chunk === 'end') {
      const why = body.failure === undefined ? '' : ` (${body.failure})`;
      box.failure = { reason: 'body_short', detail: `the body ended inside ${file.name}${why}`, name: file.name };
      return;
    }
    if (chunk === 'stalled') {
      box.failure = {
        reason: 'body_stalled',
        detail: `no body bytes for ${String(UPLOAD_STALL_MS)} ms`,
        name: file.name,
      };
      return;
    }
    hash.update(chunk);
    left -= chunk.byteLength;
    const passed = scanning.push(chunk);
    if (typeof passed === 'string') {
      box.failure = { reason: 'holds_asha_secret', detail: `${file.name} holds asha's ${passed}`, name: file.name };
      return;
    }
    if (passed.byteLength > 0) yield passed;
  }
  if (hash.digest('hex') !== file.sha256) {
    box.failure = {
      reason: 'sha256_mismatch',
      detail: `${file.name}'s bytes do not have the sha256 its manifest names`,
      name: file.name,
    };
    return;
  }
  const rest = scanning.end();
  if (rest.byteLength > 0) yield rest;
}

/**
 * The channel file spaces of one daemon run (agent-files R10): each channel's volume and holder, its file table,
 * unused uploads and returned files, every operation on a space serialised by that channel's lock (lock.ts), and the
 * daemon's stop, which refuses new work and ends what is in flight.
 */
export class ChannelFileSpaces implements FileSpaces {
  private readonly spaces = new Map<string, Space>();
  private readonly creating = new Map<string, Promise<Space>>();
  /** Each channel's private spaces (model-training-team R29), by `<channel>/<name>`, and those being made. */
  private readonly privates = new Map<string, PrivateSpace>();
  private readonly creatingPrivate = new Map<string, Promise<PrivateSpace>>();
  private readonly locks = new Map<string, ChannelLock>();
  /** Returned files by id, across channels, for the download route. */
  private readonly returnedById = new Map<string, ReturnedRecord>();
  /** Aborted at the daemon's stop: every upload, return, expiry and rollback in flight ends (R3a). */
  private readonly stopping = new AbortController();
  private readonly random: (bytes: number) => string;
  /** The channels under an allowance (film-crew R32a): their returned files and file-table records are never dropped. */
  private readonly allowed = new Set<string>();
  /** The channels whose space is being removed now: a launch meanwhile makes its own, behind the removal at the lock. */
  private readonly removing = new Set<string>();
  /** The channels whose team evicts its oldest files to make room (image-generation R40). */
  private readonly evicting = new Set<string>();
  /** The returned files whose root file an eviction is removing now: a download that finds one gone answers unknown. */
  private readonly evictingIds = new Set<string>();

  constructor(private readonly props: ChannelFileSpacesProps) {
    if (!/^[0-9a-f]{8}$/.test(props.homeId))
      throw new Error(`homeId must be 8 hex characters, not ${JSON.stringify(props.homeId)}`);
    if (!/^[0-9a-f]{8}$/.test(props.runId))
      throw new Error(`runId must be 8 hex characters, not ${JSON.stringify(props.runId)}`);
    this.random = props.randomHex ?? ((bytes) => randomBytes(bytes).toString('hex'));
  }

  exists(channel: string): boolean {
    return this.spaces.has(channel);
  }

  handedOn(channel: string): boolean {
    return this.spaces.get(channel)?.handedOn === true;
  }

  volumeOf(channel: string): string | undefined {
    return this.spaces.get(channel)?.volume;
  }

  /**
   * Why a call that waited for the space's lock finds no space: it was removed meanwhile. Docker makes a volume a
   * container names and does not find, empty, so what such a call read, a save among them, would be that empty one.
   */
  private removedWhy(space: Space): string | undefined {
    const here =
      this.spaces.get(space.channel) === space || [...this.privates.values()].some((each) => each.state === space);
    return here ? undefined : `the space of channel ${space.channel} was removed`;
  }

  private lockOf(channel: string): ChannelLock {
    let lock = this.locks.get(channel);
    if (lock === undefined) {
      lock = new ChannelLock();
      this.locks.set(channel, lock);
    }
    return lock;
  }

  // ------------------------------------------------------------------ creation (R10)

  async ensure(channel: string, image: string, fill?: SpaceFill): Promise<string> {
    if (!NAME_PATTERN.test(channel)) throw new Error(`ensure: ${JSON.stringify(channel)} is not a channel name`);
    const existing = this.removing.has(channel) ? undefined : this.spaces.get(channel);
    let creation = this.creating.get(channel);
    if (existing === undefined && creation === undefined) {
      creation = this.create(channel, image, fill).finally(() => this.creating.delete(channel));
      this.creating.set(channel, creation);
      return (await creation).volume;
    }
    const volume = existing?.volume ?? (await present(creation, 'creation')).volume;
    // A fill for a space another call made — already, or while this one waited — is never dropped: into it when it is
    // empty, else refused (R15; completion review, finding 2: dropped, the next checkpoint lost the saved files).
    if (fill !== undefined && !(await this.fillIfEmpty(channel, fill))) throw new SpaceHoldsFiles(channel);
    return volume;
  }

  /** R10's four steps under the lock; any failure removes what was made, logs files.space_create_failed and throws. */
  private async create(channel: string, image: string, fill: SpaceFill | undefined): Promise<Space> {
    const { logger, homeId, runId } = this.props;
    const volume = `asha-${homeId}-${runId}-${channel}`;
    const holder = `${volume}-files`;
    const label = this.random(16);
    const labels = { 'asha.home': homeId, 'asha.space': label };
    const lock = await this.lockOf(channel).acquire(SPACE_LOCK_WAIT_MS, this.stopping.signal);
    if (!lock.ok)
      return this.createFailed(new FileSpaceUnavailable(channel, 'lock', lockRefusal(lock.why, SPACE_LOCK_WAIT_MS)), {
        channel,
        volume,
        holder,
        made: 'nothing',
        step: 'lock',
      });
    const progress: VolumeProgress = { made: 'nothing', step: 'volume' };
    try {
      await this.makeVolume({ channel, volume, holder, image, labels, fill }, progress);
      const space: Space = {
        channel,
        volume,
        holder,
        image,
        table: [...(fill?.table ?? [])],
        unused: new Map(),
        unusedFolders: new Set(),
        unremoved: new Map(),
        returned: [],
        handedOn: false,
        bounds: fill?.bounds ?? DEFAULT_CHANNEL_BOUNDS,
        closing: new AbortController(),
      };
      this.restoreReturned(space, fill?.returned ?? []);
      const removing = await this.removeDeleted(space, fill?.deleted ?? [], this.stopping.signal);
      if (removing !== undefined) throw new FileSpaceUnavailable(channel, 'fill', removing);
      this.spaces.set(channel, space);
      logger.info('files.space_created', { channel, volume });
      return space;
    } catch (error) {
      return await this.createFailed(error, { channel, volume, holder, ...progress });
    } finally {
      lock.release();
    }
  }

  /**
   * R10's steps 1 to 4, for a channel's space and a private one alike: the volume and its label read back, the holder,
   * the root (or `fill`) and its owner read back. `progress` says what was made and which step ran, for the caller's
   * catch.
   */
  private async makeVolume(
    props: {
      readonly channel: string;
      readonly volume: string;
      readonly holder: string;
      readonly image: string;
      readonly labels: Readonly<Record<string, string>>;
      readonly fill: SpaceFill | undefined;
    },
    progress: VolumeProgress,
  ): Promise<void> {
    const { runtime } = this.props;
    const { channel, volume, holder, image, labels, fill } = props;
    await runtime.createVolume(volume, labels);
    // A create of a taken name succeeds and keeps the old labels (probe P5 (b)): only a label this creation drew proves it made the volume.
    progress.step = 'volume_taken';
    const read = await runtime.volumeLabel(volume, 'asha.space');
    if (read !== labels['asha.space'])
      throw new FileSpaceUnavailable(
        channel,
        'volume_taken',
        `volume ${volume} already existed (its asha.space label is not the one this creation drew); it is left for the reclaim`,
      );
    progress.made = 'volume';
    progress.step = 'holder';
    await runtime.createHolder({ name: holder, image, volume, labels });
    progress.made = 'holder';
    progress.step = fill === undefined ? 'root' : 'fill';
    const failed = await this.copyArchives(
      holder,
      fill ?? { archive: () => rootArchive(this.props.clock()) },
      this.stopping.signal,
    );
    if (failed !== undefined) throw new FileSpaceUnavailable(channel, progress.step, failed);
    progress.step = 'owner';
    const owner = await this.rootOwner(holder);
    const wantOwner = `${String(STATE_OWNER.uid)}:${String(STATE_OWNER.gid)}`;
    if (owner !== wantOwner)
      throw new FileSpaceUnavailable(
        channel,
        'owner',
        `the space's root is owned ${owner}, not ${wantOwner}: no agent could write it`,
      );
  }

  /**
   * A team's space private to some of its members (docs/plans/archive/model-training-team.md R29): one more volume of the
   * channel, `<channel volume>.<name>`, labelled with the home and the channel, made as the channel's space is (R10)
   * under the channel's lock, and removed with it. The channel's own space is made first. Concurrent calls for one
   * space share one creation; a later call makes nothing more. Answers the volume.
   */
  async ensurePrivate(channel: string, space: PrivateSpaceSpec, image: string, fill?: SpaceFill): Promise<string> {
    if (!SPACE_NAME.test(space.name))
      throw new Error(`ensurePrivate: ${JSON.stringify(space.name)} is not a space name`);
    const own = this.spaces.get(channel);
    if (own === undefined)
      throw new Error(`ensurePrivate: channel ${channel} has no space: its own space is made first`);
    const key = `${channel}/${space.name}`;
    const made = this.privates.get(key);
    let creation = this.creatingPrivate.get(key);
    if (made === undefined && creation === undefined) {
      creation = this.createPrivate(channel, own.volume, space, image, fill).finally(() =>
        this.creatingPrivate.delete(key),
      );
      this.creatingPrivate.set(key, creation);
      return (await creation).volume;
    }
    const volume = made?.volume ?? (await present(creation, 'creation')).volume;
    // A fill for a space another call made is never dropped, as the channel's own (R15): into it when empty, else refused.
    if (fill !== undefined && !(await this.fillIfEmpty(channel, fill, space.name))) throw new SpaceHoldsFiles(channel);
    return volume;
  }

  privateExists(channel: string, space: string): boolean {
    return this.privates.has(`${channel}/${space}`);
  }

  /** The bounds of a private space made on `channel` (R29); undefined when none of that name is. */
  privateBounds(channel: string, name: string): { readonly bytes: number; readonly entries: number } | undefined {
    const made = this.privates.get(`${channel}/${name}`);
    return made === undefined ? undefined : { bytes: made.bytes, entries: made.entries };
  }

  private async createPrivate(
    channel: string,
    channelVolume: string,
    space: PrivateSpaceSpec,
    image: string,
    fill: SpaceFill | undefined,
  ): Promise<PrivateSpace> {
    const volume = `${channelVolume}.${space.name}`;
    const holder = `${volume}-files`;
    const labels = { 'asha.home': this.props.homeId, 'asha.space': this.random(16), 'asha.channel': channel };
    const names = { channel, space: space.name, volume, holder };
    const lock = await this.lockOf(channel).acquire(SPACE_LOCK_WAIT_MS, this.stopping.signal);
    if (!lock.ok)
      return this.createFailed(new FileSpaceUnavailable(channel, 'lock', lockRefusal(lock.why, SPACE_LOCK_WAIT_MS)), {
        ...names,
        made: 'nothing',
        step: 'lock',
      });
    const progress: VolumeProgress = { made: 'nothing', step: 'volume' };
    try {
      // Its saved files, when given, are its first content (R29, as R15 fills the channel's). Its bounds stay team.json's:
      // a saved index's are the space's own as they were, and team.json is what the space may hold now.
      await this.makeVolume({ channel, volume, holder, image, labels, fill }, progress);
      const made: PrivateSpace = {
        name: space.name,
        volume,
        holder,
        bytes: space.bytes,
        entries: space.entries,
        state: {
          channel,
          volume,
          holder,
          image,
          table: [],
          unused: new Map(),
          unusedFolders: new Set(),
          unremoved: new Map(),
          returned: [],
          handedOn: false,
          bounds: { ...DEFAULT_CHANNEL_BOUNDS, bytes: space.bytes, entries: space.entries },
          closing: new AbortController(),
        },
      };
      this.privates.set(`${channel}/${space.name}`, made);
      this.props.logger.info('files.space_created', { channel, space: space.name, volume });
      return made;
    } catch (error) {
      return await this.createFailed(error, { ...names, ...progress });
    } finally {
      lock.release();
    }
  }

  /**
   * create()'s catch, pulled out to keep that method's complexity down: what create() made is removed (a volume it
   * did not make — volume_taken — is left for the reclaim), the failure logged, and re-thrown as a
   * FileSpaceUnavailable (or rethrown as-is, already one). Always throws.
   */
  private async createFailed(
    error: unknown,
    props: {
      readonly channel: string;
      /** A private space's name (model-training-team R29); absent for the channel's own. */
      readonly space?: string;
      readonly volume: string;
      readonly holder: string;
      readonly made: 'nothing' | 'volume' | 'holder';
      readonly step: string;
    },
  ): Promise<never> {
    const { runtime, logger } = this.props;
    const { channel, space, volume, holder, made, step } = props;
    const cleanup: string[] = [];
    if (made === 'holder')
      await runtime.removeContainer(holder).catch((e: unknown) => cleanup.push(`holder: ${(e as Error).message}`));
    if (made !== 'nothing')
      await runtime.removeVolume(volume).catch((e: unknown) => cleanup.push(`volume: ${(e as Error).message}`));
    logger.error('files.space_create_failed', {
      channel,
      ...(space === undefined ? {} : { space }),
      volume,
      step: error instanceof FileSpaceUnavailable ? error.step : step,
      error,
      cleanup,
    });
    if (error instanceof FileSpaceUnavailable) throw error;
    throw new FileSpaceUnavailable(channel, step, (error as Error).message, { cause: error });
  }

  /** R10 step 4: the root's owner, read from the first entry of a snapshot. */
  private async rootOwner(holder: string): Promise<string> {
    let header: Buffer = Buffer.alloc(0);
    const copied = await this.props.runtime.copyOut(holder, '/channel', (chunk) => {
      header = Buffer.concat([header, chunk]);
      return Promise.resolve(header.length >= 512 ? 'stop' : 'more');
    });
    if (!copied.ok) throw new Error(`reading the root back failed: ${copied.detail}`);
    if (header.length < 512) throw new Error('reading the root back gave no tar header');
    const octal = (o: number, l: number): number =>
      parseInt(trimTrailingPad(header.subarray(o, o + l).toString('latin1')).trim() || '0', 8);
    return `${String(octal(108, 8))}:${String(octal(116, 8))}`;
  }

  // ------------------------------------------------------------------ measurement (R11)

  async usage(channel: string): Promise<SpaceResponse> {
    const space = this.require(channel);
    const lock = await this.lockOf(channel).acquire(SPACE_USAGE_LOCK_WAIT_MS, this.stopping.signal);
    if (!lock.ok) throw new SpaceBusy(channel, SPACE_USAGE_LOCK_WAIT_MS);
    let listed: SpaceResponse;
    try {
      const removed = this.removedWhy(space);
      if (removed !== undefined) throw new Error(removed);
      const measured = await this.measure(space, this.stopping.signal);
      if (!measured.ok) throw new Error(`measuring the space of channel ${channel} failed: ${measured.detail}`);
      listed = {
        bytes: measured.bytes,
        entries: measured.entries,
        free: measured.free,
        volumeBytes: measured.volumeBytes,
      };
    } finally {
      lock.release();
    }
    const reading = this.props.diskReading;
    if (reading === undefined) return listed;
    return this.readDisk(channel, listed, reading);
  }

  /**
   * A `usage` answer with the disk reading's figures (decision 63; helper of {@link usage}): checked, and logged
   * `files.disk_reading` at info with the listing's figures and the ones reported, at every read, so a run that went
   * through the seam says so in the daemon log; a reading that cannot stand throws, naming it.
   */
  private async readDisk(channel: string, listed: SpaceResponse, reading: DiskReading): Promise<SpaceResponse> {
    const reported = await reading({ channel, free: listed.free, volumeBytes: listed.volumeBytes });
    const problem = diskFiguresProblem(reported);
    if (problem !== undefined) throw new Error(`the disk reading for channel ${channel} cannot stand: ${problem}`);
    this.props.logger.info('files.disk_reading', {
      channel,
      bytes: listed.bytes,
      entries: listed.entries,
      listed: { free: listed.free, volumeBytes: listed.volumeBytes },
      reported: { free: reported.free, volumeBytes: reported.volumeBytes },
    });
    return { ...listed, free: reported.free, volumeBytes: reported.volumeBytes };
  }

  // ------------------------------------------------------------------ bounds (docs/plans/archive/film-crew.md R32)

  boundsOf(channel: string, space?: string): ChannelBounds {
    if (space === undefined) return this.spaces.get(channel)?.bounds ?? DEFAULT_CHANNEL_BOUNDS;
    const made = this.privates.get(`${channel}/${space}`);
    if (made === undefined) throw new SpaceNotMade(channel, space);
    return made.state.bounds;
  }

  recordsHeld(channel: string): number {
    const space = this.require(channel);
    return Math.max(space.returned.length, space.table.length);
  }

  allow(channel: string): void {
    this.allowed.add(channel);
  }

  disallow(channel: string): void {
    this.allowed.delete(channel);
  }

  evictOldest(channel: string): void {
    this.evicting.add(channel);
  }

  /**
   * What a write of `adds` beside what `measured` found must evict first (image-generation R40; helper of uploadLocked
   * and writeLocked, under the lock): nothing ({@link NO_EVICTION}) when the channel's team does not evict, when the space is one of its
   * team spaces — only the channel's own space evicts (the round-2 short review's low 2) — when `adds` fits already, or
   * when evicting every build would not make it fit: the caller then refuses as before, and nothing is removed for
   * nothing. `keep` names the root files the write's call read, whose builds are never taken (low 11). Only planned
   * here: the files are removed by {@link evict} once the write has been copied in whole (low 3).
   */
  private evictionFor(
    space: Space,
    measured: Measured,
    adds: { readonly entries: number; readonly bytes: number },
    keep: readonly string[],
  ): Eviction {
    if (!this.evicting.has(space.channel) || this.spaces.get(space.channel) !== space) return NO_EVICTION;
    const over = {
      entries: measured.entries + adds.entries - space.bounds.entries,
      bytes: measured.bytes + adds.bytes - space.bounds.bytes,
    };
    const stems = keep.flatMap((name) => STEM.exec(name)?.[0] ?? []);
    return evictionPlan(measured.rootFiles, over, new Set(stems)) ?? NO_EVICTION;
  }

  /**
   * Removes an eviction's files (image-generation R40), once the write that needs the room has been copied in whole: one
   * root `rm -f` (ContainerRuntime.removeFiles), the returned files of them dropped — never an upload's attachment,
   * which is in a folder; a file-table record always names one, so none is dropped — and `files.evicted` logged.
   * Undefined once removed, or when there is nothing to remove. A removal that fails, or whose client fails, answers why, logged `files.evict_failed`: the
   * space is listed again and the returned files of whichever of the names are gone all the same are dropped, the rest
   * kept (low 5). While the removal runs, a download of a file being evicted that finds it gone answers unknown (low 4).
   */
  private async evict(space: Space, plan: Eviction, end: AbortSignal): Promise<string | undefined> {
    if (plan.names.length === 0) return undefined;
    const { logger, runtime } = this.props;
    const names = new Set(plan.names);
    const ids = space.returned
      .filter((r) => r.source.folder === undefined && names.has(r.source.name))
      .map((r) => r.id);
    for (const id of ids) this.evictingIds.add(id);
    try {
      let why: string | undefined;
      try {
        const outcome = await runtime.removeFiles({ volume: space.volume, image: space.image, names: plan.names }, end);
        if (outcome.kind === 'timeout') why = 'timed out';
        else if (outcome.code !== 0) why = `exit ${String(outcome.code)}: ${outcome.stderr}`;
      } catch (error) {
        why = messageOf(error);
      }
      if (why === undefined) {
        const returned = this.dropReturned(space, names);
        logger.info('files.evicted', { channel: space.channel, names: plan.names, bytes: plan.bytes, returned });
        return undefined;
      }
      const detail = `evicting ${String(plan.names.length)} files failed: ${why}`;
      const removed = await this.goneOf(space, plan.names, end);
      const returned = this.dropReturned(space, new Set(removed));
      logger.error('files.evict_failed', {
        channel: space.channel,
        names: plan.names,
        removed,
        returned,
        error: new Error(detail),
      });
      return detail;
    } finally {
      for (const id of ids) this.evictingIds.delete(id);
    }
  }

  /** Drops the returned files of root files `names` (helper of {@link evict}): their ids, in the order returned. */
  private dropReturned(space: Space, names: ReadonlySet<string>): string[] {
    const dropped = space.returned.filter((r) => r.source.folder === undefined && names.has(r.source.name));
    for (const record of dropped) this.returnedById.delete(record.id);
    space.returned.splice(0, space.returned.length, ...space.returned.filter((r) => !dropped.includes(r)));
    return dropped.map((r) => r.id);
  }

  /**
   * Which of `names` a removal that failed removed all the same (helper of {@link evict}): those the space, listed
   * again, no longer holds. None when that listing fails too or `end` ends it: every record is kept then, and a
   * download of a file that is gone answers as R12a's does.
   */
  private async goneOf(space: Space, names: readonly string[], end: AbortSignal): Promise<string[]> {
    let listed;
    try {
      listed = await this.measure(space, end);
    } catch (error) {
      this.props.logger.error('files.evict_failed', {
        channel: space.channel,
        step: 'list',
        error: error instanceof Error ? error : new Error(messageOf(error)),
      });
      return [];
    }
    if (!listed.ok) {
      this.props.logger.error('files.evict_failed', {
        channel: space.channel,
        step: 'list',
        error: new Error(listed.detail),
      });
      return [];
    }
    return names.filter((name) => !listed.rootFiles.has(name));
  }

  /**
   * Why `adding` more records would take a channel under an allowance past its `returned` figure (R32a), or undefined:
   * when it has none, or they fit. `held` is what it keeps of that kind now.
   */
  private recordsFull(space: Space, what: string, held: number, adding: number): string | undefined {
    if (!this.allowed.has(space.channel) || held + adding <= space.bounds.returned) return undefined;
    return `channel ${space.channel} keeps ${String(held)} ${what} of the ${String(space.bounds.returned)} its allowance gives, and none is dropped: ${String(adding)} more would pass it`;
  }

  raise(channel: string, figures: Omit<SizedFigures, 'posts'>): ChannelBounds {
    const space = this.require(channel);
    const now = space.bounds;
    const fileBytes = Math.max(now.fileBytes, figures.fileBytes);
    space.bounds = {
      bytes: Math.max(now.bytes, figures.bytes),
      entries: Math.max(now.entries, figures.entries),
      returned: Math.max(now.returned, figures.returned),
      fileBytes,
      returnMs: Math.max(now.returnMs, returnMsFor(fileBytes)),
    };
    return space.bounds;
  }

  /**
   * The space measured by listing it, page by page, never by copying it (docs/plans/archive/film-crew.md R32b): every entry
   * below the root — any kind, counted, never refused, one whose name is not UTF-8 included — its regular files'
   * bytes, the top-level names, each named entry's kind by its name below the root, and the free bytes and size of the
   * disk the space is on (colima's one data disk, which every space and image shares: a figure for a threshold at the
   * moment it is read, never the space's own share). Each page is one root one-shot of the holder's image under
   * DOCKER_TIMEOUT_MS. An entry that went while a walk read the space is skipped and counted, and the listing stands:
   * it measures a space that is being written. Anything else that goes wrong fails the measure, as it always did.
   */
  private async measure(space: Space, signal?: AbortSignal): Promise<Measured | { ok: false; detail: string }> {
    const kinds = new Map<string, ListedKind>();
    const rootFiles = new Map<string, { readonly size: number; readonly mtimeMs: number }>();
    const sum = { bytes: 0, vanished: 0 };
    let after = '';
    for (let pages = 1; pages <= MAX_LISTING_PAGES; pages += 1) {
      const page = await this.listPage(space, after, signal);
      if ('detail' in page) return { ok: false, detail: page.detail };
      for (const entry of page.entries) sum.bytes += tally(entry, kinds, rootFiles);
      sum.vanished += page.vanished;
      if (!page.more) return this.measured(space, { kinds, rootFiles }, sum, page);
      const last = page.entries.at(-1);
      if (last === undefined) return { ok: false, detail: 'a page of the listing said more follow and listed nothing' };
      after = last.name;
    }
    return { ok: false, detail: `the listing did not end within ${String(MAX_LISTING_PAGES)} pages` };
  }

  /**
   * A listing's sum at its last page (helper of {@link measure}): what vanished and what has no UTF-8 name logged, the
   * unnamed entries and their bytes — the last walk's figures, of the whole space — counted with the named ones.
   */
  private measured(
    space: Space,
    { kinds, rootFiles }: Pick<Measured, 'kinds' | 'rootFiles'>,
    sum: { readonly bytes: number; readonly vanished: number },
    last: ListingPage,
  ): Measured {
    if (sum.vanished > 0)
      this.props.logger.info('files.listing_vanished', { channel: space.channel, count: sum.vanished });
    // A name that is not UTF-8 cannot be named in a page or an index: counted, with its regular files' bytes.
    if (last.unnamed > 0)
      this.props.logger.warn('files.listing_unnamed', {
        channel: space.channel,
        count: last.unnamed,
        bytes: last.unnamedBytes,
      });
    return {
      ok: true,
      entries: kinds.size + last.unnamed,
      bytes: sum.bytes + last.unnamedBytes,
      top: new Set([...kinds.keys()].filter((name) => !name.includes('/'))),
      kinds,
      rootFiles,
      free: last.free,
      volumeBytes: last.volumeBytes,
    };
  }

  /** One page of a space's listing, read (helper of {@link measure}): its entries and figures, or why it is none. */
  private async listPage(
    space: Space,
    after: string,
    signal: AbortSignal | undefined,
  ): Promise<ListingPage | { readonly detail: string }> {
    const run = await this.props.runtime.listSpace(
      { volume: space.volume, image: space.image, after, page: LIST_PAGE_ENTRIES },
      signal,
    );
    if (run.kind === 'timeout') return { detail: 'listing the space did not finish within its bound' };
    if (run.code !== 0) return { detail: `listing the space exited ${String(run.code)}: ${run.stderr}` };
    if (run.overflow) return { detail: `a page of the listing passed ${String(LIST_CAPTURE_BYTES)} bytes` };
    const page = parseListingPage(run.stdout);
    return 'problem' in page ? { detail: page.problem } : page;
  }

  async fillIfEmpty(channel: string, fill: SpaceFill, name?: string): Promise<boolean> {
    const space = this.saveSpace(channel, name);
    const waitMs = spaceLockWaitMs(space.bounds.entries);
    const lock = await this.lockOf(channel).acquire(waitMs, this.stopping.signal);
    if (!lock.ok) {
      const detail = lockRefusal(lock.why, waitMs);
      this.props.logger.error('files.space_create_failed', {
        channel,
        volume: space.volume,
        step: 'lock',
        error: new Error(detail),
        cleanup: [],
      });
      throw new FileSpaceUnavailable(channel, 'lock', detail);
    }
    try {
      const removed = this.removedWhy(space);
      if (removed !== undefined) throw new FileSpaceUnavailable(channel, 'fill', removed);
      const measured = await this.measure(space);
      if (!measured.ok) throw new Error(`measuring the space of channel ${channel} failed: ${measured.detail}`);
      if (measured.entries > 0) return false;
      // The saved bounds and returned files are in place before the first file (film-crew R34 item 4), and taken
      // back with the files when the fill fails.
      const before = { bounds: space.bounds, returned: [...space.returned] };
      // A team space keeps team.json's bounds (R29): see createPrivate.
      if (fill.bounds !== undefined && name === undefined) space.bounds = fill.bounds;
      this.restoreReturned(space, fill.returned ?? []);
      let failed: string | undefined;
      let cause: unknown;
      try {
        failed =
          (await this.copyArchives(space.holder, fill, this.endOf(space))) ??
          (await this.removeDeleted(space, fill.deleted ?? [], this.endOf(space)));
      } catch (error) {
        failed = messageOf(error);
        cause = error;
      }
      if (failed !== undefined) {
        space.bounds = before.bounds;
        for (const record of space.returned.splice(0)) this.returnedById.delete(record.id);
        this.restoreReturned(space, before.returned);
        return await this.fillFailed(space, failed, cause);
      }
      space.table.splice(0, space.table.length, ...fill.table);
      return true;
    } finally {
      lock.release();
    }
  }

  /**
   * Copies a fill's archives into a holder, one `docker cp` each under its own bound (docs/plans/archive/film-crew.md R34 item
   * 4): the first, then each of `rest`, telling `onArchive` as each begins. Undefined once every one exited 0; else
   * why the first that did not failed — its bound, its exit, or `end` (the daemon's stop, the channel's removal)
   * aborting before it began. A rejection of a copy — its client failing — is the caller's to catch.
   */
  private async copyArchives(
    holder: string,
    fill: Pick<SpaceFill, 'archive' | 'rest' | 'onArchive'>,
    end: AbortSignal,
  ): Promise<string | undefined> {
    const archives = [fill.archive, ...(fill.rest ?? [])];
    for (const [i, archive] of archives.entries()) {
      if (end.aborted) return `the fill was ended before archive ${String(i + 1)} of ${String(archives.length)}`;
      fill.onArchive?.(i + 1, archives.length);
      const copied = await this.props.runtime.copyIn(holder, archive());
      if (copied.kind === 'timeout') return 'docker cp did not finish within its bound';
      if (copied.code !== 0) return `docker cp exited ${String(copied.code)}: ${copied.stderr}`;
    }
    return undefined;
  }

  /**
   * A fill's deleted returned files removed once its archives are in (docs/plans/archive/files-delete-rename.md R17): an
   * attachment's place always (its file-table record is left out of the fill by `savedFiles`), a root file's only while
   * the listing gives it the entry's size, by one root `rm -f`, logged `files.fill_deleted`. Undefined when done or there is nothing to remove; else why not, which fails the fill.
   */
  private async removeDeleted(
    space: Space,
    deleted: readonly { readonly path: string; readonly size: number }[],
    end: AbortSignal,
  ): Promise<string | undefined> {
    if (deleted.length === 0) return undefined;
    let names = deleted.map((each) => each.path);
    if (deleted.some((each) => !each.path.includes('/'))) {
      const listed = await this.measure(space, end);
      if (!listed.ok) return `the space could not be listed to remove its deleted files: ${listed.detail}`;
      names = deleted
        .filter((each) => each.path.includes('/') || listed.rootFiles.get(each.path)?.size === each.size)
        .map((each) => each.path);
    }
    if (names.length === 0) return undefined;
    const outcome = await this.props.runtime.removeFiles({ volume: space.volume, image: space.image, names }, end);
    if (outcome.kind === 'timeout') return 'removing its deleted files timed out';
    if (outcome.code !== 0) return `removing its deleted files exited ${String(outcome.code)}: ${outcome.stderr}`;
    this.props.logger.info('files.fill_deleted', { channel: space.channel, names });
    return undefined;
  }

  /** Puts saved returned files back among a space's own (R32a, R34): each downloads again by its id. */
  private restoreReturned(space: Space, saved: readonly (SavedReturnedFile | ReturnedRecord)[]): void {
    for (const file of saved) {
      const record: ReturnedRecord =
        'source' in file
          ? file
          : {
              id: file.id,
              name: file.name,
              size: file.size,
              sha256: file.sha256,
              channel: space.channel,
              conversation: file.conversation,
              source: file.folder === undefined ? { name: file.name } : { name: file.name, folder: file.folder },
            };
      space.returned.push(record);
      this.returnedById.set(record.id, record);
    }
  }

  /**
   * A failed fill, under the lock: the space was empty when it began, so whatever the copy extracted before it
   * failed is removed — nothing half-filled is left for an agent to read or a launch to refuse (R15) — and the
   * failure logged files.space_create_failed, `cleanup` naming an emptying that failed too. Always throws.
   */
  private async fillFailed(space: Space, detail: string, cause?: unknown): Promise<never> {
    const cleanup = await this.emptied(space);
    this.props.logger.error('files.space_create_failed', {
      channel: space.channel,
      volume: space.volume,
      step: 'fill',
      error: cause ?? new Error(detail),
      cleanup,
    });
    throw new FileSpaceUnavailable(space.channel, 'fill', detail, cause === undefined ? undefined : { cause });
  }

  /** Removes every entry under the space's root (a failed fill's undoing); what could not be removed, said. */
  private async emptied(space: Space): Promise<string[]> {
    let outcome: DockerOutcome;
    try {
      outcome = await this.props.runtime.emptySpace({ volume: space.volume, image: space.image }, this.stopping.signal);
    } catch (error) {
      return [`space: emptying it failed: ${messageOf(error)}`];
    }
    if (outcome.kind === 'timeout') return ['space: emptying it did not finish within its bound'];
    if (outcome.code !== 0) return [`space: emptying it exited ${String(outcome.code)}: ${outcome.stderr}`];
    return [];
  }

  // ------------------------------------------------------------------ uploads (R3a)

  async upload(props: {
    readonly channel: string;
    readonly user: string;
    readonly body: AsyncIterable<Uint8Array>;
  }): Promise<UploadResult> {
    const { channel } = props;
    const refuse = (reason: UploadRefusal, detail: string, name?: string): UploadResult => {
      this.props.logger.error('files.refused', { channel, reason, name: name ?? null, error: new Error(detail) });
      return { ok: false, reason, status: UPLOAD_REFUSALS[reason], detail };
    };
    if (this.stopping.signal.aborted) return refuse('stopping', 'the daemon is stopping');
    // asha's own secrets, read once, when the upload starts (R8b).
    const secrets = this.props.ownSecrets();
    const body = new BodyReader(props.body);
    // From here the body is being read: a refusal comes with its drain (R8b).
    // The bytes the manifest names, once it is read: the drain of a later refusal reads that whole body (R8b).
    let named = 0;
    const refuseRead = (reason: UploadRefusal, detail: string, name?: string): UploadResult => {
      const refused = refuse(reason, detail, name);
      if (refused.ok) throw new Error('a refusal is never ok');
      return { ...refused, drain: (closed) => this.drain(channel, refused.status, body, closed, named) };
    };
    const manifest = await readManifest(body);
    if (!manifest.ok) return refuseRead(manifest.reason, manifest.detail, manifest.name);
    named = manifest.files.reduce((sum, file) => sum + file.size, 0);
    const space = this.spaces.get(channel);
    if (space === undefined)
      return refuseRead(
        'no_space',
        `channel ${channel} has no file space in this daemon run: make it ready first (POST /v1/channel/space)`,
      );
    if (space.unused.size >= MAX_UNUSED_UPLOADS)
      return refuseRead(
        'too_many_uploads',
        `channel ${channel} holds ${String(MAX_UNUSED_UPLOADS)} uploads no message has used`,
      );
    const end = this.endOf(space);
    const lock = await this.lockOf(channel).acquire(UPLOAD_LOCK_WAIT_MS, end);
    if (!lock.ok)
      return lock.why === 'timeout'
        ? refuseRead('space_busy', `the space of channel ${channel} was busy for ${String(UPLOAD_LOCK_WAIT_MS)} ms`)
        : refuseRead('stopping', this.endedWhy(space));
    try {
      return await this.uploadLocked(space, props.user, manifest.files, body, refuseRead, secrets, end);
    } finally {
      lock.release();
    }
  }

  /**
   * R8b's drain of a refused upload's body, after its refusal is answered: read and discarded through the upload's
   * reader until the body ends (`ended`), reading fails (`hung_up`, or `closed` once the daemon stops), no byte comes
   * for UPLOAD_STALL_MS (`stalled`), the body read in all passes DRAIN_MAX_BYTES (`over_bound`), or DRAIN_MAX_MS pass
   * (`over_time`); logged `files.body_drained` — `info` when it ended, else `warn`. It holds no channel lock.
   */
  private async drain(
    channel: string,
    status: number,
    body: BodyReader,
    closed: Promise<void>,
    named: number,
  ): Promise<DrainOutcome> {
    const { outcome, bytes } = await body.drain({
      ...drainBounds(named),
      stopping: () => this.stopping.signal.aborted,
      closed,
    });
    const fields = { channel, status, bytes, outcome };
    if (outcome === 'ended') this.props.logger.info('files.body_drained', fields);
    else this.props.logger.warn('files.body_drained', fields);
    return outcome;
  }

  private async uploadLocked(
    space: Space,
    user: string,
    files: readonly UploadManifestEntry[],
    body: BodyReader,
    refuse: (reason: UploadRefusal, detail: string, name?: string) => UploadResult,
    secrets: readonly OwnSecret[],
    stop: AbortSignal,
  ): Promise<UploadResult> {
    const { channel, volume } = space;
    // Checked again under the lock: uploads that passed the early check together cannot pass the bound (R3a).
    if (space.unused.size >= MAX_UNUSED_UPLOADS)
      return refuse(
        'too_many_uploads',
        `channel ${channel} holds ${String(MAX_UNUSED_UPLOADS)} uploads no message has used`,
      );
    // Under an allowance no file-table record is dropped to make room for these (film-crew R32a).
    const full = this.recordsFull(space, 'file-table records', space.table.length, files.length);
    if (full !== undefined) return refuse('returned_full', full);
    let measured;
    try {
      measured = await this.measure(space, stop);
    } catch (error) {
      if (stop.aborted) return refuse('stopping', this.endedWhy(space));
      throw error;
    }
    if (!measured.ok) return refuse('measure_failed', `measuring the space failed: ${measured.detail}`);
    // A channel whose team evicts its oldest files makes room (image-generation R40) for the folder and its files: the
    // oldest builds are counted out now and removed once the copy has exited 0 (the round-2 short review's low 3).
    const adding = files.reduce((n, f) => n + f.size, 0);
    const plan = this.evictionFor(space, measured, { entries: 1 + files.length, bytes: adding }, []);
    // The upload's folder counts as one entry beside its files (R11).
    const entries = measured.entries - plan.names.length + 1 + files.length;
    if (entries > space.bounds.entries)
      return refuse(
        'space_entries',
        `the space would hold ${String(entries)} entries, over its bound of ${String(space.bounds.entries)}`,
      );
    const disk = this.roomForUpload(space, measured, plan, adding);
    if (disk !== undefined) return refuse('space_bytes', disk);
    let folder = `upload-${this.random(8)}`;
    while (measured.top.has(folder)) folder = `upload-${this.random(8)}`;
    const names = uniqueNames(files.map((f) => f.name));
    const mtime = Math.floor(this.props.clock().getTime() / 1_000);
    const scan = new SecretScan(secrets);
    const box: { failure: UploadFailure | undefined } = { failure: undefined };
    let copied: DockerOutcome;
    try {
      copied = await this.props.runtime.copyIn(
        space.holder,
        buildUploadArchive({ folder, mtime, files, names, body, scan, box }),
        stop,
        uploadCopyMs(adding),
      );
    } catch (error) {
      return await this.copyRejected(space, folder, error, stop, refuse);
    }
    if (box.failure === undefined && copied.kind === 'exited' && copied.code === 0) {
      const failed = await this.evict(space, plan, stop);
      if (failed === undefined) return { ok: true, answer: this.record(space, user, folder, files, names) };
      return this.unmade(space, folder, failed, refuse);
    }
    space.unusedFolders.add(folder);
    // Computed whether or not the rollback below succeeds, so files.copy_failed is logged either way, exactly as
    // when this was inline (the rollback's own outcome only decides which refusal is returned, next).
    const answer = this.uploadCopyFailure({ channel, volume, folder, failure: box.failure, copied });
    const rolledBack = await this.rollback(space, folder);
    return rolledBack
      ? refuse(...answer)
      : refuse('rollback_failed', `the failed copy's folder ${folder} could not be removed`);
  }

  /**
   * The disk, not a size, bounds an upload (agent-files R3a as amended 2026-12-07, the owner: "it should not have any
   * such limit"): why asha's VM disk cannot take `adding` bytes with a gigabyte to spare, in plain words; or undefined,
   * a space the upload would take past its byte bound first raised to hold it — the person's own file, never an
   * agent's — and logged `files.bounds_raised`.
   */
  private roomForUpload(space: Space, measured: Measured, plan: Eviction, adding: number): string | undefined {
    if (measured.free - adding < UPLOAD_DISK_HEADROOM_BYTES)
      return `asha's VM disk has ${gb(measured.free)} free, and taking this ${gb(adding)} upload needs ${gb(adding + UPLOAD_DISK_HEADROOM_BYTES)}: free some space in it and try again`;
    const bytes = measured.bytes - plan.bytes + adding;
    if (bytes > space.bounds.bytes) {
      this.props.logger.info('files.bounds_raised', {
        channel: space.channel,
        from: space.bounds.bytes,
        to: bytes,
        by: 'upload',
      });
      space.bounds = { ...space.bounds, bytes };
    }
    return undefined;
  }

  /**
   * uploadLocked's answer when the room its copy needs could not be made (image-generation R40): the copied folder
   * undone, as a failed copy's is, and the eviction's failure answered `measure_failed`.
   */
  private async unmade(
    space: Space,
    folder: string,
    failed: string,
    refuse: (reason: UploadRefusal, detail: string, name?: string) => UploadResult,
  ): Promise<UploadResult> {
    space.unusedFolders.add(folder);
    return (await this.rollback(space, folder))
      ? refuse('measure_failed', failed)
      : refuse('rollback_failed', `the copied folder ${folder} could not be removed after ${failed}`);
  }

  /**
   * uploadLocked's answer when the copy rejected, pulled out to keep that method's complexity down. The stop killed
   * it: no rollback (the reclaim removes the volume; a persisted snapshot leaves the folder out). Any other
   * rejection — a signal asha did not send, the client failing — may have extracted part of the folder: logged
   * files.copy_failed and rolled back, as a copy that exited non-zero is (R3a).
   */
  private async copyRejected(
    space: Space,
    folder: string,
    error: unknown,
    stop: AbortSignal,
    refuse: (reason: UploadRefusal, detail: string, name?: string) => UploadResult,
  ): Promise<UploadResult> {
    space.unusedFolders.add(folder);
    if (stop.aborted) return refuse('stopping', `${this.endedWhy(space)}; the copy was killed`);
    const { channel, volume } = space;
    this.props.logger.error('files.copy_failed', { channel, volume, folder, reason: 'error', error });
    return (await this.rollback(space, folder))
      ? refuse('copy_failed', `the copy into the space failed: ${messageOf(error)}`)
      : refuse('rollback_failed', `the failed copy's folder ${folder} could not be removed`);
  }

  /**
   * uploadLocked's own translation of the archive's or the copy's failure into a refusal, pulled out to keep that
   * method's complexity down; `refuse`'s own arguments, in order.
   */
  private uploadCopyFailure(props: {
    readonly channel: string;
    readonly volume: string;
    readonly folder: string;
    readonly failure: UploadFailure | undefined;
    readonly copied: DockerOutcome;
  }): readonly [reason: UploadRefusal, detail: string, name?: string] {
    const { channel, volume, folder, failure, copied } = props;
    if (failure !== undefined) return [failure.reason, failure.detail, failure.name];
    if (copied.kind === 'timeout') {
      this.props.logger.error('files.copy_failed', {
        channel,
        volume,
        folder,
        reason: 'timeout',
        error: new Error('docker cp did not finish within its bound, and was killed'),
      });
      return ['copy_timeout', 'the copy into the space did not finish within its bound'];
    }
    this.props.logger.error('files.copy_failed', {
      channel,
      volume,
      folder,
      reason: 'exit',
      error: new Error(`docker cp exited ${String(copied.code)}: ${copied.stderr}`),
    });
    return ['copy_failed', `the copy into the space failed: docker cp exited ${String(copied.code)}`];
  }

  /** A successful upload: its id, its file-table records, its expiry. */
  private record(
    space: Space,
    user: string,
    folder: string,
    files: readonly UploadManifestEntry[],
    names: readonly string[],
  ): PlacedUpload {
    const id = this.random(16);
    const time = this.props.clock().toISOString();
    const attachments = files.map((f, i): Attachment => {
      const name = present(names[i], `names[${String(i)}]`);
      return { path: `/channel/${folder}/${name}`, size: f.size, sha256: f.sha256 };
    });
    for (const a of attachments) space.table.push({ path: a.path, size: a.size, sha256: a.sha256, user, time });
    if (space.table.length > space.bounds.returned) space.table.splice(0, space.table.length - space.bounds.returned);
    const upload: Upload = { id, folder, attachments, user, timer: undefined, claimed: false };
    upload.timer = setTimeout(() => void this.expire(space, upload), UPLOAD_UNUSED_MS);
    space.unused.set(id, upload);
    space.unusedFolders.add(folder);
    return {
      upload: id,
      files: attachments.map((a, i) => ({
        name: present(names[i], `names[${String(i)}]`),
        path: a.path,
        size: a.size,
        sha256: a.sha256,
      })),
    };
  }

  /**
   * Removes an upload's folder, or a plugin write-back's staging folder, as root, by R3a's one-shot, under the lock
   * the caller holds, ended by `end` — by default the daemon's stop or the space's removal. True when nothing of it is
   * left. One ended while the daemon or the channel stops is logged files.rollback_abandoned: the folder goes with
   * the volume. Any other failure — its exit, its bound, its client, or an end of another kind (a write-back's finish,
   * a snapshot's bound) — is logged files.rollback_failed. An upload's folder is never retried; a write-back's is
   * (removeStaging).
   */
  private async rollback(space: Space, folder: string, end: AbortSignal = this.endOf(space)): Promise<boolean> {
    let outcome: DockerOutcome;
    try {
      outcome = await this.props.runtime.rollback({ volume: space.volume, image: space.image, folder }, end);
    } catch (error) {
      if (!end.aborted || !this.ending(space)) {
        // A client that failed, killed by another's signal or by its own caller's bound: the folder may be left, and
        // is named (R14).
        this.props.logger.error('files.rollback_failed', {
          channel: space.channel,
          volume: space.volume,
          folder,
          error,
        });
        return false;
      }
      this.props.logger.warn('files.rollback_abandoned', { channel: space.channel, volume: space.volume, folder });
      return false;
    }
    if (outcome.kind === 'exited' && outcome.code === 0) return true;
    const detail =
      outcome.kind === 'timeout'
        ? 'the rollback did not finish within its bound, and was killed'
        : `the rollback exited ${String(outcome.code)}: ${outcome.stderr}`;
    this.props.logger.error('files.rollback_failed', {
      channel: space.channel,
      volume: space.volume,
      folder,
      error: new Error(detail),
    });
    return false;
  }

  /** An unused upload rolled back — expired, or its conversation refused — and its records dropped (R3a). */
  private async discard(space: Space, upload: Upload, why: 'expired' | 'refused'): Promise<void> {
    clearTimeout(upload.timer);
    space.unused.delete(upload.id);
    const paths = new Set(upload.attachments.map((a) => a.path));
    for (let i = space.table.length - 1; i >= 0; i -= 1)
      if (paths.has(present(space.table[i], `space.table[${String(i)}]`).path)) space.table.splice(i, 1);
    const end = this.endOf(space);
    if (end.aborted) return;
    const lock = await this.lockOf(space.channel).acquire(UPLOAD_LOCK_WAIT_MS, end);
    if (!lock.ok) {
      if (lock.why === 'timeout')
        this.props.logger.error('files.rollback_failed', {
          channel: space.channel,
          volume: space.volume,
          folder: upload.folder,
          error: new Error(`the lock was busy past ${String(UPLOAD_LOCK_WAIT_MS)} ms`),
        });
      return;
    }
    try {
      if (await this.rollback(space, upload.folder))
        this.props.logger.info('files.upload_rolled_back', { channel: space.channel, folder: upload.folder, why });
    } finally {
      lock.release();
    }
  }

  private expire(space: Space, upload: Upload): Promise<void> {
    return this.background(this.discard(space, upload, 'expired'));
  }

  /** Background work (an expiry's or a refused conversation's rollback): its failure is logged, never thrown away. */
  private background(work: Promise<void>): Promise<void> {
    return work.catch((error: unknown) => {
      this.props.logger.error('files.rollback_failed', { error });
    });
  }

  claim(channel: string, upload: string): Claimed {
    for (const space of this.spaces.values()) {
      const found = space.unused.get(upload);
      if (found === undefined) continue;
      if (space.channel !== channel)
        return { ok: false, detail: `attachments ${upload} was uploaded to another channel` };
      if (found.claimed) return { ok: false, detail: `attachments ${upload} is already used` };
      found.claimed = true;
      // Claimed, its conversation decides its fate — used() or refused() — however long bringing an agent online
      // takes (a first model download can pass 600 s): the expiry is only for an upload no conversation named.
      clearTimeout(found.timer);
      return { ok: true, attachments: found.attachments };
    }
    return { ok: false, detail: `attachments ${upload} is unknown, expired or already used` };
  }

  used(channel: string, upload: string, props: { readonly user: string; readonly agents: readonly string[] }): void {
    const space = this.require(channel);
    const found = space.unused.get(upload);
    if (found === undefined || !found.claimed)
      throw new Error(`used: upload ${upload} was not claimed on channel ${channel}`);
    clearTimeout(found.timer);
    space.unused.delete(upload);
    space.unusedFolders.delete(found.folder);
    space.handedOn = true;
    for (const a of found.attachments) {
      this.props.logger.info('files.attached', {
        user: props.user,
        channel,
        agents: [...props.agents],
        name: present(a.path.split('/').at(-1), `${a.path}.split('/').at(-1)`),
        size: a.size,
        sha256: a.sha256,
      });
    }
  }

  refused(channel: string, upload: string): void {
    // A space removed meanwhile took its files with it.
    const space = this.spaces.get(channel);
    const found = space?.unused.get(upload);
    if (space === undefined || found === undefined) return;
    void this.background(this.discard(space, found, 'refused'));
  }

  // ------------------------------------------------------------------ returns (R12, R12a)

  async returnFiles(props: {
    readonly channel: string;
    readonly conversation: string;
    readonly user: string;
    readonly handle: string;
    readonly paths: readonly string[];
  }): Promise<ReturnResult> {
    const { channel } = props;
    const refuse = (file: string, rule: string): ReturnResult => {
      this.props.logger.error('files.refused', {
        channel,
        reason: 'file_refused',
        name: file.split('/').at(-1) ?? file,
        error: new Error(rule),
      });
      return { ok: false, file, rule };
    };
    const space = this.spaces.get(channel);
    if (space === undefined) return refuse(props.paths[0] ?? '', `channel ${channel} has no file space`);
    if (this.stopping.signal.aborted) return refuse(props.paths[0] ?? '', 'the daemon is stopping');
    if (props.paths.length < 1 || props.paths.length > MAX_FILES_PER_MESSAGE)
      return refuse(
        props.paths[0] ?? '',
        `a reply returns 1 to ${String(MAX_FILES_PER_MESSAGE)} files, not ${String(props.paths.length)}`,
      );
    const sources: ReturnSource[] = [];
    for (const path of props.paths) {
      const source = returnSource(path);
      if (typeof source === 'string') return refuse(path, source);
      sources.push(source);
    }
    // At most the space's `returnMs` for the whole answer — 20 s until an allowance raises the largest file — the
    // lock's 10 s, then every copy (R12; film-crew R32). The lock's wait is the first 10 s of it, so only its own bound
    // or the daemon's stop can end it: the answer's bound ends only the copies.
    const { returnMs, fileBytes } = space.bounds;
    const deadline = withTimeout(returnMs, this.stopping.signal);
    const lock = await this.lockOf(channel).acquire(RETURN_LOCK_WAIT_MS, this.stopping.signal);
    if (!lock.ok)
      return refuse(
        present(props.paths[0], 'props.paths[0]'),
        lock.why === 'timeout' ? `the space was busy for ${String(RETURN_LOCK_WAIT_MS)} ms` : 'the daemon is stopping',
      );
    const checked: { source: ReturnSource; size: number; sha256: string }[] = [];
    try {
      // Under an allowance no returned file is dropped to make room for these (film-crew R32a): refused before any
      // copy, under the lock, so two replies cannot pass the figure together.
      const full = this.recordsFull(space, 'returned files', space.returned.length, sources.length);
      if (full !== undefined) {
        this.props.logger.error('files.refused', {
          channel,
          reason: 'returned_full',
          name: present(sources[0], 'the first source').name,
          error: new Error(full),
        });
        return { ok: false, file: present(props.paths[0], 'props.paths[0]'), rule: full, reason: 'returned_full' };
      }
      for (const [i, source] of sources.entries()) {
        const read = await this.readOut(
          space,
          source,
          () => Promise.resolve(),
          deadline,
          `no answer within ${String(returnMs)} ms`,
          { maxBytes: fileBytes },
        );
        if (!read.ok) return refuse(present(props.paths[i], `props.paths[${String(i)}]`), read.rule);
        checked.push({ source, size: read.size, sha256: read.sha256 });
      }
    } finally {
      lock.release();
    }
    const files = checked.map(({ source, size, sha256 }): ReturnedFile => {
      const record: ReturnedRecord = {
        id: this.random(16),
        name: source.name,
        size,
        sha256,
        channel,
        conversation: props.conversation,
        source,
      };
      space.returned.push(record);
      space.handedOn = true;
      this.returnedById.set(record.id, record);
      if (space.returned.length > space.bounds.returned)
        for (const old of space.returned.splice(0, space.returned.length - space.bounds.returned))
          this.returnedById.delete(old.id);
      this.props.logger.info('files.returned', {
        user: props.user,
        channel,
        handle: props.handle,
        name: source.name,
        size,
        sha256,
      });
      return { id: record.id, name: source.name, size, sha256 };
    });
    return { ok: true, files };
  }

  knows(id: string): boolean {
    return this.channelOf(id) !== undefined;
  }

  /**
   * The channel whose returned file `id` is, while its space is held, or undefined (and {@link knows} is false): what
   * holds an application key to its own channel's files (docs/plans/chat.md, step 3).
   */
  channelOf(id: string): string | undefined {
    const record = RETURNED_FILE_ID.test(id) ? this.returnedById.get(id) : undefined;
    return record !== undefined && this.spaces.has(record.channel) ? record.channel : undefined;
  }

  async download(id: string, to: DownloadSink, signal?: AbortSignal): Promise<DownloadResult> {
    const { sink, sent } = countedSink(to);
    const record = RETURNED_FILE_ID.test(id) ? this.returnedById.get(id) : undefined;
    if (record === undefined) return { ok: false, reason: 'unknown', rule: `no returned file ${id}` };
    const space = this.spaces.get(record.channel);
    if (space === undefined) return { ok: false, reason: 'unknown', rule: `no returned file ${id}` };
    const refuse = (rule: string, cause?: Error): DownloadResult => {
      const { channel, name, size } = record;
      logCutDownload(this.props.logger, {
        channel,
        name,
        size,
        sent: sent(),
        rule,
        ...(cause === undefined ? {} : { cause }),
      });
      return { ok: false, reason: 'refused', rule };
    };
    // A file whose size differs from the record's is refused at its entry, before begin (R12a: nothing is sent past
    // the reply's length). Every byte but the last is written as it passes; the last only once the sha256 is the
    // record's too, so a file changed since the reply, at the same size, arrives one byte short.
    let held: Buffer | undefined;
    let begun = false;
    const read = await this.readOut(
      space,
      record.source,
      async (chunk) => {
        if (!begun) {
          begun = true;
          sink.begin({ name: record.name, size: record.size });
        }
        const all = held === undefined ? chunk : Buffer.concat([held, chunk]);
        if (all.length === 0) return;
        held = all.subarray(all.length - 1);
        await sink.write(all.subarray(0, all.length - 1));
      },
      AbortSignal.any([this.stopping.signal, ...(signal === undefined ? [] : [signal])]),
      // The only other end is the reader's own: the route's, when its client hangs up (R12a). No 20 s answer bound
      // applies to a download (the cleanup review's R2-SEM-076).
      READER_ENDED,
      {
        maxBytes: space.bounds.fileBytes,
        onFile: () => {
          if (!begun) {
            begun = true;
            sink.begin({ name: record.name, size: record.size });
          }
        },
        expectSize: record.size,
      },
      // Paced by the reader, so bounded by the file's size (A12, 2026-11-30), never docker's fixed minute.
      downloadBoundMs(record.size),
    );
    // A file an eviction removed while this read it is gone, not refused: unknown, as once its record is dropped
    // (image-generation R40; the round-2 short review's low 4). docker found no such file, so nothing of it was sent.
    const evicted = this.evictingIds.has(id) || this.returnedById.get(id) !== record;
    if (!read.ok && read.rule === NO_SUCH_FILE && evicted)
      return { ok: false, reason: 'unknown', rule: `no returned file ${id}` };
    if (!read.ok) return refuse(read.rule, read.cause);
    if (read.size !== record.size || read.sha256 !== record.sha256)
      return refuse(`the file changed since the reply: ${String(read.size)} bytes, sha256 ${read.sha256}`);
    if (held !== undefined) await sink.write(held);
    return { ok: true };
  }

  async deleteReturned(id: string, signal?: AbortSignal): Promise<DeleteReturnedResult> {
    const unknown: DeleteReturnedResult = { ok: false, reason: 'unknown', rule: `no returned file ${id}` };
    const record = RETURNED_FILE_ID.test(id) ? this.returnedById.get(id) : undefined;
    const space = record === undefined ? undefined : this.spaces.get(record.channel);
    if (record === undefined || space === undefined) return unknown;
    const end = AbortSignal.any([this.endOf(space), ...(signal === undefined ? [] : [signal])]);
    const lock = await this.lockOf(space.channel).acquire(RETURN_LOCK_WAIT_MS, end);
    if (!lock.ok)
      return lock.why === 'timeout'
        ? { ok: false, reason: 'busy', rule: `the space was busy for ${String(RETURN_LOCK_WAIT_MS)} ms` }
        : { ok: false, reason: 'failed', rule: 'the delete ended before the space was free' };
    try {
      // An eviction or the space's removal may have dropped it while this waited.
      if (this.returnedById.get(id) !== record || this.spaces.get(space.channel) !== space) return unknown;
      return await this.deleteLocked(space, record, end);
    } finally {
      lock.release();
    }
  }

  /** {@link deleteReturned} under the channel's lock: R16's rule, the removal, the records dropped, the log. */
  private async deleteLocked(space: Space, record: ReturnedRecord, end: AbortSignal): Promise<DeleteReturnedResult> {
    const { source } = record;
    const path = source.folder === undefined ? source.name : `${source.folder}/${source.name}`;
    const records = space.returned.filter((r) => r.source.name === source.name && r.source.folder === source.folder);
    const failed = (why: string, ids: readonly string[]): DeleteReturnedResult => {
      const rule = `the removal of ${path} failed: ${why}`;
      this.props.logger.error('files.delete_failed', {
        channel: space.channel,
        name: source.name,
        ids,
        error: new Error(rule),
      });
      return { ok: false, reason: 'failed', rule };
    };
    const remove = await this.removable(space, record, records, end);
    if (typeof remove === 'string') return failed(remove, [record.id]);
    const dropped = remove ? records : records.filter((r) => r.sha256 === record.sha256);
    const ids = dropped.map((r) => r.id);
    if (remove) {
      const why = await this.removeOne(space, path, ids, end);
      if (why !== undefined) return failed(why, ids);
    }
    for (const each of ids) this.returnedById.delete(each);
    space.returned.splice(0, space.returned.length, ...space.returned.filter((r) => !dropped.includes(r)));
    const bytes = remove ? 'removed' : 'kept';
    this.props.logger.info('files.deleted', { channel: space.channel, name: source.name, ids, bytes });
    return { ok: true, channel: space.channel, ids, path, size: record.size, sha256: record.sha256, bytes };
  }

  /**
   * R16: whether the deleted record's file is still the one every returned record of its place names — each of the
   * record's sha256 and, for a root file, listed at the record's size — or why the space could not be listed.
   */
  private async removable(
    space: Space,
    record: ReturnedRecord,
    records: readonly ReturnedRecord[],
    end: AbortSignal,
  ): Promise<boolean | string> {
    if (!records.every((r) => r.sha256 === record.sha256)) return false;
    if (record.source.folder !== undefined) return true;
    const listed = await this.measure(space, end);
    if (!listed.ok) return `the space could not be listed: ${listed.detail}`;
    return listed.rootFiles.get(record.source.name)?.size === record.size;
  }

  /**
   * One file removed by a root `rm -f` (helper of {@link deleteLocked}), and an attachment's file-table record with it;
   * why not, or undefined. While it runs, a download of one of `ids` that finds the file gone answers unknown.
   */
  private async removeOne(
    space: Space,
    path: string,
    ids: readonly string[],
    end: AbortSignal,
  ): Promise<string | undefined> {
    for (const each of ids) this.evictingIds.add(each);
    try {
      const outcome = await this.props.runtime.removeFiles(
        { volume: space.volume, image: space.image, names: [path] },
        end,
      );
      if (outcome.kind === 'timeout') return 'timed out';
      if (outcome.code !== 0) return `exit ${String(outcome.code)}: ${outcome.stderr}`;
    } catch (error) {
      return messageOf(error);
    } finally {
      for (const each of ids) this.evictingIds.delete(each);
    }
    if (path.includes('/')) {
      const tablePath = `/channel/${path}`;
      space.table.splice(0, space.table.length, ...space.table.filter((r) => r.path !== tablePath));
    }
    return undefined;
  }

  /**
   * Copies a returned file out of the space (R12): `docker cp <holder>:/channel/<name> -`, never following a link, or
   * for an attachment `docker cp <holder>:/channel/<folder> -`; accepted only as one regular file of at most
   * `rules.maxBytes` — the space's `fileBytes`, 25,000,000 until an allowance raises it (film-crew R32) — the folder's
   * other entries read past through the same entry rules. Its data goes to `onData`.
   * `signal` ends the copy: refused 'the daemon is stopping' when the stop ended it, else `abortRule`, the caller's
   * word for its own end (a return's answer bound, a download's reader); `cause` is a failure met as it ended.
   */
  private async readOut(
    space: Space,
    source: ReturnSource,
    onData: (chunk: Buffer) => Promise<void>,
    signal: AbortSignal,
    abortRule: string,
    rules: ReturnRules,
    timeoutMs?: number,
  ): Promise<{ ok: true; size: number; sha256: string } | { ok: false; rule: string; cause?: Error }> {
    const reader = new ReturnReader(source, onData, rules);
    const parser = new TarParser(reader);
    let failure: TarFormatFailure | undefined;
    let copied;
    try {
      copied = await this.props.runtime.copyOut(
        space.holder,
        source.folder === undefined ? `/channel/${source.name}` : `/channel/${source.folder}`,
        async (chunk) => {
          failure = await parser.push(chunk);
          return failure === undefined ? 'more' : 'stop';
        },
        signal,
        timeoutMs,
      );
    } catch (error) {
      if (!signal.aborted) throw error;
      const rule = this.stopping.signal.aborted ? 'the daemon is stopping' : abortRule;
      // The runner rejects an aborted copy with the abort's own reason: anything else failed beside the end.
      return error === signal.reason || !(error instanceof Error)
        ? { ok: false, rule }
        : { ok: false, rule, cause: error };
    }
    if (failure !== undefined) return { ok: false, rule: `${failure.entry}: ${failure.detail}` };
    if (!copied.ok)
      return {
        ok: false,
        rule: /No such container|Could not find the file|no such file/i.test(copied.detail)
          ? NO_SUCH_FILE
          : copied.detail,
      };
    const end = parser.finish();
    if (end !== undefined) return { ok: false, rule: `${end.entry}: ${end.detail}` };
    return reader.result();
  }

  // ------------------------------------------------------------------ persistence (R15), the table (R6), the stop

  table(channel: string): readonly FileTableRecord[] {
    return [...(this.spaces.get(channel)?.table ?? [])];
  }

  async snapshot(
    channel: string,
    start: (taken: SnapshotPlan) => (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal: AbortSignal,
    name?: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
    const space = this.saveSpace(channel, name);
    const lock = await this.lockOf(channel).acquire(undefined, signal);
    if (!lock.ok) return { ok: false, detail: 'the checkpoint ended before the space was free' };
    try {
      // A staging folder a write-back could not remove holds second names of the files it wrote, which docker's
      // copy gives as hard links and the save's reader refuses (the cleanup review's R1-DESIGN-011): retried first.
      const held = this.removedWhy(space) ?? (await this.secondNames(space, signal));
      if (held !== undefined) return { ok: false, detail: held };
      const unused = new Set(space.unusedFolders);
      const skip = (name: string): boolean => {
        const parts = name.split('/');
        return parts.length >= 2 && unused.has(present(parts[1], 'parts[1], since parts.length >= 2'));
      };
      const table = space.table.filter((r) => !unused.has(r.path.split('/')[2] ?? ''));
      const push = start({ skip, table, returned: savedReturnedOf(space, unused) });
      const copied = await this.props.runtime.copyOut(space.holder, '/channel', push, signal);
      return copied.ok ? { ok: true } : { ok: false, detail: copied.detail };
    } finally {
      lock.release();
    }
  }

  async saveListing(
    channel: string,
    signal: AbortSignal,
    name?: string,
  ): Promise<SaveListing | { readonly ok: false; readonly detail: string }> {
    const space = this.saveSpace(channel, name);
    const entries: ListedEntry[] = [];
    let after = '';
    for (let pages = 1; pages <= MAX_LISTING_PAGES; pages += 1) {
      const page = await this.savePage(space, after, pages === 1, signal);
      if ('detail' in page) return { ok: false, detail: page.detail };
      entries.push(...page.entries);
      if (page.vanished > 0)
        this.props.logger.info('files.listing_vanished', {
          channel,
          ...(name === undefined ? {} : { space: name }),
          count: page.vanished,
        });
      if (!page.more) return this.listedForSave(space, entries, page.unnamed);
      const last = page.entries.at(-1);
      if (last === undefined) return { ok: false, detail: 'a page of the listing said more follow and listed nothing' };
      after = last.name;
    }
    return { ok: false, detail: `the listing did not end within ${String(MAX_LISTING_PAGES)} pages` };
  }

  /**
   * One page of a checkpoint's listing (helper of {@link saveListing}), under the lock for that page alone: nothing
   * waits on a checkpoint's listing for longer. Before the `first`, a staging folder a write-back could not remove —
   * which holds second names of the files it wrote — is retried once, as a whole snapshot retries it (the cleanup
   * review's R1-DESIGN-011).
   */
  private async savePage(
    space: Space,
    after: string,
    first: boolean,
    signal: AbortSignal,
  ): Promise<ListingPage | { readonly detail: string }> {
    const lock = await this.lockOf(space.channel).acquire(undefined, signal);
    if (!lock.ok) return { detail: 'the checkpoint ended before the space was free' };
    try {
      const held = this.removedWhy(space) ?? (first ? await this.secondNames(space, signal) : undefined);
      return held === undefined ? await this.listPage(space, after, signal) : { detail: held };
    } finally {
      lock.release();
    }
  }

  /**
   * A checkpoint's listing, once its last page is read (helper of {@link saveListing}): without the entries of every
   * folder a save leaves out, with the file table without their records, the returned files and the bounds — all read
   * in one turn, after the last page.
   */
  private listedForSave(space: Space, entries: readonly ListedEntry[], unnamed: number): SaveListing {
    const out = new Set(space.unusedFolders);
    const top = (name: string): string => name.split('/', 1)[0] ?? name;
    return {
      ok: true,
      entries: entries.filter((entry) => !out.has(top(entry.name))),
      unnamed,
      table: space.table.filter((r) => !out.has(r.path.split('/')[2] ?? '')),
      returned: savedReturnedOf(space, out),
      bounds: space.bounds,
    };
  }

  copyForSave(
    channel: string,
    rel: string,
    onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal: AbortSignal,
    name?: string,
  ): Promise<CopyOutcome> {
    const space = this.pluginSpace(channel, name);
    if (typeof space === 'string') return Promise.resolve({ ok: false, detail: space });
    // No lock: see the interface. The copy is one file's, never a folder's or the whole space's.
    return this.props.runtime.copyOut(space.holder, `/channel/${rel}`, onChunk, signal);
  }

  async readForPlugin(
    channel: string,
    rel: string,
    onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal: AbortSignal,
    name?: string,
  ): Promise<CopyOutcome> {
    const space = this.pluginSpace(channel, name);
    if (typeof space === 'string') return { ok: false, detail: space };
    const both = AbortSignal.any([signal, this.stopping.signal]);
    const lock = await this.lockOf(channel).acquire(RETURN_LOCK_WAIT_MS, both);
    if (!lock.ok)
      return {
        ok: false,
        detail:
          lock.why === 'timeout'
            ? `the space was busy for ${String(RETURN_LOCK_WAIT_MS)} ms`
            : 'the call ended before the space was free',
      };
    try {
      const removed = this.removedWhy(space);
      if (removed !== undefined) return { ok: false, detail: removed };
      // A read of the whole space holds a write-back's staging folder too: one whose removal failed is retried first,
      // and while it holds second names of written files, which the copy would give as hard links, refused
      // (R1-DESIGN-011). A read below the root never holds both names of a file: the folder is a top-level one.
      if (rel === '') {
        const held = await this.secondNames(space, both);
        if (held !== undefined) return { ok: false, detail: held };
      }
      return await this.props.runtime.copyOut(space.holder, rel === '' ? '/channel' : `/channel/${rel}`, onChunk, both);
    } finally {
      lock.release();
    }
  }

  async writeFromPlugin(
    channel: string,
    adds: { readonly entries: number; readonly bytes: number },
    archive: () => AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    name?: string,
    keep: readonly string[] = [],
  ): Promise<WriteBackResult> {
    const space = this.pluginSpace(channel, name);
    if (typeof space === 'string') return { ok: false, reason: 'failed', detail: space };
    // The call's end: its bound or its agent leaving, the daemon's stop, or the channel's — as an upload's is.
    const end = AbortSignal.any([signal, this.endOf(space)]);
    const lock = await this.lockOf(channel).acquire(UPLOAD_LOCK_WAIT_MS, end);
    if (!lock.ok)
      return {
        ok: false,
        reason: 'failed',
        detail:
          lock.why === 'timeout'
            ? `the space was busy for ${String(UPLOAD_LOCK_WAIT_MS)} ms`
            : 'the call ended before the space was free',
      };
    try {
      return await this.writeLocked(space, adds, archive, end, keep);
    } finally {
      lock.release();
    }
  }

  /**
   * writeFromPlugin under the lock (agent-files R3a; the s2 review's R1-DESIGN-003; the cleanup review's
   * R1-DESIGN-007 to R1-DESIGN-011). A staging folder an earlier write-back left is removed first, or the write is
   * refused. The space is measured and the write refused `space_full` when the staged copy and its folder, beside
   * everything the space holds, would pass a bound (R11: the space MUST hold at most them) — the files it replaces
   * included, since the space holds both until the move. The tar is copied into a folder of its own, every step so
   * far ended by the call's end. Only once that copy has exited 0, the call has not
   * ended (the deadline check) and no place of the write is held as the other kind — a folder where it puts a file, a
   * non-folder where it puts a folder or below which it puts anything, each of which docker refuses part-way through
   * a move — is anything moved into place (moveIntoPlace). On a channel whose team evicts (image-generation R40) the
   * bound is checked with the planned eviction counted out, and the eviction runs in the finish, just before the move:
   * a removal that fails rolls the folder back. Any failure or end before that rolls the folder back: the held names
   * are exactly as they were. The rollback, or the move and the removal, are the write-back's finish:
   * bounded by WRITE_BACK_FINISH_MS, never by the call's end.
   */
  private async writeLocked(
    space: Space,
    adds: { readonly entries: number; readonly bytes: number },
    archive: () => AsyncIterable<Uint8Array>,
    end: AbortSignal,
    keep: readonly string[],
  ): Promise<WriteBackResult> {
    await this.retryStaging(space, end);
    end.throwIfAborted();
    const [left] = space.unremoved.keys();
    if (left !== undefined)
      return {
        ok: false,
        reason: 'failed',
        detail: `the staging folder ${left} an earlier write-back left in the space could not be removed`,
      };
    const measured = await this.measure(space, end);
    if (!measured.ok) return { ok: false, reason: 'failed', detail: `measuring the space failed: ${measured.detail}` };
    // A channel whose team evicts its oldest files makes room (image-generation R40) for the staging folder and the
    // write: the oldest builds — never one the call read — are counted out now, and removed only once the write is
    // staged whole and checked, just before it is moved into place (the round-2 short review's lows 3 and 11).
    const plan = this.evictionFor(space, measured, { entries: 1 + adds.entries, bytes: adds.bytes }, keep);
    const entries = measured.entries - plan.names.length + 1 + adds.entries;
    if (entries > space.bounds.entries)
      return {
        ok: false,
        reason: 'space_full',
        detail: `the space would hold ${String(entries)} entries, over its bound of ${String(space.bounds.entries)}`,
      };
    const bytes = measured.bytes - plan.bytes + adds.bytes;
    if (bytes > space.bounds.bytes)
      return {
        ok: false,
        reason: 'space_full',
        detail: `the space would hold ${String(bytes)} bytes, over its bound of ${String(space.bounds.bytes)}`,
      };
    let folder = `plugin-${this.random(8)}`;
    while (measured.top.has(folder)) folder = `plugin-${this.random(8)}`;
    // Every snapshot from here on leaves the folder out (R15), until it is removed.
    space.unusedFolders.add(folder);
    const staged: StagedEntry[] = [];
    let failure: string | undefined;
    try {
      const copied = await this.props.runtime.copyIn(space.holder, stagedArchive(folder, archive(), staged), end);
      failure = copyFailure('the copy into the space', copied);
      if (failure === undefined) {
        end.throwIfAborted();
        failure = placeConflict(staged, measured.kinds);
      }
    } catch (error) {
      // A rejection — the archive refused, the copy killed by the call's end or its client failing, or the end at the
      // check: the folder rolled back, then the rejection carries on, as the caller's abort handling expects.
      await this.finishing(space, (finish) => this.removeStaging(space, folder, 'staged', finish));
      throw error;
    }
    if (failure !== undefined) {
      const removal = await this.finishing(space, (finish) => this.removeStaging(space, folder, 'staged', finish));
      return { ok: false, reason: 'failed', detail: removal === undefined ? failure : `${failure}; ${removal}` };
    }
    return this.finishing(space, async (finish) => {
      const failed = await this.evict(space, plan, finish);
      if (failed === undefined) return this.moveIntoPlace(space, folder, staged, finish);
      const removal = await this.removeStaging(space, folder, 'staged', finish);
      return { ok: false, reason: 'failed', detail: removal === undefined ? failed : `${failed}; ${removal}` };
    });
  }

  /**
   * A write-back's finish (WRITE_BACK_FINISH_MS): `work` given a signal that ends when the bound passes, the daemon
   * stops or the channel's space is removed — never when the call ends.
   */
  private async finishing<T>(space: Space, work: (finish: AbortSignal) => Promise<T>): Promise<T> {
    const bound = new AbortController();
    const timer = setTimeout(() => {
      bound.abort(new Error(`the write-back's finish passed its bound of ${String(WRITE_BACK_FINISH_MS)} ms`));
    }, WRITE_BACK_FINISH_MS);
    try {
      return await work(AbortSignal.any([bound.signal, this.endOf(space)]));
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Moves a staged write-back into place, then removes its folder, both ended by `finish`: one `docker cp` of a tar of
   * the staged entries in the archive's order — a folder entry for each folder, made in place (an existing folder
   * kept, its owner, mode and mtime set), and for each file a hard link at its place to its staged name (docker's
   * `os.Link`: one file with two names, no byte copied, a file at the place replaced), its mtime the staged file's
   * own, since docker sets a link entry's owner, mode and mtime on the file it links (probe
   * evals/probes/plugin-write-back-2026-10-22). A move that fails part-way — docker refusing an entry an agent changed
   * since the measurement, its client failing, or the finish ending it — cannot be undone: what it moved stays, the
   * folder is removed, and the answer says so. A removal that fails answers failed too, the files in place, and the
   * folder is kept for a retry (removeStaging).
   */
  private async moveIntoPlace(
    space: Space,
    folder: string,
    staged: readonly StagedEntry[],
    finish: AbortSignal,
  ): Promise<WriteBackResult> {
    const moves = staged.map(({ rest, kind, mtime }) =>
      kind === 'directory'
        ? tarEntryHeader(`channel/${rest}`, 'directory', 0, mtime)
        : tarHardLink(`channel/${rest}`, `channel/${folder}/${rest}`, mtime),
    );
    let failure: string | undefined;
    try {
      const copied = await this.props.runtime.copyIn(space.holder, chunksOf([...moves, Buffer.alloc(1024)]), finish);
      failure = copyFailure('moving the staged files into place', copied);
    } catch (error) {
      // Killed by the finish's end, or its client failing (R1-DESIGN-010): the folder is removed all the same.
      failure = `moving the staged files into place failed: ${messageOf(error)}`;
    }
    const removal = await this.removeStaging(space, folder, 'moved', finish);
    if (failure !== undefined) {
      const also = removal === undefined ? '' : `; ${removal}`;
      return {
        ok: false,
        reason: 'failed',
        detail: `${failure}; whatever it moved before it stopped stays in place${also}`,
      };
    }
    if (removal !== undefined) return { ok: false, reason: 'failed', detail: `the files are in place, but ${removal}` };
    return { ok: true };
  }

  /**
   * Removes a write-back's staging folder, ended by `end`: once gone, forgotten — out of `unremoved` and the
   * snapshots' left-out folders; else kept in `unremoved`, as `state` says, for a retry (rollback has logged it). The
   * failure, for the call's answer; undefined when the folder is gone.
   */
  private async removeStaging(
    space: Space,
    folder: string,
    state: 'staged' | 'moved',
    end: AbortSignal,
  ): Promise<string | undefined> {
    if (await this.rollback(space, folder, end)) {
      space.unremoved.delete(folder);
      space.unusedFolders.delete(folder);
      return undefined;
    }
    space.unremoved.set(folder, state);
    return `its staging folder ${folder} could not be removed, and is retried before the space is next written, read whole or saved`;
  }

  /**
   * Retries the removal of every staging folder an earlier write-back left (R1-DESIGN-011), ended by `end`: at most
   * one, since a write-back is refused while one is left.
   */
  private async retryStaging(space: Space, end: AbortSignal): Promise<void> {
    for (const [folder, state] of [...space.unremoved]) await this.removeStaging(space, folder, state, end);
  }

  /**
   * A copy of the whole space's refusal while it holds a staging folder whose files may have second names in place
   * (R1-DESIGN-011), after a retry of every such folder's removal, ended by `end`; undefined when none is left.
   */
  private async secondNames(space: Space, end: AbortSignal): Promise<string | undefined> {
    await this.retryStaging(space, end);
    for (const [folder, state] of space.unremoved)
      if (state === 'moved')
        return `the staging folder ${folder} of a write-back could not be removed: its files are second names of the written ones, which a copy of the space would hold as hard links`;
    return undefined;
  }

  async remove(channel: string): Promise<void> {
    const space = this.require(channel);
    this.removing.add(channel);
    try {
      await this.removeSpace(space);
    } finally {
      this.removing.delete(channel);
    }
  }

  private async removeSpace(space: Space): Promise<void> {
    const { channel } = space;
    const { runtime, logger } = this.props;
    // Its upload in flight is killed, and a new one refused, before the lock is awaited; its private spaces' calls too.
    space.closing.abort(new Error(`channel ${channel} is stopping`));
    for (const [key, made] of this.privates)
      if (key.startsWith(`${channel}/`)) made.state.closing.abort(new Error(`channel ${channel} is stopping`));
    // Bounded by time alone: the daemon's own stop removes each channel's space after stop() (the channel stops).
    const waitMs = spaceLockWaitMs(space.bounds.entries);
    const lock = await this.lockOf(channel).acquire(waitMs);
    if (!lock.ok) {
      const detail = lockRefusal(lock.why, waitMs);
      logger.error('files.space_remove_failed', { channel, volume: space.volume, error: new Error(detail) });
      throw new FileSpaceRemoveFailed(channel, detail);
    }
    try {
      for (const upload of space.unused.values()) clearTimeout(upload.timer);
      this.spaces.delete(channel);
      this.allowed.delete(channel);
      this.evicting.delete(channel);
      for (const [id, record] of this.returnedById) if (record.channel === channel) this.returnedById.delete(id);
      await runtime.removeContainer(space.holder);
      await runtime.removeVolume(space.volume);
      logger.info('files.space_removed', { channel, volume: space.volume });
      // Its private spaces after it, each as it was made (model-training-team R29).
      for (const [key, made] of [...this.privates].filter(([k]) => k.startsWith(`${channel}/`))) {
        this.privates.delete(key);
        await runtime.removeContainer(made.holder);
        await runtime.removeVolume(made.volume);
        logger.info('files.space_removed', { channel, space: made.name, volume: made.volume });
      }
    } catch (error) {
      // What is left carries the home's label: the daemon's reclaim at its stop or next start removes it (R10a).
      logger.error('files.space_remove_failed', { channel, volume: space.volume, error });
      throw new FileSpaceRemoveFailed(channel, (error as Error).message, { cause: error });
    } finally {
      lock.release();
    }
  }

  stop(): void {
    if (this.stopping.signal.aborted) return;
    this.stopping.abort(new Error('the daemon is stopping'));
    for (const space of this.spaces.values()) for (const upload of space.unused.values()) clearTimeout(upload.timer);
  }

  /** What ends an operation on a space: the daemon's stop, or the space's removal (portal-demo-stop R2). */
  private endOf(space: Space): AbortSignal {
    return AbortSignal.any([this.stopping.signal, space.closing.signal]);
  }

  /** Whether the daemon or the space's channel is stopping: what is left in the space goes with its volume. */
  private ending(space: Space): boolean {
    return this.stopping.signal.aborted || space.closing.signal.aborted;
  }

  /** Why an operation on a space was ended, for its refusal. */
  private endedWhy(space: Space): string {
    return this.stopping.signal.aborted ? 'the daemon is stopping' : `channel ${space.channel} is stopping`;
  }

  /**
   * The space a plugin call reads or writes back (R30): the channel's, or with `name` its private space of that name
   * (model-training-team R29); else why there is none.
   */
  private pluginSpace(channel: string, name: string | undefined): Space | string {
    if (name === undefined) return this.spaces.get(channel) ?? `channel ${channel} has no file space`;
    return this.privates.get(`${channel}/${name}`)?.state ?? `channel ${channel} has no space ${name}`;
  }

  /** The space a save or a restore reads or fills: the channel's, or its team space `name` (R29); thrown when not made. */
  private saveSpace(channel: string, name: string | undefined): Space {
    if (name === undefined) return this.require(channel);
    const made = this.privates.get(`${channel}/${name}`);
    if (made === undefined) throw new Error(`channel ${channel} has no space ${name}`);
    return made.state;
  }

  private require(channel: string): Space {
    const space = this.spaces.get(channel);
    if (space === undefined) throw new Error(`channel ${channel} has no file space`);
    return space;
  }
}

/** A fresh space's root: one `channel/` directory owned 1000:1000, mode 0755 (R10 step 3), and the end blocks. */
function rootArchive(now: Date): AsyncIterable<Uint8Array> {
  return chunksOf([tarEntryHeader('channel', 'directory', 0, Math.floor(now.getTime() / 1_000)), Buffer.alloc(1024)]);
}

/**
 * `chunks`, one after another, as a copy's input. Not a generator (it never awaits anything,
 * @typescript-eslint/require-await): its own AsyncIterator, whose `next()` returns each chunk, then ends — the same
 * values a generator would yield.
 */
function chunksOf(chunks: readonly Uint8Array[]): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: () => {
      let at = 0;
      return {
        next: (): Promise<IteratorResult<Uint8Array>> => {
          const value = chunks[at];
          at += 1;
          return Promise.resolve(value === undefined ? { done: true, value: undefined } : { done: false, value });
        },
      };
    },
  };
}

/**
 * The first place of a staged write-back the space, as measured under the lock, holds as the other kind (the cleanup
 * review's R1-DESIGN-009): a folder where the write puts a file, a non-folder where it puts a folder, or a non-folder
 * where a folder above one of its entries must be. Docker's extraction refuses each part-way through a move, the
 * entries before it applied (github.com/moby/go-archive v0.2.0, which Docker 29.2.1 vendors, read 2026-10-22:
 * Unpack's NoOverwriteDirNonDir checks, "cannot overwrite directory %q with non-directory %q" and "cannot overwrite
 * non-directory %q with directory %q"; an implied parent is made only when nothing is at its path). Undefined when
 * there is none: the move then meets only what an agent changed since the measurement.
 */
function placeConflict(staged: readonly StagedEntry[], kinds: ReadonlyMap<string, ListedKind>): string | undefined {
  for (const { rest, kind } of staged) {
    const parts = rest.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const above = parts.slice(0, i).join('/');
      const held = kinds.get(above);
      if (held !== undefined && held !== 'dir')
        return `the space holds a non-folder at ${above}, which ${rest} is below; nothing was moved`;
    }
    const held = kinds.get(rest);
    if (kind === 'file' && held === 'dir')
      return `the space holds a folder at ${rest}, where the command wrote a file; nothing was moved`;
    if (kind === 'directory' && held !== undefined && held !== 'dir')
      return `the space holds a non-folder at ${rest}, where the command wrote a folder; nothing was moved`;
  }
  return undefined;
}

/** Why a copy into a space (`what`) failed — its bound passed, or docker cp exiting non-zero — or undefined when it did not. */
function copyFailure(what: string, copied: DockerOutcome): string | undefined {
  if (copied.kind === 'timeout') return `${what} did not finish within its bound`;
  if (copied.code !== 0) return `${what} failed: docker cp exited ${String(copied.code)}: ${copied.stderr}`;
  return undefined;
}

/** returnSource's own result, kept to one return shape (sonarjs/function-return-type); unwrapped below. */
type ReturnSourceOutcome =
  { readonly ok: true; readonly value: ReturnSource } | { readonly ok: false; readonly rule: string };

function returnSourceOutcome(path: string): ReturnSourceOutcome {
  const parts = path.split('/');
  if (parts[0] !== '' || parts[1] !== 'channel') return { ok: false, rule: 'not a path in /channel' };
  if (parts.length === 3) {
    const name = present(parts[2], 'parts[2], since parts.length === 3');
    const problem = fileNameProblem(name, { returned: true });
    return problem === undefined ? { ok: true, value: { name } } : { ok: false, rule: `${problem}, or a folder` };
  }
  if (parts.length === 4) {
    const folder = present(parts[2], 'parts[2], since parts.length === 4');
    if (!UPLOAD_FOLDER_PATTERN.test(folder))
      return { ok: false, rule: "a file in a folder that is not an upload's (/channel/upload-<16 hex>/<name>)" };
    const name = present(parts[3], 'parts[3], since parts.length === 4');
    const problem = fileNameProblem(name, { returned: true });
    return problem === undefined ? { ok: true, value: { name, folder } } : { ok: false, rule: problem };
  }
  return { ok: false, rule: 'a path more than one folder deep' };
}

/**
 * The rule a reply's returned path breaks (agent-files R12), or undefined when it is `/channel/<name>` or an upload's
 * `/channel/upload-<16 hex>/<name>`: {@link returnSource}'s own check, exported so that a one-process runner standing in
 * for the daemon (tests/helpers/model-training-twin-run.ts) refuses exactly what the daemon refuses.
 */
export function returnPathRule(path: string): string | undefined {
  const outcome = returnSourceOutcome(path);
  return outcome.ok ? undefined : outcome.rule;
}

/** Where a returned path lies (R12), or the rule it breaks. */
function returnSource(path: string): ReturnSource | string {
  const outcome = returnSourceOutcome(path);
  return outcome.ok ? outcome.value : outcome.rule;
}

/** {@link stagedArchive}'s reader: each entry of a write tar written again under the staging folder, and recorded. */
class StagingWriter implements TarReader {
  private out: Buffer[] = [];
  private pad = 0;

  constructor(
    private readonly folder: string,
    private readonly staged: StagedEntry[],
  ) {}

  /** What was written since the last take, in order. */
  take(): Buffer {
    const all = Buffer.concat(this.out);
    this.out = [];
    return all;
  }

  entry(header: TarHeader): Promise<TarFormatFailure | undefined> {
    const parts = header.name.replace(/\/$/, '').split('/');
    if (parts[0] !== 'channel' || parts.length < 2 || parts.some((p) => p === '' || p === '.' || p === '..'))
      return Promise.resolve({ entry: header.name, detail: 'not under channel/, which the write rules guarantee' });
    const file = header.type === '0' || header.type === '\0';
    if (!file && header.type !== '5')
      return Promise.resolve({
        entry: header.name,
        detail: 'not a folder or a regular file, which the write rules guarantee',
      });
    const rest = parts.slice(1).join('/');
    const kind = file ? 'file' : 'directory';
    this.staged.push({ rest, kind, mtime: header.mtime });
    this.out.push(tarEntryHeader(`channel/${this.folder}/${rest}`, kind, header.size, header.mtime));
    this.pad = padOf(header.size);
    return Promise.resolve(undefined);
  }

  data(chunk: Buffer): Promise<void> {
    this.out.push(chunk);
    return Promise.resolve();
  }

  entryEnd(): Promise<undefined> {
    this.out.push(Buffer.alloc(this.pad));
    return Promise.resolve(undefined);
  }

  end(): Promise<void> {
    this.out.push(Buffer.alloc(1024));
    return Promise.resolve();
  }
}

/** What a returned file's copy-out is held to, beside being one regular file (R12; film-crew R32). */
interface ReturnRules {
  /** The largest file the space returns: its `fileBytes`. */
  readonly maxBytes: number;
  /** Called once the file's entry is accepted, before any of its bytes. */
  readonly onFile?: () => void;
  /** The size the file must have (a download's record, R12a): any other is refused at its entry, before onFile. */
  readonly expectSize?: number;
}

/**
 * Reads a returned file's copy-out (R12): exactly one regular file named `<name>` — or, for an attachment, the folder's
 * directory entry first and `<folder>/<name>` as a regular file among its entries — of at most `rules.maxBytes`; a
 * link, a hard link, a special file, a missing file or a second file is refused by TarNormaliser's entry rules.
 */
class ReturnReader implements TarReader {
  private found: { size: number; hash: ReturnType<typeof createHash> } | undefined;
  private inFile = false;
  private entries = 0;
  private done: { size: number; sha256: string } | undefined;

  constructor(
    private readonly source: ReturnSource,
    private readonly onData: (chunk: Buffer) => Promise<void>,
    private readonly rules: ReturnRules,
  ) {}

  /**
   * entry()'s own decision of what this entry is for the source it reads (folder-less, or an attachment's folder
   * and its one file within it), pulled out to keep that method's complexity down: an error naming the rule it
   * breaks, a non-matching entry to skip (read past, not recorded), or the one entry to record as found.
   */
  private entryPlacement(
    name: string,
    regular: boolean,
    header: TarHeader,
  ):
    | { readonly kind: 'error'; readonly failure: TarFormatFailure }
    | { readonly kind: 'skip' }
    | { readonly kind: 'record' } {
    if (this.source.folder === undefined) {
      if (this.entries > 1) return { kind: 'error', failure: { entry: name, detail: 'more than one entry' } };
      if (!regular || name !== this.source.name)
        return { kind: 'error', failure: { entry: name, detail: 'not a regular file' } };
      return { kind: 'record' };
    }
    if (this.entries === 1) {
      if (name === this.source.folder && header.type === '5') return { kind: 'skip' };
      return { kind: 'error', failure: { entry: name, detail: "the upload's folder is not a folder" } };
    }
    if (!regular || name !== `${this.source.folder}/${this.source.name}`) return { kind: 'skip' };
    if (this.found !== undefined)
      return { kind: 'error', failure: { entry: name, detail: 'more than one entry of that name' } };
    return { kind: 'record' };
  }

  entry(header: TarHeader): Promise<TarFormatFailure | undefined> {
    this.entries += 1;
    const name = header.name.replace(/\/$/, '');
    const regular = header.type === '0' || header.type === '\0';
    if (!regular && header.type !== '5')
      return Promise.resolve({ entry: name, detail: 'a link, a hard link or a special file is never returned' });
    const placement = this.entryPlacement(name, regular, header);
    if (placement.kind === 'error') return Promise.resolve(placement.failure);
    if (placement.kind === 'skip') return Promise.resolve(undefined);
    const { maxBytes, expectSize } = this.rules;
    if (header.size > maxBytes) return Promise.resolve({ entry: name, detail: `over ${String(maxBytes)} bytes` });
    if (expectSize !== undefined && header.size !== expectSize)
      return Promise.resolve({
        entry: name,
        detail: `the file changed since the reply: ${String(header.size)} bytes, not ${String(expectSize)}`,
      });
    this.found = { size: header.size, hash: createHash('sha256') };
    this.inFile = true;
    this.rules.onFile?.();
    return Promise.resolve(undefined);
  }

  async data(chunk: Buffer): Promise<void> {
    if (!this.inFile || this.found === undefined) return;
    this.found.hash.update(chunk);
    await this.onData(chunk);
  }

  entryEnd(): Promise<undefined> {
    if (this.inFile && this.found !== undefined)
      this.done = { size: this.found.size, sha256: this.found.hash.digest('hex') };
    this.inFile = false;
    return Promise.resolve(undefined);
  }

  end(): Promise<void> {
    return Promise.resolve();
  }

  result(): { ok: true; size: number; sha256: string } | { ok: false; rule: string } {
    return this.done === undefined ? { ok: false, rule: 'no such file in the space' } : { ok: true, ...this.done };
  }
}

/**
 * R8b's scan of one upload's files for asha's own secrets. Per file: the last `h` bytes received so far are held back
 * — `h` the longest value's length less one — and searched with each new chunk for each value before any byte of the
 * chunk passes on; all but the last `h` bytes then pass. So a value split across chunks is found, and no byte of an
 * occurrence passes. It adds no await, timer or file read, and makes no copy of a value but the bytes it searches for.
 */
export class SecretScan {
  private readonly needles: readonly { readonly which: string; readonly bytes: Buffer }[];
  private readonly hold: number;

  constructor(secrets: readonly OwnSecret[]) {
    this.needles = secrets.map((s) => ({ which: s.which, bytes: Buffer.from(s.value, 'utf8') }));
    this.hold = this.needles.reduce((n, s) => Math.max(n, s.bytes.byteLength - 1), 0);
  }

  /** A fresh search for one file: `push` each chunk (the bytes to pass on, or the secret found), then `end`. */
  file(): { push(chunk: Buffer): Buffer | string; end(): Buffer } {
    let held: Buffer = Buffer.alloc(0);
    const { needles, hold } = this;
    // push()'s own result, kept to one return shape (sonarjs/function-return-type); unwrapped in push() below.
    const pushOutcome = (
      window: Buffer,
    ): { readonly kind: 'found'; readonly which: string } | { readonly kind: 'passed'; readonly bytes: Buffer } => {
      for (const needle of needles)
        if (window.indexOf(needle.bytes) >= 0) return { kind: 'found', which: needle.which };
      if (window.byteLength <= hold) {
        held = Buffer.from(window);
        return { kind: 'passed', bytes: Buffer.alloc(0) };
      }
      held = Buffer.from(window.subarray(window.byteLength - hold));
      return { kind: 'passed', bytes: window.subarray(0, window.byteLength - hold) };
    };
    return {
      push: (chunk) => {
        const window = held.byteLength === 0 ? chunk : Buffer.concat([held, chunk]);
        const outcome = pushOutcome(window);
        return outcome.kind === 'found' ? outcome.which : outcome.bytes;
      },
      end: () => {
        const rest = held;
        held = Buffer.alloc(0);
        return rest;
      },
    };
  }
}

/** A request body read in pieces, each read bounded by UPLOAD_STALL_MS of silence (R3a). */
export class BodyReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private leftover: Buffer = Buffer.alloc(0);
  private pending: Promise<IteratorResult<Uint8Array>> | undefined;
  private ended = false;
  /** Why the body ended early, when reading it failed (the client hung up): the upload's refusal says so. */
  failure: string | undefined;

  constructor(body: AsyncIterable<Uint8Array>) {
    this.iterator = body[Symbol.asyncIterator]();
  }

  /** Puts bytes back in front (what follows the manifest's line). */
  unread(bytes: Buffer): void {
    this.leftover = bytes.length === 0 ? this.leftover : Buffer.concat([bytes, this.leftover]);
  }

  /** Bytes pulled from the body so far, however they were used. */
  private read = 0;

  /**
   * drain()'s own classification of an iterator that is done, used at both of its exits for one: ended cleanly, or
   * how a failed read looks from the drain's own end — `closed` when the daemon's own stop closed it, else
   * `hung_up`. A method, not drain()'s own nested ternary twice over (sonarjs/no-nested-conditional).
   */
  private endedOutcome(stopping: () => boolean): 'ended' | 'closed' | 'hung_up' {
    if (this.failure === undefined) return 'ended';
    return stopping() ? 'closed' : 'hung_up';
  }

  /**
   * Reads the rest of the body and discards it (R8b), through this reader's iterator: until it ends, a read fails
   * (`closed` when `stopping()`, else `hung_up`), a read stalls for UPLOAD_STALL_MS, the body read in all passes
   * `maxTotal`, or `maxMs` pass. Returns how it ended and the bytes this drain read.
   */
  async drain(limits: {
    readonly maxTotal: number;
    readonly maxMs: number;
    readonly stopping: () => boolean;
    readonly closed: Promise<void>;
  }): Promise<{ readonly outcome: DrainOutcome; readonly bytes: number }> {
    // What the upload already pulled and left unread is discarded; `bytes` counts what the drain itself reads.
    const bytes = 0;
    this.leftover = Buffer.alloc(0);
    if (this.read > limits.maxTotal) return { outcome: 'over_bound', bytes };
    if (this.ended) return { outcome: this.endedOutcome(limits.stopping), bytes };
    let timer: NodeJS.Timeout | undefined;
    const overTime = new Promise<'over_time'>((resolve) => {
      timer = setTimeout(() => {
        resolve('over_time');
      }, limits.maxMs);
    });
    // The client hung up, or the daemon's stop closed every connection (closeServer's closeAllConnections).
    const closed = limits.closed.then(() => 'closed' as const);
    try {
      return await this.drainLoop(limits, overTime, closed, bytes);
    } finally {
      clearTimeout(timer);
    }
  }

  /** drain()'s own read loop, pulled out to keep that method's complexity down. */
  private async drainLoop(
    limits: { readonly maxTotal: number; readonly stopping: () => boolean },
    overTime: Promise<'over_time'>,
    closed: Promise<'closed'>,
    startBytes: number,
  ): Promise<{ readonly outcome: DrainOutcome; readonly bytes: number }> {
    let bytes = startBytes;
    for (;;) {
      const next = await Promise.race([this.next(), overTime, closed]);
      if (next === 'over_time') return { outcome: 'over_time', bytes };
      if (next === 'closed') return { outcome: limits.stopping() ? 'closed' : 'hung_up', bytes };
      if (next === 'stalled') return { outcome: 'stalled', bytes };
      if (next.done === true) {
        this.ended = true;
        return { outcome: this.endedOutcome(limits.stopping), bytes };
      }
      bytes += next.value.byteLength;
      if (this.read > limits.maxTotal) return { outcome: 'over_bound', bytes };
    }
  }

  /** Up to `max` bytes, or the body's end, or 'stalled' when none came for UPLOAD_STALL_MS. */
  async take(max: number): Promise<Buffer | 'end' | 'stalled'> {
    if (this.leftover.length === 0) {
      if (this.ended) return 'end';
      const next = await this.next();
      if (next === 'stalled') return 'stalled';
      if (next.done === true) {
        this.ended = true;
        return 'end';
      }
      this.leftover = Buffer.from(next.value);
      if (this.leftover.length === 0) return this.take(max);
    }
    const out = this.leftover.subarray(0, max);
    this.leftover = this.leftover.subarray(out.length);
    return out;
  }

  private async next(): Promise<IteratorResult<Uint8Array> | 'stalled'> {
    // A body whose reading fails (the client hung up mid-request) has ended short: the upload is refused body_short.
    this.pending ??= this.iterator.next().catch((error: unknown): IteratorResult<Uint8Array> => {
      this.failure = error instanceof Error ? error.message : String(error);
      return { done: true, value: undefined };
    });
    let timer: NodeJS.Timeout | undefined;
    const stalled = new Promise<'stalled'>((resolve) => {
      timer = setTimeout(() => {
        resolve('stalled');
      }, UPLOAD_STALL_MS);
    });
    try {
      const result = await Promise.race([this.pending, stalled]);
      if (result !== 'stalled') {
        this.pending = undefined;
        if (result.done !== true) this.read += result.value.byteLength;
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** What readManifest and its own helpers return on a problem. */
type ManifestProblem = {
  readonly ok: false;
  readonly reason: 'bad_manifest' | 'body_stalled';
  readonly detail: string;
  readonly name?: string;
};

/** readManifest's own read of its one line, pulled out to keep that function's complexity down. */
async function readManifestLine(
  body: BodyReader,
): Promise<{ readonly ok: true; readonly line: Buffer } | ManifestProblem> {
  let line = Buffer.alloc(0);
  for (;;) {
    const chunk = await body.take(MANIFEST_MAX_BYTES);
    if (chunk === 'stalled')
      return { ok: false, reason: 'body_stalled', detail: `no body bytes for ${String(UPLOAD_STALL_MS)} ms` };
    if (chunk === 'end')
      return { ok: false, reason: 'bad_manifest', detail: 'the body ended before its manifest line did' };
    line = Buffer.concat([line, chunk]);
    const newline = line.indexOf(0x0a);
    if (newline >= 0) {
      if (newline + 1 > MANIFEST_MAX_BYTES)
        return {
          ok: false,
          reason: 'bad_manifest',
          detail: `the manifest line is over ${String(MANIFEST_MAX_BYTES)} bytes`,
        };
      body.unread(line.subarray(newline + 1));
      return { ok: true, line: line.subarray(0, newline) };
    }
    if (line.length >= MANIFEST_MAX_BYTES)
      return {
        ok: false,
        reason: 'bad_manifest',
        detail: `the manifest line is over ${String(MANIFEST_MAX_BYTES)} bytes`,
      };
  }
}

/** readManifest's own validation of one manifest entry, pulled out to keep that function's complexity down. */
function validateManifestEntry(
  entry: unknown,
): { readonly ok: true; readonly value: UploadManifestEntry } | ManifestProblem {
  const e = entry as Record<string, unknown> | null;
  if (
    typeof e !== 'object' ||
    e === null ||
    Array.isArray(e) ||
    Object.keys(e).sort(byCodeUnit).join() !== 'name,sha256,size'
  ) {
    return { ok: false, reason: 'bad_manifest', detail: 'each file of the manifest is exactly {name, size, sha256}' };
  }
  const { name, size, sha256 } = e as { name: unknown; size: unknown; sha256: unknown };
  if (typeof name !== 'string') return { ok: false, reason: 'bad_manifest', detail: 'a name is not a string' };
  const problem = fileNameProblem(name, { returned: false });
  if (problem !== undefined) return { ok: false, reason: 'bad_manifest', detail: problem, name };
  // No largest size (R3a as amended 2026-12-07, the owner: "it should not have any such limit"): the space's disk is
  // the bound, checked when the space is measured.
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    return { ok: false, reason: 'bad_manifest', detail: `${name}'s size is not a whole number of bytes from 0`, name };
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256))
    return { ok: false, reason: 'bad_manifest', detail: `${name}'s sha256 is not 64 lowercase hex characters`, name };
  return { ok: true, value: { name, size, sha256 } };
}

/** The manifest's line (R3a): checked whole before a byte of any file is read. */
export async function readManifest(
  body: BodyReader,
): Promise<{ readonly ok: true; readonly files: readonly UploadManifestEntry[] } | ManifestProblem> {
  const read = await readManifestLine(body);
  if (!read.ok) return read;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.line.toString('utf8'));
  } catch {
    return { ok: false, reason: 'bad_manifest', detail: 'the manifest line is not JSON' };
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > MAX_FILES_PER_MESSAGE) {
    return {
      ok: false,
      reason: 'bad_manifest',
      detail: `the manifest is a list of 1 to ${String(MAX_FILES_PER_MESSAGE)} files`,
    };
  }
  const files: UploadManifestEntry[] = [];
  for (const entry of parsed as unknown[]) {
    const validated = validateManifestEntry(entry);
    if (!validated.ok) return validated;
    files.push(validated.value);
  }
  return { ok: true, files };
}

/** Why a space's lock was not granted within `waitMs`, for a creation's, fill's or removal's failure (spaceLockWaitMs). */
function lockRefusal(why: 'timeout' | 'aborted', waitMs: number): string {
  return why === 'timeout' ? `the space's lock was busy past ${String(waitMs)} ms` : 'the daemon is stopping';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
