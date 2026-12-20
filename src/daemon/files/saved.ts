// A returned file read from a persisted channel's saved files while the channel has no space in this run
// (docs/plans/archive/image-generation.md R39, the owner, 2026-12-06: past images stay readable across a daemon restart). A
// channel's space is a volume the daemon removes at every stop (agent-files R10a); a channel whose team persists its
// files keeps them, with each returned file's id, in its promoted generation (agent-files R15, film-crew R34). Until
// the team is launched again and its space is filled from that generation — when the space's own download answers —
// `GET /v1/channel/files/<id>` answers from the generation here: the record's file found by its id, its bytes streamed
// from `files.tar`, or in increments from the delta its index names, checked against the record's size and sha256 as a
// space's download is (R12a), the last byte held until the sha256 is the record's. Nothing is written but a delete's
// entry.
//
// A returned file deleted while only the saved state holds it (docs/plans/archive/files-delete-rename.md R17): its ids, place,
// size and sha256 written to the channel's `files-deleted.json` beside `current.json`, so its ids are unknown here at
// once, and a launch's fill leaves them out and removes the file once its archives are copied in (agents/persisted.ts
// `savedFiles`, files/index.ts). The bytes stay in the saved generation until the team's next launch and save.

import { createHash } from 'node:crypto';

import type { Logger } from '../log.js';
import {
  RETURNED_FILE_ID,
  StateStore,
  TarParser,
  type ChannelPointer,
  type SavedReturnedFile,
  type TarFormatFailure,
  type TarHeader,
  type TarReader,
} from '../state/index.js';
import { countedSink, logCutDownload, READER_ENDED, type DownloadResult, type DownloadSink } from './index.js';

/** A delete from the saved state (R14, R17): as a space's, its bytes `saved` until the next launch; or why not. */
export type SavedDeleteResult =
  | {
      readonly ok: true;
      readonly channel: string;
      readonly ids: readonly string[];
      readonly path: string;
      readonly size: number;
      readonly sha256: string;
      readonly bytes: 'saved';
    }
  | { readonly ok: false; readonly reason: 'unknown'; readonly rule: string };

/** A delete a live space answered (R17): what of it the saved state's entry records. */
export interface LiveDeleted {
  readonly channel: string;
  readonly ids: readonly string[];
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

/** A saved returned file's place below `/channel`. */
function placeOf(record: SavedReturnedFile): string {
  return record.folder === undefined ? record.name : `${record.folder}/${record.name}`;
}

export interface SavedDownloadsProps {
  readonly state: StateStore;
  readonly logger: Logger;
  /** Whether the channel has a space in this run: its own download answers for it then, never the saved files. */
  readonly live: (channel: string) => boolean;
  /**
   * How long the download of a file of `bytes` may run, its reader's pace included: the space's own download's bound,
   * `downloadBoundMs` (files/index.ts), at the composition root (the short review of 2026-12-06, low 6: a reader that
   * stalled without closing held the saved file open with no end).
   */
  readonly boundMs: (bytes: number) => number;
}
/** A saved returned file: the channel and generation it was found in, and its record. */
/** One scan of the saved files: the ids found, and the channels whose saved state did not read. */
interface SavedIds {
  readonly ids: ReadonlySet<string>;
  readonly unreadable: readonly string[];
}

interface Found {
  readonly channel: string;
  readonly dir: string;
  readonly pointer: ChannelPointer;
  readonly record: SavedReturnedFile;
}

/** The download of a returned file from the saved files of a channel with no space in this run. */
export class SavedDownloads {
  constructor(private readonly props: SavedDownloadsProps) {}

  /** The scan of the saved files under way, which every `knows` asked meanwhile shares (review C5). */
  private scanning: Promise<SavedIds> | undefined;

  /**
   * Whether a channel with no space now saved the returned file `id`, not deleted since: what `download` answers
   * `unknown` for when false (files-tab-redesign R4, Q8). No byte is read. The ids asked at once share one scan of the
   * saved state (review C5). A channel whose saved state does not read makes an id found nowhere else a failure, never
   * a false: the caller's `gone` is for good (review C4).
   */
  async knows(id: string): Promise<boolean> {
    if (!RETURNED_FILE_ID.test(id) || !(await this.props.state.exists())) return false;
    this.scanning ??= this.scan().finally(() => {
      this.scanning = undefined;
    });
    const { ids, unreadable } = await this.scanning;
    if (ids.has(id)) return true;
    if (unreadable.length > 0)
      throw new Error(
        `the saved files of ${unreadable.join(', ')} did not read, so whether they hold ${id} is not known`,
      );
    return false;
  }

  /**
   * The channel with no space now that saved the returned file `id`, not deleted since, or undefined: what `download`
   * would read it from (docs/plans/chat.md, step 3: an application key's files are its own channel's). A channel whose
   * saved state does not read is logged and passed over, as `download` passes it over.
   */
  async channelOf(id: string): Promise<string | undefined> {
    if (!RETURNED_FILE_ID.test(id) || !(await this.props.state.exists())) return undefined;
    return (await this.find(id))?.channel;
  }

  /** Every returned file id the channels with no space now saved and have not deleted, and the channels that did not read. */
  private async scan(): Promise<SavedIds> {
    const { state, logger, live } = this.props;
    const ids = new Set<string>();
    const unreadable: string[] = [];
    for (const channel of await state.savedChannels()) {
      if (live(channel)) continue;
      try {
        const pointer = await state.readChannelPointer(channel);
        if (pointer?.assets.files === undefined) continue;
        const records = await state.readFilesReturned(state.channelDir(channel), pointer);
        const deleted = new Set((await state.readFilesDeleted(channel)).flatMap((entry) => entry.ids));
        records.filter((record) => !deleted.has(record.id)).forEach((record) => ids.add(record.id));
      } catch (error) {
        logger.error('files.saved_unreadable', { channel, error });
        unreadable.push(channel);
      }
    }
    return { ids, unreadable };
  }

  /**
   * Streams the returned file `id` from the saved files of a channel that has no space now: `unknown` when no such
   * channel saved it; `refused`, logged `files.refused`, when its saved bytes are not the record's or the read fails,
   * and logged `files.download_ended` when its reader ended it, once given bytes.
   */
  async download(id: string, to: DownloadSink, signal?: AbortSignal): Promise<DownloadResult> {
    const { sink, sent } = countedSink(to);
    const unknown: DownloadResult = { ok: false, reason: 'unknown', rule: `no returned file ${id}` };
    if (!RETURNED_FILE_ID.test(id) || !(await this.props.state.exists())) return unknown;
    const found = await this.find(id);
    if (found === undefined) return unknown;
    const { record } = found;
    const boundMs = this.props.boundMs(record.size);
    const bound = new AbortController();
    const timer = setTimeout(() => {
      bound.abort(new Error(`the download passed its bound of ${String(boundMs)} ms`));
    }, boundMs);
    const ending: Ending = {
      signal: signal === undefined ? bound.signal : AbortSignal.any([bound.signal, signal]),
      why: () => (bound.signal.aborted ? (bound.signal.reason as Error).message : READER_ENDED),
    };
    const refuse = (rule: string): DownloadResult => {
      const { name, size } = record;
      logCutDownload(this.props.logger, { channel: found.channel, name, size, sent: sent(), rule });
      return { ok: false, reason: 'refused', rule };
    };
    try {
      const rule = await this.stream(found, sink, ending);
      return rule === undefined ? { ok: true } : refuse(rule);
    } catch (error) {
      // Only the end's own rejection is the end: a read that failed as its reader left is said as what it is.
      return refuse(
        ending.signal.aborted && error === ending.signal.reason
          ? ending.why()
          : `its saved files could not be read: ${(error as Error).message}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Deletes the returned file `id` from the saved files of a channel that has no space now (R17): every saved id of the
   * same place with the record's sha256 — R16's rule over the saved returned files — written as one entry. `unknown`
   * when no such channel saved it, or it was deleted already.
   */
  async delete(id: string): Promise<SavedDeleteResult> {
    const unknown: SavedDeleteResult = { ok: false, reason: 'unknown', rule: `no returned file ${id}` };
    if (!RETURNED_FILE_ID.test(id) || !(await this.props.state.exists())) return unknown;
    const found = await this.find(id);
    if (found === undefined) return unknown;
    const { state, logger } = this.props;
    const { channel, record } = found;
    const path = placeOf(record);
    const returned = await state.readFilesReturned(found.dir, found.pointer);
    const ids = returned.filter((r) => placeOf(r) === path && r.sha256 === record.sha256).map((r) => r.id);
    const entry = { ids, path, size: record.size, sha256: record.sha256 };
    await state.addFilesDeleted(channel, entry);
    logger.info('files.deleted', { channel, name: record.name, ids, bytes: 'saved' });
    return { ok: true, channel, ...entry, bytes: 'saved' };
  }

  /**
   * A delete a live space answered (R17), recorded when the channel's team persists its files (`persisting`, a running
   * persisted channel that saves them) or its promoted generation saved files: written as an entry whether or not that
   * generation holds one of its ids, since the checkpoint in flight may have taken the file before the delete and be
   * promoted with it (the short review of 2026-12-06, CR-M2); and written with no persisted channel running, since a
   * space outlives it at a stop's tail, a stop that fails and a launch that fails after its fill, and the next launch
   * would restore the file from that generation (the delta review of 2026-12-06, D-M1). So a restart before the next
   * checkpoint never brings the file back. A promotion whose returned files hold none of its ids drops it
   * (agents/persisted.ts). Whether it was written: never for a channel that saved no files and persists none.
   */
  async recordLive(deleted: LiveDeleted, persisting: boolean): Promise<boolean> {
    const { state } = this.props;
    const { channel, ...entry } = deleted;
    if (!persisting) {
      if (!(await state.exists())) return false;
      const pointer = await state.readChannelPointer(channel);
      if (pointer?.assets.files === undefined) return false;
    }
    await state.addFilesDeleted(channel, entry);
    return true;
  }

  /**
   * The saved record of `id` in a channel with no space now, or undefined. A channel whose saved state does not read
   * is logged `files.saved_unreadable` and passed over: another channel's file is still found.
   */
  private async find(id: string): Promise<Found | undefined> {
    const { state, logger, live } = this.props;
    for (const channel of await state.savedChannels()) {
      if (live(channel)) continue;
      try {
        const pointer = await state.readChannelPointer(channel);
        if (pointer?.assets.files === undefined) continue;
        const dir = state.channelDir(channel);
        const record = (await state.readFilesReturned(dir, pointer)).find((r) => r.id === id);
        // A file deleted from the saved state is not found (R17).
        const deleted = record === undefined ? [] : await state.readFilesDeleted(channel);
        if (record !== undefined && !deleted.some((entry) => entry.ids.includes(id)))
          return { channel, dir, pointer, record };
      } catch (error) {
        logger.error('files.saved_unreadable', { channel, error });
      }
    }
    return undefined;
  }

  /** The file's bytes to `sink`, checked as a space's download checks them (R12a): undefined once sent whole, else why not. */
  private stream(found: Found, sink: DownloadSink, ending: Ending): Promise<string | undefined> {
    const { record } = found;
    const path = record.folder === undefined ? record.name : `${record.folder}/${record.name}`;
    const check = new Checked(record, sink, ending.signal);
    return found.pointer.filesIncrements === undefined
      ? this.fromWhole(found, path, check, ending)
      : this.fromIncrements(found, path, check, ending);
  }

  /** Saved in increments (film-crew R34): the bytes where the index says, in the delta of the generation it names. */
  private async fromIncrements(
    found: Found,
    path: string,
    check: Checked,
    ending: Ending,
  ): Promise<string | undefined> {
    const { state } = this.props;
    const index = await state.readFilesIndex(found.dir, found.pointer);
    const entry = index?.entries.find((e) => e.kind === 'file' && e.path === path);
    if (entry?.kind !== 'file') return `${path} is not in its saved files`;
    const sized = check.begin(entry.size);
    if (sized !== undefined) return sized;
    if (entry.size > 0) {
      const range = { start: entry.offset, end: entry.offset + entry.size - 1 };
      for await (const chunk of state.stream(state.deltaPath(found.dir, entry.generation), range)) {
        if (ending.signal.aborted) return ending.why();
        await check.write(Buffer.from(chunk));
      }
    }
    return await check.end();
  }

  /** Saved whole (agent-files R15): the entry `channel/<path>` read out of `files.tar`, every other entry passed by. */
  private async fromWhole(found: Found, path: string, check: Checked, ending: Ending): Promise<string | undefined> {
    const { state } = this.props;
    const reader = new EntryReader(`channel/${path}`, check);
    const parser = new TarParser(reader);
    const malformed = (failure: TarFormatFailure): string => `its saved files.tar: ${failure.entry}: ${failure.detail}`;
    for await (const chunk of state.stream(state.assetPath(found.dir, found.pointer, 'files'))) {
      if (ending.signal.aborted) return ending.why();
      const failure = await parser.push(chunk);
      if (failure !== undefined) return reader.refusal ?? malformed(failure);
      if (reader.done) return await check.end();
    }
    // The tar read to its end without the entry's data all passing: a tar that does not end well is what is wrong
    // (an entry met and not ended always leaves the parser inside it), else the entry is not in it.
    const failure = parser.finish();
    return failure === undefined ? `${path} is not in its saved files` : malformed(failure);
  }
}

/** The end of one download: its bound passing or its reader's own end, and the refusal that says which. */
interface Ending {
  readonly signal: AbortSignal;
  readonly why: () => string;
}

/**
 * `work`, or a rejection as soon as `end` aborts: a sink's write that waits on a reader that stalled without closing
 * is left behind, so the download ends at its bound (low 6). The reader's own end rejects it the same way.
 */
async function untilEnd(work: Promise<void>, end: AbortSignal): Promise<void> {
  end.throwIfAborted();
  let stop: (() => void) | undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    stop = () => {
      reject(end.reason as Error);
    };
    end.addEventListener('abort', stop, { once: true });
  });
  try {
    await Promise.race([work, ended]);
  } finally {
    if (stop !== undefined) end.removeEventListener('abort', stop);
  }
}

/**
 * A file's bytes checked on their way to the sink (R12a): a size not the record's refused before `begin`; every byte
 * but the last written as it passes, the last only once the sha256 is the record's.
 */
class Checked {
  private readonly hash = createHash('sha256');
  private held: Buffer | undefined;
  private size = 0;

  constructor(
    private readonly record: SavedReturnedFile,
    private readonly sink: DownloadSink,
    private readonly ending: AbortSignal,
  ) {}

  begin(size: number): string | undefined {
    if (size !== this.record.size)
      return `the file changed since the reply: ${String(size)} bytes, not ${String(this.record.size)}`;
    this.sink.begin({ name: this.record.name, size });
    return undefined;
  }

  async write(chunk: Buffer): Promise<void> {
    this.hash.update(chunk);
    this.size += chunk.length;
    const all = this.held === undefined ? chunk : Buffer.concat([this.held, chunk]);
    if (all.length === 0) return;
    this.held = all.subarray(all.length - 1);
    await untilEnd(this.sink.write(all.subarray(0, all.length - 1)), this.ending);
  }

  async end(): Promise<string | undefined> {
    const sha256 = this.hash.digest('hex');
    if (this.size !== this.record.size || sha256 !== this.record.sha256)
      return `the file changed since the reply: ${String(this.size)} bytes, sha256 ${sha256}`;
    if (this.held !== undefined) await untilEnd(this.sink.write(this.held), this.ending);
    return undefined;
  }
}

/** Reads one regular file's entry out of a saved files.tar into `check`, passing every other entry by. */
class EntryReader implements TarReader {
  /** Whether the wanted entry was met, and whether its data has all passed. */
  found = false;
  done = false;
  /** Why the wanted entry was refused at its header, if it was. */
  refusal: string | undefined;
  private inside = false;

  constructor(
    private readonly want: string,
    private readonly check: Checked,
  ) {}

  entry(header: TarHeader): Promise<TarFormatFailure | undefined> {
    if (header.name !== this.want || this.found) return Promise.resolve(undefined);
    this.found = true;
    if (header.type !== '0' && header.type !== '\0') {
      this.refusal = `${this.want} is not a regular file in its saved files`;
      return Promise.resolve({ entry: this.want, detail: this.refusal });
    }
    const sized = this.check.begin(header.size);
    if (sized !== undefined) {
      this.refusal = sized;
      return Promise.resolve({ entry: this.want, detail: sized });
    }
    this.inside = true;
    return Promise.resolve(undefined);
  }

  async data(chunk: Buffer): Promise<void> {
    if (this.inside) await this.check.write(chunk);
  }

  entryEnd(): Promise<TarFormatFailure | undefined> {
    if (this.inside) {
      this.inside = false;
      this.done = true;
    }
    return Promise.resolve(undefined);
  }

  end(): Promise<void> {
    return Promise.resolve();
  }
}
