// A persisted channel's files saved in increments and restored in bounded copies (docs/plans/archive/film-crew.md R34), for a
// channel whose team declares an allowance: its space may hold gigabytes, which one copy of all of /channel under one
// docker call's 60 s could neither save nor restore. A checkpoint lists the space (R32b), copies only the regular
// files that are new or whose size or mtime differ from the last promoted index — each by its own `docker cp`, without
// the space's lock, smallest first — into its generation's `files-delta.tar`, and writes `files-index.json`, every
// saved path with the generation holding its bytes. At its bound it promotes what it has copied and leaves the rest
// changed for the next. A restore reads the index and copies the files in, in archives of at most `C` bytes, each
// file's sha256 checked on the host before a byte of it is streamed. Nothing here names a team's files.

import { createHash } from 'node:crypto';

import { RESTORE_ARCHIVE_BYTES } from '../../shared/allowance.js';
import { byCodeUnit } from '../../shared/order.js';
import type { ListedEntry } from '../container-runtime/list-space.js';
import type { FileSpaces, FileTableRecord, SpaceFill } from '../files/index.js';
import type { Logger } from '../log.js';
import {
  StateStoreCorrupt,
  TAR_BLOCK,
  TarParser,
  padOf,
  tarEntryHeader,
  type DeltaWriter,
  type GenerationWriter,
  type SavedFilesIndex,
  type SavedIndexEntry,
  type SavedReturnedFile,
  type StateStore,
  type TarFormatFailure,
} from '../state/index.js';

/** A stop's final checkpoint copies changed files of at most this size (R34 item 3)… */
export const FINAL_FILE_MAX_BYTES = 1_000_000;
/** …up to this many bytes in all: a team's ledgers and records are its smallest changed files. */
export const FINAL_TOTAL_MAX_BYTES = 16_000_000;
/** `write_file`'s temp file, in any folder (src/agent-sdk/file-tools.ts): a file being written is not saved. */
const TEMP_FILE = /^\.asha-[0-9a-f]{12}\.tmp$/;
/** The largest file one tar entry's size field holds: a larger one cannot be written to a delta, and is not saved. */
const TAR_ENTRY_MAX_BYTES = 8 * 2 ** 30 - 1;

type SavedFile = Extract<SavedIndexEntry, { kind: 'file' }>;

/** What one checkpoint does with a listing of the space (R34 items 1 and 3). */
export interface IncrementPlan {
  /**
   * The index entries that stand: every listed folder, and every listed regular file whose size and `mtimeMs` are the
   * index's — and, for a file that changed, the version already saved, kept until its new copy is.
   */
  readonly kept: readonly SavedIndexEntry[];
  /** The regular files to copy now: new, or changed in size or `mtimeMs`; smallest first, then by path. */
  readonly changed: readonly ListedEntry[];
  /** A final checkpoint's changed files it does not try: over 1,000,000 bytes, or past its 16,000,000 in all. */
  readonly deferred: readonly string[];
  /** Symbolic links, special files and regular files of 8 GiB or more: never saved, and failing nothing. */
  readonly skipped: { readonly count: number; readonly first: string | undefined };
}

/**
 * The plan for one checkpoint (pure): `listed` compared with the last promoted index's `previous`, `mtimeMs` at the
 * listing's full precision. A regular file named as `write_file`'s temp file is left out of everything — a folder so
 * named is a folder, kept with the files below it; a path the listing no longer holds leaves the index.
 */
export function planIncrement(
  previous: readonly SavedIndexEntry[],
  listed: readonly ListedEntry[],
  final: boolean,
): IncrementPlan {
  const saved = new Map(previous.filter((e): e is SavedFile => e.kind === 'file').map((e) => [e.path, e]));
  const kept: SavedIndexEntry[] = [];
  const changed: ListedEntry[] = [];
  const skipped: string[] = [];
  for (const entry of listed) {
    if (entry.kind === 'file' && TEMP_FILE.test(entry.name.split('/').at(-1) ?? '')) continue;
    if (entry.kind === 'dir') kept.push({ path: entry.name, kind: 'dir', mtimeMs: entry.mtimeMs });
    else if (entry.kind !== 'file' || entry.size > TAR_ENTRY_MAX_BYTES) skipped.push(entry.name);
    else {
      const was = saved.get(entry.name);
      if (was !== undefined) kept.push(was);
      if (was?.size !== entry.size || was.mtimeMs !== entry.mtimeMs) changed.push(entry);
    }
  }
  changed.sort((a, b) => a.size - b.size || byCodeUnit(a.name, b.name));
  const deferred = final ? pastFinalBounds(changed) : [];
  return {
    kept,
    changed: changed.filter((entry) => !deferred.includes(entry.name)),
    deferred,
    skipped: { count: skipped.length, first: skipped[0] },
  };
}

/** The changed files, smallest first, a final checkpoint leaves: each over 1,000,000 bytes, and all past 16,000,000 in total. */
function pastFinalBounds(changed: readonly ListedEntry[]): string[] {
  const left: string[] = [];
  let total = 0;
  for (const entry of changed) {
    if (entry.size > FINAL_FILE_MAX_BYTES || total + entry.size > FINAL_TOTAL_MAX_BYTES) left.push(entry.name);
    else total += entry.size;
  }
  return left;
}

/** What a checkpoint's files came to: the index it wrote into its generation, or why nothing is to be promoted. */
export type IncrementResult =
  | {
      readonly ok: true;
      readonly index: SavedFilesIndex;
      /** Files copied whole into this generation, and their bytes. */
      readonly copied: number;
      readonly bytes: number;
      /** Changed files not saved: cut at the bound, failed, discarded for having changed again, or left by a final
       * checkpoint. A file gone since the listing is not one: it is no longer in the space to save. */
      readonly left: number;
    }
  | { readonly ok: false; readonly reason: 'copy_failed' | 'timeout'; readonly error: unknown };

/** What {@link saveIncrement} is given. */
export interface IncrementProps {
  readonly channel: string;
  /**
   * A team space of the channel's (model-training-team R29), saved with its files as they are: its listing and copies
   * are that space's, its delta and index the space's own in the generation. It holds no uploads and no returned
   * files, so no file table or returned files are written for it, and a final checkpoint's left paths are logged
   * (`state.save_partial`) but not written. Absent for the channel's own space.
   */
  readonly space?: string;
  readonly files: Pick<FileSpaces, 'saveListing' | 'copyForSave'>;
  readonly logger: Logger;
  readonly gen: GenerationWriter;
  /** The last promoted index's entries; none for a channel's first increment. */
  readonly previous: readonly SavedIndexEntry[];
  /**
   * The checkpoint's own bound: once it aborts no further copy starts, and the caller discards the generation,
   * whatever of it was written meanwhile.
   */
  readonly signal: AbortSignal;
  /**
   * A stop has begun: once it aborts the copies end at once, and what they copied is promoted — a stop that cut the
   * copies is never a failed save for having copied nothing, since the stop's final checkpoint follows. Copies that
   * had all failed before the stop began are still a failed save: the stop hid nothing.
   */
  readonly endCopies?: AbortSignal;
  /** When its copies stop, in ms since the epoch, so what they copied is promoted within the bound. */
  readonly copyBy: number;
  /** A stop's final checkpoint: only small changed files, a few megabytes in all, and what it leaves named. */
  readonly final: boolean;
}

/**
 * One checkpoint of a channel's files (R34 items 1 to 3): the space listed, its changed regular files copied into the
 * generation's delta without the space's lock, and the index, the file table and the returned files written beside
 * it. A copy that fails, or whose header is not the listing's, leaves its file changed for the next checkpoint; a
 * link, a special file or a file of 8 GiB or more is skipped, logged once. It fails — nothing to promote — when the
 * listing fails, and when it copied no file although one of its copies failed (`copy_failed`) or its bound cut them
 * (`timeout`): a space whose holder is gone saves nothing, and says so. A checkpoint whose only uncopied files were
 * discarded — changed again, or removed, since the listing — or whose copies a stop cut is promoted. A file removed
 * since the listing (the runtime's `missing`) is not left: it is counted in no `left`, named in no files-left.json,
 * and its saved version leaves the index, as the next listing would drop it. Never rejects for a copy.
 */
export async function saveIncrement(props: IncrementProps): Promise<IncrementResult> {
  const { channel, files, logger, gen, space } = props;
  const named = space === undefined ? {} : { space };
  const listing = await files.saveListing(channel, props.signal, space);
  if (!listing.ok) return { ok: false, reason: 'copy_failed', error: new Error(listing.detail) };
  const plan = planIncrement(props.previous, listing.entries, props.final);
  const unsaved = plan.skipped.count + listing.unnamed;
  if (unsaved > 0)
    logger.warn('state.save_skipped', {
      channel,
      ...named,
      count: unsaved,
      first: plan.skipped.first ?? null,
    });
  const copies = await copyChanged(props, plan.changed);
  const left = plan.changed.length - copies.entries.length - copies.gone.length + plan.deferred.length;
  // A stop that cut the copies, not one that merely began after they had all failed.
  const stopped = copies.cut && props.endCopies?.aborted === true;
  if (copies.entries.length === 0 && !stopped && (copies.cut || copies.failed > 0))
    return copies.cut
      ? {
          ok: false,
          reason: 'timeout',
          error: new Error('the checkpoint reached its bound before it had copied one file'),
        }
      : {
          ok: false,
          reason: 'copy_failed',
          error: new Error(
            `none of the ${String(plan.changed.length)} changed files was copied: ${String(copies.failed)} copies failed`,
          ),
        };
  const replaced = new Set([...copies.entries.map((e) => e.path), ...copies.gone]);
  const index: SavedFilesIndex = {
    bounds: listing.bounds,
    entries: [...plan.kept.filter((e) => !replaced.has(e.path)), ...copies.entries].sort((a, b) =>
      byCodeUnit(a.path, b.path),
    ),
  };
  await gen.writeFilesIndex(index, space);
  if (space === undefined) {
    await gen.writeFilesTable(listing.table);
    await gen.writeFilesReturned(listing.returned);
    if (props.final && left > 0) await gen.writeFilesLeft([...plan.deferred, ...copies.left].sort(byCodeUnit));
  }
  const bytes = copies.entries.reduce((n, e) => n + e.size, 0);
  if (left > 0)
    logger.warn('state.save_partial', {
      channel,
      ...named,
      copied: copies.entries.length,
      left,
      bytes,
    });
  return { ok: true, index, copied: copies.entries.length, bytes, left };
}

/** The copies of one checkpoint: the files saved whole, the paths left, the paths gone since the listing, how many copies failed, and whether its bound or a stop cut them short. */
interface Copies {
  readonly entries: SavedFile[];
  readonly left: string[];
  readonly gone: string[];
  readonly failed: number;
  readonly cut: boolean;
}

/**
 * Copies each changed file in order into the generation's delta (helper of {@link saveIncrement}), until the copies'
 * own deadline, a stop's end of them or the checkpoint's bound: the delta is finished when it holds a file, and
 * removed when it holds none.
 */
async function copyChanged(props: IncrementProps, changed: readonly ListedEntry[]): Promise<Copies> {
  const soft = new AbortController();
  const timer = setTimeout(
    () => {
      soft.abort(new Error('the checkpoint reached the end of its copies'));
    },
    Math.max(0, props.copyBy - Date.now()),
  );
  const signal = AbortSignal.any([
    props.signal,
    soft.signal,
    ...(props.endCopies === undefined ? [] : [props.endCopies]),
  ]);
  let delta: DeltaWriter | undefined;
  const open = async (): Promise<DeltaWriter> => (delta ??= await props.gen.openDelta(props.space));
  const copies = { entries: [] as SavedFile[], left: [] as string[], gone: [] as string[], failed: 0, cut: false };
  try {
    for (const [i, entry] of changed.entries()) {
      const copied = signal.aborted ? 'cut' : await copyOne(props, open, entry, signal);
      if (copied === 'cut') {
        copies.cut = true;
        copies.left.push(...changed.slice(i).map((e) => e.name));
        break;
      }
      if (copied === 'gone') copies.gone.push(entry.name);
      else if (copied === 'failed' || copied === 'discarded') {
        copies.left.push(entry.name);
        if (copied === 'failed') copies.failed += 1;
      } else copies.entries.push(copied);
    }
  } finally {
    clearTimeout(timer);
    if (copies.entries.length > 0) await delta?.finish();
    else await delta?.discard();
  }
  return copies;
}

/** Why a copy's tar was not taken: the file's header is not the listing's (`discarded`), or it is no single regular file. */
type CopyRefusal = { readonly kind: 'discarded' | 'invalid'; readonly detail: string };

/**
 * One file's copy (helper of {@link copyChanged}): `docker cp <holder>:/channel/<path> -`, its one entry checked
 * against the listing at the header's resolution — the size, and the mtime truncated to its whole second — then
 * streamed into the delta as its sha256 is taken. The file's index entry; `failed` for a copy that failed and
 * `discarded` for one whose header was not the listing's, each logged and its file left; `gone` for a file the
 * runtime found missing — removed or renamed since the listing — logged `state.copy_discarded` and not left; `cut`
 * when the checkpoint's bound, or a stop, ended it.
 */
async function copyOne(
  props: IncrementProps,
  open: () => Promise<DeltaWriter>,
  entry: ListedEntry,
  signal: AbortSignal,
): Promise<SavedFile | 'failed' | 'discarded' | 'gone' | 'cut'> {
  const { channel, logger, space } = props;
  const path = entry.name;
  const failed = (error: Error): 'failed' => {
    logger.warn('state.copy_failed', { channel, ...(space === undefined ? {} : { space }), path, error });
    return 'failed';
  };
  const reader = new CopyReader(entry, open);
  const parser = new TarParser(reader);
  let failure: TarFormatFailure | undefined;
  let outcome;
  try {
    outcome = await props.files.copyForSave(
      channel,
      path,
      async (chunk) => {
        failure = await parser.push(chunk);
        return failure === undefined ? 'more' : 'stop';
      },
      signal,
      props.space,
    );
  } catch (error) {
    await reader.abandon();
    if (signal.aborted) return 'cut';
    return failed(error instanceof Error ? error : new Error(String(error)));
  }
  const refusal = reader.refusal;
  if (refusal?.kind === 'discarded') {
    logger.info('state.copy_discarded', {
      channel,
      ...(space === undefined ? {} : { space }),
      path,
      detail: refusal.detail,
    });
    return 'discarded';
  }
  // A file removed or renamed since the listing: docker finds no source, and the runtime says so in `missing` — read
  // from docker's own sentence for this path, never from the detail's text, which holds the path and all of docker's
  // stderr. Nothing failed, and the next listing no longer holds the path. Any other failure — the holder gone, the
  // docker daemon out of reach — is a failed copy, and fails a checkpoint that copied nothing.
  if (!outcome.ok && refusal === undefined && outcome.missing === true) {
    await reader.abandon();
    logger.info('state.copy_discarded', {
      channel,
      ...(space === undefined ? {} : { space }),
      path,
      detail: `gone since the listing: ${outcome.detail}`,
    });
    return 'gone';
  }
  const problem =
    refusal?.detail ??
    (outcome.ok ? undefined : outcome.detail) ??
    tarProblem(failure ?? parser.finish()) ??
    (reader.saved === undefined ? 'the copy ended before the file did' : undefined);
  if (problem !== undefined || reader.saved === undefined) {
    await reader.abandon();
    return failed(new Error(problem));
  }
  return { path, kind: 'file', generation: props.gen.generation, mtimeMs: entry.mtimeMs, ...reader.saved };
}

/** A tar failure as one line, or undefined for none. */
function tarProblem(failure: TarFormatFailure | undefined): string | undefined {
  return failure === undefined ? undefined : `${failure.entry}: ${failure.detail}`;
}

/** Reads one file's copy-out into a delta: exactly one regular file, of the listing's size and whole-second mtime. */
class CopyReader {
  /** Why the copy was not taken, once known. */
  refusal: CopyRefusal | undefined;
  /** Where the file's bytes begin in the delta, its size and its sha256, once every byte of it is written. */
  saved: { readonly offset: number; readonly size: number; readonly sha256: string } | undefined;
  private delta: DeltaWriter | undefined;
  private offset = 0;
  private readonly hash = createHash('sha256');

  constructor(
    private readonly listed: ListedEntry,
    private readonly open: () => Promise<DeltaWriter>,
  ) {}

  private refuse(kind: CopyRefusal['kind'], detail: string): TarFormatFailure {
    this.refusal = { kind, detail };
    return { entry: this.listed.name, detail };
  }

  async entry(header: {
    readonly name: string;
    readonly type: string;
    readonly size: number;
    readonly mtime: number;
  }): Promise<TarFormatFailure | undefined> {
    if (this.delta !== undefined || this.saved !== undefined) return this.refuse('invalid', 'more than one entry');
    if (header.type !== '0' && header.type !== '\0') return this.refuse('invalid', 'not a regular file');
    // A `docker cp` header carries the mtime in whole seconds, truncated; the listing a fraction of a millisecond.
    const second = Math.floor(this.listed.mtimeMs / 1_000);
    if (header.size !== this.listed.size || header.mtime !== second)
      return this.refuse(
        'discarded',
        `its header says ${String(header.size)} bytes at ${String(header.mtime)} s, the listing ${String(this.listed.size)} bytes at ${String(second)} s`,
      );
    this.delta = await this.open();
    this.offset = await this.delta.begin(this.listed.name, header.size, header.mtime);
    return undefined;
  }

  async data(chunk: Buffer): Promise<void> {
    if (this.delta === undefined) return;
    this.hash.update(chunk);
    await this.delta.write(chunk);
  }

  async entryEnd(): Promise<TarFormatFailure | undefined> {
    const delta = this.delta;
    if (delta === undefined) return undefined;
    if (!(await delta.end())) return this.refuse('invalid', 'the copy ended before the file did');
    this.delta = undefined;
    this.saved = { offset: this.offset, size: this.listed.size, sha256: this.hash.digest('hex') };
    return undefined;
  }

  end(): Promise<void> {
    return Promise.resolve();
  }

  /** Fills out an entry the copy left unfinished, so the delta stays a tar: no index names it. */
  async abandon(): Promise<void> {
    await this.delta?.abandon();
    this.delta = undefined;
  }
}

/**
 * The index after a restore (R34 item 4): a restore writes every file again, its mtime the archive's whole second, so
 * each restored file's entry takes the `mtimeMs` the restored space's listing gives it — and the first checkpoint
 * after it copies only what changed since. A file the listing does not hold at its saved size keeps its entry as it
 * was, and so reads as changed.
 */
export function reindexed(index: SavedFilesIndex, listed: readonly ListedEntry[]): SavedFilesIndex {
  const now = new Map(listed.map((e) => [e.name, e]));
  return {
    bounds: index.bounds,
    entries: index.entries.map((entry) => {
      const found = now.get(entry.path);
      if (found === undefined) return entry;
      if (entry.kind === 'dir') return found.kind === 'dir' ? { ...entry, mtimeMs: found.mtimeMs } : entry;
      return found.kind === 'file' && found.size === entry.size ? { ...entry, mtimeMs: found.mtimeMs } : entry;
    }),
  };
}

/** The files of one restore archive: none holds more than `C` bytes of files, unless one file alone is larger. */
export function restoreGroups(files: readonly SavedFile[], most: number): SavedFile[][] {
  const groups: SavedFile[][] = [[]];
  let bytes = 0;
  for (const file of files) {
    let group = groups.at(-1) ?? [];
    if (group.length > 0 && bytes + file.size > most) {
      group = [];
      groups.push(group);
      bytes = 0;
    }
    group.push(file);
    bytes += file.size;
  }
  return groups;
}

/**
 * What fills a space from files saved in increments (R34 item 4): the index's folders, then its files in path order,
 * in archives of at most `C` bytes each — every file's sha256 checked on the host against the index before a byte of
 * it is streamed — with the saved bounds, file table and returned files. A file whose bytes are not the index's is
 * StateStoreCorrupt, and fails the fill.
 */
export function incrementalFill(props: {
  readonly state: StateStore;
  readonly dir: string;
  readonly index: SavedFilesIndex;
  readonly table: readonly FileTableRecord[];
  readonly returned: readonly SavedReturnedFile[];
  /** The most bytes of files an archive holds: `C`, unless a test gives a size its fixture can pass. */
  readonly archiveBytes?: number;
  /** A team space's saved files (model-training-team R29): its deltas are its own. Absent for the channel's. */
  readonly space?: string;
}): SpaceFill {
  const { state, dir, index } = props;
  const dirs = index.entries.filter((e) => e.kind === 'dir');
  const groups = restoreGroups(
    index.entries.filter((e): e is SavedFile => e.kind === 'file'),
    props.archiveBytes ?? RESTORE_ARCHIVE_BYTES,
  );
  const second = (mtimeMs: number): number => Math.floor(mtimeMs / 1_000);
  const archive = (files: readonly SavedFile[], first: boolean) =>
    async function* (): AsyncIterable<Uint8Array> {
      if (first) {
        // The space's root, owned as every restored entry is, then each folder, a parent before what it holds.
        yield tarEntryHeader('channel', 'directory', 0, 0);
        for (const folder of dirs)
          yield tarEntryHeader(`channel/${folder.path}`, 'directory', 0, second(folder.mtimeMs));
      }
      for (const file of files) {
        const from = state.deltaPath(dir, file.generation, props.space);
        const range = { start: file.offset, end: file.offset + file.size - 1 };
        const read = (): AsyncIterable<Uint8Array> => (file.size === 0 ? none() : state.stream(from, range));
        const hash = createHash('sha256');
        for await (const chunk of read()) hash.update(chunk);
        const sha256 = hash.digest('hex');
        if (sha256 !== file.sha256)
          throw new StateStoreCorrupt(
            from,
            `${file.path}: its sha256 ${sha256} is not the ${file.sha256} its index records`,
          );
        yield tarEntryHeader(`channel/${file.path}`, 'file', file.size, second(file.mtimeMs));
        yield* read();
        if (padOf(file.size) > 0) yield Buffer.alloc(padOf(file.size));
      }
      yield Buffer.alloc(2 * TAR_BLOCK);
    };
  const [head, ...rest] = groups.map((files, i) => archive(files, i === 0));
  if (head === undefined) throw new Error('incrementalFill: a restore has at least its first archive');
  return { archive: head, rest, table: props.table, returned: props.returned, bounds: index.bounds };
}

/** No bytes: an empty file's. */
async function* none(): AsyncIterable<Uint8Array> {
  // Nothing to yield.
}
