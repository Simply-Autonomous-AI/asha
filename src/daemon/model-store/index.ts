// The model cache. Content-addressed: a catalogue entry's files live in
// <modelsDir>/sha256-<tree digest>/, where the tree digest covers every file's
// path and sha256. Only this module writes there. Downloads land in the entry's
// resume folder, `.resume-<the cache folder>`, written only under that folder's
// lock (docs/plans/archive/model-builds.md R16): each file to `<path>.part`, renamed to
// `<path>` once it is whole and verified, so a verified file survives a failure,
// a kill or a power loss, and a part file is continued by a ranged request. The
// folder is promoted by one atomic rename — so a cache folder that exists is
// complete (PRINCIPLES §13: write to a name nobody else holds; promote on success).

import { createHash, randomBytes, type Hash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { finished } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';

import type { CatalogueEntry, CatalogueFile } from '../definitions/index.js';
import type { Logger } from '../log.js';
import { LockHeld, acquirePidLock } from '../process/index.js';
import { present } from '../../shared/assert-present.js';
import { byCodeUnit, byKey } from '../../shared/order.js';

export interface CachedModel {
  /** Directory holding every catalogue file, under its catalogue path. */
  readonly dir: string;
  /** Absolute path of the weights file. */
  readonly weightsPath: string;
  /**
   * `cached`: the folder was in the cache already; `downloaded`: it was not, and this ensure waited for its download. An
   * ensure that shared another in flight (R2-SEM-088) is given that call's status, so the second of two launches
   * waiting on one download is told `downloaded` too: the folder was not in the cache when it asked, and it waited for
   * the download as the first did. The supervisor streams it as its `model` launch phase's detail (`<id> cached`,
   * `<id> downloaded`: prepareModels in src/daemon/agents/index.ts), and the decider's install prints it for each
   * weights entry and counts `cached` as already installed (ensureWeights in src/daemon/decider/install.ts); nothing
   * else reads it.
   */
  readonly status: 'cached' | 'downloaded';
}

/** A download's progress (host-pack-auto-install R3): at each file's start, and at every whole GiB it receives. */
interface DownloadProgress {
  readonly model: string;
  readonly path: string;
  readonly received: number;
  readonly total: number;
}

/** What an ensure may be given beyond its entry (host-pack-auto-install R3, R8). */
export interface EnsureOptions {
  /** Aborts the download in flight and every file after it; the ensure rejects with the signal's reason. */
  readonly signal?: AbortSignal;
  /** Told of the download's progress; an ensure that shares another's download is told nothing. */
  readonly progress?: (progress: DownloadProgress) => void;
  /**
   * Told each line of a large download's `model` launch phase (R17), in order: the one before its first byte, then one
   * at each whole `progressUnitBytes` written; nothing for a download of fewer than `largeDownloadBytes`.
   */
  readonly events?: (detail: string) => void;
}

export interface ModelStore {
  ensure(entry: CatalogueEntry, options?: EnsureOptions): Promise<CachedModel>;
  /**
   * The entry's folder when it is in the cache whole, as `ensure` would answer it `cached`; undefined when it is not.
   * Never downloads, never takes a lock: a remote caller's check that its model is installed and verified
   * (the web plan cloud-connect-inference, R40). A folder of the wrong size throws ModelCacheCorrupt, as `ensure` does.
   */
  installed(entry: CatalogueEntry): Promise<CachedModel | undefined>;
}

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
/** What a download must leave free on the models folder's volume beyond its own bytes (R15). */
const FREE_MARGIN_BYTES = 8 * GIB;
/** R17's two defaults: a download this large or larger is announced; and the unit of its progress events. */
const LARGE_DOWNLOAD_BYTES = 20 * GIB;
const PROGRESS_UNIT_BYTES = GIB;
/** The smallest file whose download sets the rate an estimate is made from (R17). */
const RATE_FILE_MIN_BYTES = 64 * MIB;
/** A resume folder untouched for longer than this, with its lock free, is removed (R16). */
const RESUME_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MS_PER_S = 1000;
const S_PER_MIN = 60;
const MIN_PER_H = 60;
const HTTP_PARTIAL = 206;
const HTTP_OK = 200;

export type FetchFailureReason =
  | 'http_status'
  | 'stalled'
  | 'network'
  | 'write'
  | 'size_mismatch'
  /** R15: the volume lacks the bytes still to fetch and 8 GiB more. */
  | 'insufficient_disk'
  /** R16: a part file continued by a ranged request whose whole has another sha256; deleted, not retried. */
  | 'resumed_digest_mismatch';

/** A file could not be downloaded. */
export class ModelFetchFailed extends Error {
  constructor(
    readonly url: string,
    readonly reason: FetchFailureReason,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`downloading ${url} failed (${reason}): ${detail}`, options);
    this.name = 'ModelFetchFailed';
  }
}

/** A downloaded file's sha256 is not the pinned one. Never retried. */
export class ModelDigestMismatch extends Error {
  constructor(
    readonly path: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`${path}: sha256 ${actual} does not match the pinned ${expected}`);
    this.name = 'ModelDigestMismatch';
  }
}

/**
 * A cached model's folder that does not hold every catalogue file at its pinned size: a file missing, or cut short.
 * Never repaired by the store, which never removes a cached folder: it is the user's to remove, and the next launch
 * downloads it again.
 */
export class ModelCacheCorrupt extends Error {
  constructor(
    readonly dir: string,
    readonly path: string,
    readonly expected: number,
    /** Its size on disk; undefined when it is missing. */
    readonly actual: number | undefined,
  ) {
    const found = actual === undefined ? 'missing' : `${String(actual)} bytes`;
    super(
      `${join(dir, path)}: ${found}, pinned size is ${String(expected)}: the cached model is incomplete; remove ${dir} and it is downloaded again`,
    );
    this.name = 'ModelCacheCorrupt';
  }
}

/**
 * A staging folder, as ensure names one (host-pack-auto-install R9): `.staging-<pid>-<the cache folder>-<12 hex>`, so the
 * sweep can tell a live download's from a dead one's — never the decider's `.staging-decider-<12 hex>` or a venv's
 * `.staging-python-…`.
 */
const STAGING = /^\.staging-(\d+)-sha256-[0-9a-f]{64}-[0-9a-f]{12}$/;
/**
 * A staging folder as an asha before R9 named one (`.staging-0123456789ab`, never `.staging-decider-0123456789ab`): no pid
 * to ask. Such an asha may still be installed and sharing the cache, and downloads only while it holds LEGACY_LOCK.
 */
const OLD_STAGING = /^\.staging-[0-9a-f]{12}$/;
/** The cache-wide lock an asha before R9 downloads under, which the decider's install still takes. */
const LEGACY_LOCK = '.lock';
/** An entry's resume folder (R16): `.resume-<the cache folder>`. */
const RESUME = /^\.resume-(sha256-[0-9a-f]{64})$/;

/** sha256 over the sorted `path\0sha256\n` lines of an entry's files. */
export function treeDigest(files: readonly CatalogueFile[]): string {
  const lines = [...files]
    .sort(byKey('path'))
    .map((f) => `${f.path}\0${f.sha256}\n`)
    .join('');
  return createHash('sha256').update(lines).digest('hex');
}

export interface HuggingFaceModelStoreProps {
  readonly modelsDir: string;
  /** e.g. https://huggingface.co — files are fetched from <base>/<repo>/resolve/<revision>/<path>. */
  readonly baseUrl: string;
  readonly fetch: typeof fetch;
  readonly logger: Logger;
  /** Abort a download that delivers no bytes for this long. Bounds inactivity, not size. */
  readonly stallTimeoutMs: number;
  /** The daemon's own pid, written into the lock file. */
  readonly pid: number;
  /** Whether a pid is a live process — injected so the stale-lock path is testable. */
  readonly isAlive: (pid: number) => boolean;
  /** The bytes between two progress reports of one file (host-pack-auto-install R3): 1 GiB unless given. */
  readonly progressStepBytes?: number;
  /** The free bytes of the volume holding a path (R15): `volumeFreeBytes`, injected as `isAlive` is. */
  readonly freeBytes: (path: string) => Promise<number>;
  /** The clock: milliseconds since the epoch (R16's 30 days, R17's rate). */
  readonly now: () => number;
  /** `ASHA_HOME/model-fetch-rate.json`: `{"bytesPerSecond": <number>, "at": "<ISO time>"}` (R17). */
  readonly rateFile: string;
  /** A download of this many bytes still to fetch, or more, is announced in events (R17): 20 GiB unless given. */
  readonly largeDownloadBytes?: number;
  /** The unit of a large download's progress events (R17): 1 GiB unless given. */
  readonly progressUnitBytes?: number;
  /**
   * Hashes the bytes a part file holds, before it is continued (R16); `partHash`, a read of the file, unless given — a
   * test's seam, to show the read is no part of the stall bound.
   */
  readonly hashPart?: (path: string) => Promise<Hash>;
}

/** The free bytes of the volume holding `path`, as statfs(2) gives them to an unprivileged process. */
export async function volumeFreeBytes(path: string): Promise<number> {
  const volume = await statfs(path);
  return volume.bavail * volume.bsize;
}

/** What an attempt holds of a file before it fetches (R16): verified and kept, or the bytes of its part file. */
type Held = { readonly kept: true } | { readonly kept: false; readonly partBytes: number };

export class HuggingFaceModelStore implements ModelStore {
  /** Each ensureFolder call in flight, by the folder it fills: the cache folder is what makes two entries one download. */
  private readonly inFlight = new Map<string, Promise<CachedModel['status']>>();

  constructor(private readonly props: HuggingFaceModelStoreProps) {}

  /**
   * The entry's folder in the cache, downloaded into it first when it is not there (ensureFolder). An ensure of a folder
   * that another ensure of this store is still filling shares that call (debt D3's first part, R2-SEM-088): it neither
   * takes the lock nor fetches, and settles as that call does, with its status or the very same error. The sharing ends
   * as that call settles: a later ensure looks at the cache afresh, so a failed download is tried again. An ensure that
   * must download while the lock is held — by this daemon's download of another entry, or by another process — still
   * fails with LockHeld at once (the rest of debt D3).
   */
  async ensure(entry: CatalogueEntry, options: EnsureOptions = {}): Promise<CachedModel> {
    const dir = join(this.props.modelsDir, `sha256-${treeDigest(entry.files)}`);
    // Looked up and set before the first await, so no second call can begin between the two.
    let filling = this.inFlight.get(dir);
    if (filling === undefined) {
      filling = this.ensureFolder(entry, dir, options).finally(() => {
        this.inFlight.delete(dir);
      });
      this.inFlight.set(dir, filling);
    }
    return { dir, weightsPath: join(dir, entry.weights), status: await filling };
  }

  async installed(entry: CatalogueEntry): Promise<CachedModel | undefined> {
    const dir = join(this.props.modelsDir, `sha256-${treeDigest(entry.files)}`);
    // A folder still being filled is not installed yet: its rename into the cache is the download's last step.
    if (!(await this.cached(entry, dir))) return undefined;
    return { dir, weightsPath: join(dir, entry.weights), status: 'cached' };
  }

  /**
   * ensure's work for `dir`: `cached` when it is in the cache; else downloaded into it under the folder's own lock,
   * `downloaded`. The lock is the folder's alone (host-pack-auto-install R9): a download of one model never refuses
   * another's, in this daemon or any process sharing the cache; a second process's download of the same folder still
   * fails LockHeld at once (the rest of debt D3).
   */
  private async ensureFolder(
    entry: CatalogueEntry,
    dir: string,
    options: EnsureOptions,
  ): Promise<CachedModel['status']> {
    if (await this.cached(entry, dir)) {
      // R16's 30-day sweep runs "at the next ensure of any entry": one served from the cache too, which takes no lock
      // of its own — each stale folder's own lock is taken for its removal.
      await this.removeStaleResumes();
      return 'cached';
    }

    await mkdir(this.props.modelsDir, { recursive: true });
    const folder = basename(dir);
    const release = await acquirePidLock({
      file: join(this.props.modelsDir, `.lock-${folder}`),
      pid: this.props.pid,
      isAlive: this.props.isAlive,
      logger: this.props.logger,
    });
    try {
      await this.removeLeftovers();
      // acquirePidLock never waits: a live holder is LockHeld (debt D3), and this store's own second ensure of the
      // entry shares the first. So this matters only if another process finished the download between the first
      // look at the cache and the taking of the lock.
      if (await this.cached(entry, dir)) return 'cached';
      // The resume folder (R16) is kept on every failure: what it holds verified is not fetched again.
      const resume = join(this.props.modelsDir, `.resume-${folder}`);
      options.signal?.throwIfAborted();
      const held = await this.held(entry, resume);
      const toFetch = entry.files.filter((_, i) => !(held[i]?.kept ?? false));
      const need = entry.files.reduce((sum, file, i) => sum + remainingBytes(file, held[i]), 0);
      const free = await this.props.freeBytes(this.props.modelsDir);
      if (free < need + FREE_MARGIN_BYTES)
        throw new ModelFetchFailed(
          `${this.props.baseUrl}/${entry.repo}/resolve/${entry.revision}`,
          'insufficient_disk',
          `insufficient_disk: ${String(need)} bytes still to fetch and ${String(free)} bytes free on the volume of ${this.props.modelsDir}; ${String(need + FREE_MARGIN_BYTES)} are needed, 8 GiB beyond the download`,
        );
      const written = await this.largeDownload(entry.id, need, toFetch.length, free, options);
      // Each file is synced to disk as it is closed (download's `flush`) and renamed from its part file; then every
      // folder of the resume tree, deepest first, so that its entries are on disk before the rename names it complete;
      // then the rename itself, in modelsDir (R2-DESIGN-016: none was, and a power loss could leave a promoted folder
      // of unwritten weights).
      for (const [i, file] of entry.files.entries()) {
        const before = held[i];
        if (before === undefined || before.kept) continue;
        options.signal?.throwIfAborted();
        await this.download(entry, file, resume, before.partBytes, options, written);
      }
      for (const sub of stagingFolders(resume, entry.files)) await syncFolder(sub);
      await rename(resume, dir);
      await syncFolder(this.props.modelsDir);
      this.props.logger.info('model.downloaded', { model: entry.id, dir });
      return 'downloaded';
    } finally {
      await release();
    }
  }

  /**
   * Whether `dir`, the entry's folder, is in the cache: false when it is absent; true, logged `model.cache_hit`, when
   * every catalogue file is there at its pinned size; and ModelCacheCorrupt when one is missing or of another size.
   * Sizes, not hashes: every file was verified against its sha256 before the folder was promoted, synced to disk, by
   * this store alone (rules/models.md), and hashing the weights again would add seconds to every launch (2.0 s for a
   * 5,198,911,904-byte GGUF on an M4 Pro, 2026-10-23). A size still catches what a power loss or a hand can leave: a
   * file missing or cut short (macOS's fsync flushes to the drive, not past the drive's own cache: fsync(2)).
   */
  private async cached(entry: CatalogueEntry, dir: string): Promise<boolean> {
    if (!(await exists(dir))) return false;
    for (const file of entry.files) {
      const size = await sizeOf(join(dir, file.path));
      if (size !== file.size) throw new ModelCacheCorrupt(dir, file.path, file.size, size);
    }
    this.props.logger.info('model.cache_hit', { model: entry.id, dir });
    return true;
  }

  /**
   * Removes every staging folder a download left when it was killed or crashed before its own removal ran (R2-DESIGN-015:
   * gigabytes, hidden, forever), each logged `model.staging_removed` at warn. A staging folder names its writer's pid
   * (host-pack-auto-install R9): one whose pid is alive is a download in flight, under another folder's lock, and is
   * left alone. One in the name an asha before R9 used has no pid: that asha, still installed beside this one, writes
   * it only while holding the cache-wide LEGACY_LOCK, so it is swept only while this store holds that lock, taken
   * without waiting; while another holds it they are all left, for a later sweep (the code review's R1-DESIGN-002).
   */
  private async removeLeftovers(): Promise<void> {
    const names = (await readdir(this.props.modelsDir)).sort(byCodeUnit);
    const releaseLegacy = names.some((name) => OLD_STAGING.test(name)) ? await this.takeLegacyLock() : undefined;
    try {
      for (const name of names) {
        const ours = STAGING.exec(name);
        const dead =
          ours === null ? releaseLegacy !== undefined && OLD_STAGING.test(name) : !this.props.isAlive(Number(ours[1]));
        if (!dead) continue;
        const path = join(this.props.modelsDir, name);
        await rm(path, { recursive: true, force: true });
        this.props.logger.warn('model.staging_removed', { path });
      }
    } finally {
      await releaseLegacy?.();
    }
    await this.removeStaleResumes(names);
  }

  /** Every stale resume folder of the models folder removed (R16), `names` its listing when the caller has one. */
  private async removeStaleResumes(names?: readonly string[]): Promise<void> {
    for (const name of names ?? (await readdir(this.props.modelsDir)).sort(byCodeUnit)) {
      const resume = RESUME.exec(name);
      if (resume !== null) await this.removeStaleResume(name, present(resume[1], "the resume folder's cache folder"));
    }
  }

  /**
   * A resume folder whose newest file is more than 30 days old and whose lock is free, removed and logged
   * `model.resume_removed` at warn with its size (R16). Its lock is taken, without waiting, for the removal; one held
   * by a live process — this ensure's own folder's included — is left. Its age is read again once the lock is taken,
   * so a folder used and released in between is kept (the short review's R1-RELIABILITY-004, D222); and a folder or
   * file gone while it is read — renamed by a download in flight, promoting it — is no stale folder (R1-RELIABILITY-002).
   */
  private async removeStaleResume(name: string, folder: string): Promise<void> {
    const path = join(this.props.modelsDir, name);
    if ((await this.resumeAge(path)) === undefined) return;
    let release: () => Promise<void>;
    try {
      release = await acquirePidLock({
        file: join(this.props.modelsDir, `.lock-${folder}`),
        pid: this.props.pid,
        isAlive: this.props.isAlive,
        logger: this.props.logger,
      });
    } catch (error) {
      if (error instanceof LockHeld) return;
      throw error;
    }
    try {
      const bytes = await this.resumeAge(path);
      if (bytes === undefined) return;
      await rm(path, { recursive: true, force: true });
      this.props.logger.warn('model.resume_removed', { path, bytes });
    } finally {
      await release();
    }
  }

  /**
   * The bytes a resume folder holds when its newest file — or the folder itself, when it is empty, made by a download
   * that wrote nothing yet — is more than 30 days old (R16); undefined when it is newer, or gone while it was read.
   */
  private async resumeAge(path: string): Promise<number | undefined> {
    let files: { size: number; mtimeMs: number }[];
    let own: number;
    try {
      files = await filesIn(path);
      own = (await stat(path)).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const newest = Math.max(own, ...files.map((file) => file.mtimeMs));
    if (this.props.now() - newest <= RESUME_MAX_AGE_MS) return undefined;
    return files.reduce((sum, file) => sum + file.size, 0);
  }

  /**
   * What the resume folder holds of each file (R16): a `<path>` of the pinned size and sha256 is kept; one that is not
   * is deleted, logged `model.resume_file_corrupt` at warn, and fetched again; else its `<path>.part`'s bytes, none for
   * a part file longer than the pinned size.
   */
  private async held(entry: CatalogueEntry, resume: string): Promise<Held[]> {
    const held: Held[] = [];
    for (const file of entry.files) {
      const path = join(resume, file.path);
      const size = await sizeOf(path);
      if (size !== undefined) {
        if (size === file.size && (await fileSha256(path)) === file.sha256) {
          held.push({ kept: true });
          continue;
        }
        await rm(path, { force: true });
        this.props.logger.warn('model.resume_file_corrupt', { model: entry.id, path: file.path, size });
      }
      const part = `${path}.part`;
      const partBytes = (await sizeOf(part)) ?? 0;
      // A part file longer than the pinned size cannot be continued: it is fetched from its first byte, replacing it.
      held.push({ kept: false, partBytes: partBytes > file.size ? 0 : partBytes });
    }
    return held;
  }

  /**
   * R17's events for a download of `need` bytes still to fetch in `files` files: when it is `largeDownloadBytes` or
   * more, the line before its first byte, sent here; and the counter each file's bytes are told to, which sends one line
   * at each whole `progressUnitBytes` written. A smaller download's counter sends nothing.
   */
  private async largeDownload(
    id: string,
    need: number,
    files: number,
    free: number,
    options: EnsureOptions,
  ): Promise<(bytes: number) => void> {
    const send = options.events;
    if (send === undefined || need < (this.props.largeDownloadBytes ?? LARGE_DOWNLOAD_BYTES)) return () => undefined;
    const unit = this.props.progressUnitBytes ?? PROGRESS_UNIT_BYTES;
    const gib = (bytes: number): string => (unit < GIB ? (bytes / GIB).toFixed(1) : String(Math.round(bytes / GIB)));
    const rate = await this.rate();
    const estimate = rate === undefined ? 'no estimate yet' : `about ${hoursAndMinutes(need / rate)}`;
    send(`${id}: downloading ${gib(need)} GiB in ${String(files)} files; ${gib(free)} GiB free; ${estimate}`);
    let done = 0;
    let next = unit;
    return (bytes) => {
      done += bytes;
      while (done >= next && next <= need) {
        send(`${id}: ${gib(next)} of ${gib(need)} GiB`);
        next += unit;
      }
    };
  }

  /** The rate file's bytes a second (R17), or undefined when it is absent; one that does not parse is logged and read as absent. */
  private async rate(): Promise<number | undefined> {
    let text: string;
    try {
      text = await readFile(this.props.rateFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      const parsed = JSON.parse(text) as { bytesPerSecond?: unknown };
      const value = parsed.bytesPerSecond;
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
        throw new Error('bytesPerSecond is not a positive number');
      return value;
    } catch (error) {
      this.props.logger.error('model.fetch_rate_unreadable', { path: this.props.rateFile, error });
      return undefined;
    }
  }

  /** The rate file written through a run-unique temporary file and a rename (R17). */
  private async writeRate(bytesPerSecond: number): Promise<void> {
    const temporary = `${this.props.rateFile}.${String(this.props.pid)}-${randomBytes(6).toString('hex')}`;
    await writeFile(
      temporary,
      `${JSON.stringify({ bytesPerSecond, at: new Date(this.props.now()).toISOString() })}\n`,
      { flush: true },
    );
    await rename(temporary, this.props.rateFile);
  }

  /** LEGACY_LOCK taken (helper of removeLeftovers), its release; or undefined while a live process holds it. */
  private async takeLegacyLock(): Promise<(() => Promise<void>) | undefined> {
    try {
      return await acquirePidLock({
        file: join(this.props.modelsDir, LEGACY_LOCK),
        pid: this.props.pid,
        isAlive: this.props.isAlive,
        logger: this.props.logger,
      });
    } catch (error) {
      if (error instanceof LockHeld) return undefined;
      throw error;
    }
  }

  /**
   * One file into the resume folder (R16): to `<path>.part`, continued from `partBytes` by a ranged request when the
   * server answers 206 from that byte to the file's end, else from its first byte; renamed to `<path>` once whole and
   * verified. A part file is kept on a failure of the network, the stall, the write or the caller's stop, and deleted
   * when its bytes cannot be the pinned file's.
   */
  private async download(
    entry: CatalogueEntry,
    file: CatalogueFile,
    resume: string,
    partBytes: number,
    options: EnsureOptions,
    written: (bytes: number) => void,
  ): Promise<void> {
    const url = `${this.props.baseUrl}/${entry.repo}/resolve/${entry.revision}/${file.path}`;
    const target = join(resume, file.path);
    const part = `${target}.part`;
    this.props.logger.info('model.file_downloading', { model: entry.id, path: file.path, size: file.size });
    await mkdir(dirname(target), { recursive: true });

    // The bytes the part file holds are hashed before any is added to them (R16), and before the stall bound is
    // armed: a local read of a large part, on a loaded disk, may take longer than the bound, and is no stall of the
    // network. A ranged request answered by a start from the first byte drops this hash for a fresh one.
    const kept = partBytes > 0 ? await (this.props.hashPart ?? partHash)(part) : undefined;
    // The stall's abort and the caller's (host-pack-auto-install R8), one signal for the fetch.
    const controller = new AbortController();
    const caller = options.signal;
    const onCallerAbort = (): void => {
      controller.abort(caller?.reason);
    };
    caller?.addEventListener('abort', onCallerAbort, { once: true });
    // A plain object, not a bare `let`: TypeScript's flow analysis narrows a captured `let` to its initial literal
    // at every read in this function, never seeing the reassignment onStall makes when its timer fires — so a read
    // through a property, which TypeScript does not narrow the same way, is what keeps this check meaningful.
    const stall = { happened: false };
    let timer = setTimeout(onStall, this.props.stallTimeoutMs);
    function onStall(): void {
      stall.happened = true;
      controller.abort();
    }
    // Where the file stands: the offset it is continued from, the bytes it holds, and their hash (R16). An object, as
    // `stall` is, so that what the try block sets is read after it.
    const at = { offset: 0, received: 0, hash: createHash('sha256') };
    let received = 0;
    const startedAt = this.props.now();
    // The staged file's own failure (it exists, the disk is full), told apart from the fetch's.
    let writeFailure: Error | undefined;
    // The body's own failure (the network, the stall's abort): kept, since the write's, thrown below as the stream is
    // finished, would otherwise take its place (debt D83's X4).
    let readFailure: unknown;
    try {
      const report = (bytes: number): void => {
        options.progress?.({ model: entry.id, path: file.path, received: bytes, total: file.size });
      };
      // The file's first report is made as it starts, before it is asked for (host-pack-auto-install R3).
      const step = this.props.progressStepBytes ?? GIB;
      const first = progressMarks(step, partBytes, report);
      const { response, offset } = await this.opened(url, file, partBytes, controller.signal);
      // A start from the first byte counts its marks afresh.
      const progress = offset === partBytes ? first : progressMarks(step, 0, report);
      if (offset > 0) at.hash = present(kept, 'the part hash');
      at.offset = offset;
      if (!response.ok || response.body === null) {
        throw new ModelFetchFailed(url, 'http_status', `HTTP ${String(response.status)}`);
      }
      received = offset;
      // `flush`: fsynced before it is closed (fs.createWriteStream, nodejs.org/docs/latest-v22.x/api/fs.html, read
      // 2026-10-23), so `written` settles only once the file is on disk, and a failed sync fails it as a write. A
      // continuation appends to the part file; a start from the first byte replaces it.
      const out = createWriteStream(part, { flags: offset > 0 ? 'a' : 'w', flush: true });
      // A failed write is an 'error' event, which with no listener Node throws as an uncaught exception, ending the
      // daemon past the logging facade: `written` listens from the start, rejecting with it, and otherwise settles once
      // the file is closed after its last write (stream.finished waits for 'close' on a stream that emits one).
      const closed = finished(out).catch((error: unknown) => {
        writeFailure = error as Error;
        throw error;
      });
      // Awaited below; until then a failure is held, not an unhandled rejection.
      closed.catch(() => undefined);
      try {
        for await (const chunk of response.body as ReadableStream<Uint8Array>) {
          clearTimeout(timer);
          timer = setTimeout(onStall, this.props.stallTimeoutMs);
          received += chunk.byteLength;
          // Past the pinned size the file cannot be the pinned file: stopped before this chunk is written, so a body
          // that never ends never fills the disk (R2-SECURITY-005). Leaving the loop cancels the body.
          refusePastSize(url, file, received);
          at.hash.update(chunk);
          // A failed stream never drains: the wait ends with its failure instead (events.once rejects on 'error').
          if (!out.write(chunk)) await Promise.race([once(out, 'drain'), closed]);
          progress(received);
          written(chunk.byteLength);
        }
      } catch (error) {
        readFailure = error;
        throw error;
      } finally {
        out.end();
        await closed;
      }
    } catch (error) {
      await discardPastSize(error, part);
      // The caller's stop is no download failure: its reason, as the signal gives it.
      if (caller?.aborted === true) throw caller.reason;
      throw downloadFailure(error, {
        url,
        target: part,
        stalled: this.stalled(stall.happened, received),
        writeFailure,
        readFailure,
      });
    } finally {
      clearTimeout(timer);
      caller?.removeEventListener('abort', onCallerAbort);
    }

    await this.verified(url, file, { part, target, hash: at.hash, offset: at.offset, received });
    const seconds = (this.props.now() - startedAt) / MS_PER_S;
    if (file.size >= RATE_FILE_MIN_BYTES && seconds > 0) await this.writeRate((received - at.offset) / seconds);
  }

  /** The stall's detail, when the stall bound aborted the fetch after `received` bytes. */
  private stalled(happened: boolean, received: number): string | undefined {
    return happened
      ? `no bytes for ${String(this.props.stallTimeoutMs)} ms after ${String(received)} bytes`
      : undefined;
  }

  /**
   * The file's request (R16): with a part file, ranged from its size, and continued from it when the answer is 206 from
   * that byte to the file's end — its offset; any other answer starts the file from its first byte, a 200's own body or
   * else a request without a range, offset 0.
   */
  private async opened(
    url: string,
    file: CatalogueFile,
    partBytes: number,
    signal: AbortSignal,
  ): Promise<{ response: Response; offset: number }> {
    if (partBytes === 0) return { response: await this.request(url, signal), offset: 0 };
    const response = await this.request(url, signal, partBytes);
    const range = `bytes ${String(partBytes)}-${String(file.size - 1)}/${String(file.size)}`;
    if (response.status === HTTP_PARTIAL && response.headers.get('content-range') === range)
      return { response, offset: partBytes };
    if (response.status === HTTP_OK) return { response, offset: 0 };
    await response.body?.cancel();
    return { response: await this.request(url, signal), offset: 0 };
  }

  /** The store's one request of a file, from byte `from` by a `Range` header when given (R16), redirects followed. */
  private request(url: string, signal: AbortSignal, from?: number): Promise<Response> {
    return this.props.fetch(url, {
      signal,
      redirect: 'follow',
      ...(from === undefined ? {} : { headers: { Range: `bytes=${String(from)}-` } }),
    });
  }

  /**
   * The part file whole and of the pinned sha256, renamed to its path (R16). A body that ended short is kept, to be
   * continued; a wrong sha256 deletes it — fatal for a file fetched from its first byte in this attempt, as always, and
   * for one continued a failure of the attempt, the next fetching it whole.
   */
  private async verified(
    url: string,
    file: CatalogueFile,
    got: {
      readonly part: string;
      readonly target: string;
      readonly hash: ReturnType<typeof createHash>;
      readonly offset: number;
      readonly received: number;
    },
  ): Promise<void> {
    const { part, target, hash, offset, received } = got;
    if (received !== file.size) {
      throw new ModelFetchFailed(
        url,
        'size_mismatch',
        `received ${String(received)} bytes, pinned size is ${String(file.size)}`,
      );
    }
    const actual = hash.digest('hex');
    if (actual !== file.sha256) {
      await rm(part, { force: true });
      if (offset === 0) throw new ModelDigestMismatch(file.path, file.sha256, actual);
      throw new ModelFetchFailed(
        url,
        'resumed_digest_mismatch',
        `${file.path} continued from byte ${String(offset)} has sha256 ${actual}, not the pinned ${file.sha256}: its part file is deleted`,
      );
    }
    await rename(part, target);
  }
}

/**
 * A file's progress reports (host-pack-auto-install R3, helper of download): 0 at once, then each whole `step` the
 * returned function is told the download has passed, each mark once, in order.
 */
function progressMarks(step: number, from: number, report: (received: number) => void): (received: number) => void {
  report(from);
  let next = (Math.floor(from / step) + 1) * step;
  return (received) => {
    while (received >= next) {
      report(next);
      next += step;
    }
  };
}

/**
 * What a download that threw `error` failed of (helper of download): an HTTP status as it was thrown; then the staged
 * file's write, naming the read's own failure or the stall too when the read failed of itself — not by the write's
 * failure, seen while it waited for a drain — with both in its `cause` (debt D83's X4: the read's was dropped); then
 * the stall; then the network.
 */
function downloadFailure(
  error: unknown,
  at: {
    readonly url: string;
    readonly target: string;
    /** The stall's detail, when the stall bound aborted the fetch. */
    readonly stalled: string | undefined;
    readonly writeFailure: Error | undefined;
    readonly readFailure: unknown;
  },
): ModelFetchFailed {
  if (error instanceof ModelFetchFailed) return error;
  const { url, target, stalled, writeFailure, readFailure } = at;
  if (writeFailure === undefined) {
    if (stalled !== undefined) return new ModelFetchFailed(url, 'stalled', stalled, { cause: error });
    return new ModelFetchFailed(url, 'network', (error as Error).message, { cause: error });
  }
  if (readFailure === undefined || readFailure === writeFailure)
    return new ModelFetchFailed(url, 'write', `${target}: ${writeFailure.message}`, { cause: writeFailure });
  const read = stalled === undefined ? `failed too: ${(readFailure as Error).message}` : `stalled: ${stalled}`;
  return new ModelFetchFailed(url, 'write', `${target}: ${writeFailure.message}; and the download ${read}`, {
    cause: new AggregateError([writeFailure, readFailure], "the staged file's write and the download both failed"),
  });
}

/**
 * Every folder of the staging tree that holds an entry's file — each folder of its relative, '/'-separated catalogue
 * path — deepest first, staging itself last: each is synced before the one that names it.
 */
function stagingFolders(staging: string, files: readonly CatalogueFile[]): string[] {
  const folders = new Set<string>([staging]);
  for (const file of files) {
    const parts = file.path.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) folders.add(join(staging, ...parts.slice(0, depth)));
  }
  return [...folders].sort((a, b) => b.length - a.length || byCodeUnit(a, b));
}

/** fsyncs a folder, so the entries made in it survive a power loss (a folder, opened for reading, takes fsync). */
async function syncFolder(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Whether the entry's folder is in the cache whole, every file its catalogue size (host-pack-auto-install R7: a
 * start's check that a host pack works, which downloads nothing). A folder of the wrong size is not cached here; the
 * store's own ensure fails it loudly, ModelCacheCorrupt, when the install that follows asks for it.
 */
export async function isModelCached(modelsDir: string, entry: CatalogueEntry): Promise<boolean> {
  const dir = join(modelsDir, `sha256-${treeDigest(entry.files)}`);
  const sizes = await Promise.all(entry.files.map((file) => sizeOf(join(dir, file.path))));
  return entry.files.every((file, i) => sizes[i] === file.size);
}

/** A body past the pinned size, refused; its part file is deleted once closed (download), as no prefix of the pinned file. */
function refusePastSize(url: string, file: CatalogueFile, received: number): void {
  if (received <= file.size) return;
  throw new ModelFetchFailed(
    url,
    'size_mismatch',
    `received ${String(received)} bytes, past the pinned size ${String(file.size)}: stopped, nothing past it written`,
  );
}

/**
 * The part file of a body refused past the pinned size, deleted once its stream is closed (helper of download): no
 * prefix of the pinned file, it cannot be continued (R16). A size_mismatch is thrown in download's try for that alone.
 */
async function discardPastSize(error: unknown, part: string): Promise<void> {
  if (error instanceof ModelFetchFailed && error.reason === 'size_mismatch') await rm(part, { force: true });
}

/** The bytes a file still needs (R15): none when kept, else its size less its part file's. */
function remainingBytes(file: CatalogueFile, held: Held | undefined): number {
  if (held === undefined || held.kept) return 0;
  return file.size - held.partBytes;
}

/** `<h> h <m> min` for a number of seconds, rounded to the minute (R17). */
function hoursAndMinutes(seconds: number): string {
  const minutes = Math.round(seconds / S_PER_MIN);
  return `${String(Math.floor(minutes / MIN_PER_H))} h ${String(minutes % MIN_PER_H)} min`;
}

/** A file's sha256, read as a stream. */
async function fileSha256(path: string): Promise<string> {
  return (await partHash(path)).digest('hex');
}

/** A hash fed every byte of the file at `path`, to be continued. */
async function partHash(path: string): Promise<ReturnType<typeof createHash>> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash;
}

/** Every file under `dir`, with its size and modification time. */
async function filesIn(dir: string): Promise<{ size: number; mtimeMs: number }[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files: { size: number; mtimeMs: number }[] = [];
  for (const entry of entries.filter((candidate) => candidate.isFile())) {
    const info = await stat(join(entry.parentPath, entry.name));
    files.push({ size: info.size, mtimeMs: info.mtimeMs });
  }
  return files;
}

/** A file's size, or undefined when there is none at `path`. */
async function sizeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
