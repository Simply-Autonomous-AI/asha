// Cloud Connect 4's uploader, the host's side (the web plan cloud-connect-artifacts.md, "When file storage is on",
// "What is uploaded", "Copying an older file back", "Whose file it is", "Throttles, budgets and 429"; R3–R8, R31, R35,
// R37). The channel relay hands it each reply it relays; for each file the agent returned with it, while every
// condition of R3 holds, it:
//
// - takes `who` from `uploadWho`, the relay's own rule for whose sessions get the message (R37), and uploads nothing
//   for a reply with no `user`, or one whose grant has ended (R4);
// - keeps a record of the file, 0600 beside the binding (artifacts-record.ts), and always asks the cloud, whatever the
//   record says: `exists` points the message at the cloud's id and sends nothing (R4, R36);
// - makes a thumbnail first, through the injected maker (thumbnail.ts), which never delays or fails the file (R30);
// - sends the bytes only to the one bucket host the relay's mint named for the stage, compared exactly, over HTTPS (R5,
//   debt D280), each `PUT` bounded at 10 minutes and a minute for each 10 MiB, and at 60 s without progress; a first
//   try and three more after 5, 30 and 120 s, each with a new address under the same id; a `412`, or an answer lost
//   after the last byte, is followed by `done`; a `429` waits its `retry-after` (5 s without one) and is no try, and
//   the fifth in a row gives the file up as `busy` (R6, R35);
// - runs at most two uploads at once, files newly returned before copies asked for again (R6, R31), and aborts all of
//   them within 5 s of a condition ending (R3);
// - logs an upload by id, size and outcome, never a name or an address (R8); an address refused for its host names the
//   host it gave and the one pinned, never its path or signature.
//
// It answers a session's `list` and `reupload` from the record, for that session's own files only (R7, R31).
//
// The owner's Delete and Rename (docs/plans/archive/files-delete-rename.md R11 to R13), one at a time in arrival order, at
// most 20 waiting: a delete aborts the record's uploads, asks the daemon to delete its file, and marks deleted every
// record of a file id the daemon names, so none is listed, found, copied, renamed or recorded again; a rename changes
// the record's name alone, never the file, after R12's checks. Each is logged `cloud.file_managed` by its operation,
// size and outcome, never a name.

import { createHash } from 'node:crypto';

import type { Logger } from '../log.js';
import type { RelayedMessage, Viewer } from './channel-content.js';
import { maySee, uploadWho } from './channel-content.js';
import {
  addressProblem,
  type ArtifactCloud,
  type DoneAnswer,
  type ObjectPut,
  type Presigned,
  type PutOutcome,
  type UploadAnswer,
  type UploadRequest,
} from './artifacts-cloud.js';
import { fileNameProblem } from '../../shared/files.js';
import { LIST_ENTRIES, FILE_INFO_BYTES, type FileRequest } from './artifacts-frames.js';
import type { ArtifactRecord, RecordOutcome, RecordStore } from './artifacts-record.js';
import { storageState, type StorageInputs } from './artifacts-settings.js';
import type { Grant } from './relay-api.js';
import type { RelayClock } from './relay-socket.js';
import type { ThumbnailInput, ThumbnailResult } from './thumbnail.js';

/** R3: the conditions are read this often, so an upload stops within 5 s of one ending. */
const STATE_POLL_MS = 2_000;
/** R6: at most two uploads at once on a host. */
const SLOTS = 2;
/** R6: the delays before the second, third and fourth tries. */
const FIRST_DELAY_MS = 5_000;
const SECOND_DELAY_MS = 30_000;
const THIRD_DELAY_MS = 120_000;
export const RETRY_DELAYS_MS: readonly number[] = [FIRST_DELAY_MS, SECOND_DELAY_MS, THIRD_DELAY_MS];
/** R35: the wait for a `429` without a usable `retry-after`, and the most in a row for one file. */
const SLOW_DEFAULT_S = 5;
const SLOWS_IN_A_ROW = 5;
const MS_PER_SECOND = 1_000;
const MS_PER_MINUTE = 60_000;
/** R6: a `PUT` is abandoned at 10 minutes and a minute for each 10 MiB, and at 60 s without progress. */
const PUT_BASE_MINUTES = 10;
const MIB = 1_048_576;
const MIB_PER_MINUTE = 10;
const PUT_MIB_PER_MINUTE = MIB_PER_MINUTE * MIB;
const STALL_MS = 60_000;
/** R4: the limits for a type: 5 GiB for `video/mp4` and `video/webm`, 500 MiB for anything else. */
const VIDEO_MAX = 5_368_709_120;
const OTHER_MAX = 524_288_000;
const VIDEO_TYPES: ReadonlySet<string> = new Set(['video/mp4', 'video/webm']);
/** R31: a session asks for at most 6 copies in any 60 s, and a host holds at most 20 waiting. */
const COPIES_PER_MINUTE = 6;
const COPIES_WAITING = 20;
/** What a name and a channel are cut to (What is uploaded). */
const NAME_BYTES = 255;
const CHANNEL_BYTES = 128;
const ID_BYTES = 16;
/** The largest request id, whose digits a page's size is measured with. */
const LARGEST_ID = 2_147_483_647;
/** files-delete-rename R13: one delete or rename running and 20 waiting; one more is `busy`. */
const MANAGE_MAX = 21;

/** What the daemon answers a delete (R14): the file ids that went, an id it does not know, its lock held, or why not. */
export type RemoveAnswer =
  | { readonly kind: 'deleted'; readonly ids: readonly string[] }
  | { readonly kind: 'gone' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'failed'; readonly why: string };

/** A delete or a rename (R9). */
type Managed = Extract<FileRequest, { readonly form: 'delete' | 'rename' }>;

/** The text after a name's last `.`, none when it has no `.` past its first character (R12). */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * The declared type of a returned file, from its name's extension (the builder's call, 2026-11-28: a returned file
 * carries no type of its own); the cloud keeps it only when it is on its list, so any other is
 * `application/octet-stream`.
 */
const TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
};

export function declaredType(name: string): string {
  const dot = name.lastIndexOf('.');
  const extension = dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
  return Object.hasOwn(TYPES, extension)
    ? (TYPES[extension] ?? 'application/octet-stream')
    : 'application/octet-stream';
}

/** The limit for a declared type (R4). */
export function sizeLimit(type: string): number {
  return VIDEO_TYPES.has(type) ? VIDEO_MAX : OTHER_MAX;
}

/** `text` with every control character dropped, and `/` and `\` too when `slashes`, cut to `bytes` of UTF-8. */
function cleaned(text: string, bytes: number, slashes: boolean): string {
  const kept = Array.from(text).filter((char) => {
    const code = char.codePointAt(0) ?? 0;
    const CONTROL_END = 0x20;
    const DELETE = 0x7f;
    const C1_END = 0x9f;
    const control = code < CONTROL_END || (code >= DELETE && code <= C1_END);
    return !control && !(slashes && (char === '/' || char === '\\'));
  });
  const cut = kept.reduce<{ readonly used: number; readonly out: string }>(
    (sum, char) => {
      const size = Buffer.byteLength(char, 'utf8');
      return sum.used + size > bytes
        ? { used: Number.POSITIVE_INFINITY, out: sum.out }
        : { used: sum.used + size, out: sum.out + char };
    },
    { used: 0, out: '' },
  );
  return cut.out;
}

/**
 * A character a name may not hold beyond the controls (the CC4 security review's L3, 2026-11-30): a bidi embedding or
 * override (U+202A–U+202E), a bidi isolate (U+2066–U+2069), or a surrogate not in a pair. The cloud refuses exactly
 * these (infra `hosts-artifacts/upload.ts`, `isFileName`); `Array.from` yields a pair as one code point above U+FFFF.
 */
function disguises(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  const BIDI_OVERRIDES = [0x202a, 0x202e] as const;
  const BIDI_ISOLATES = [0x2066, 0x2069] as const;
  const SURROGATES = [0xd800, 0xdfff] as const;
  return [BIDI_OVERRIDES, BIDI_ISOLATES, SURROGATES].some(([first, last]) => code >= first && code <= last);
}

/**
 * A mark that changes only how a name shows (files-delete-rename R12; the website's review CR-L8, web `1dae336`): the
 * zero-width space, non-joiner and joiner with the left-to-right and right-to-left marks (U+200B–U+200F), the Arabic
 * letter mark (U+061C), the word joiner (U+2060) and the zero-width no-break space (U+FEFF). A rename to a name holding
 * one is `invalid`, as the page refuses it; `cleanName` keeps them, since the cloud takes them in an upload's name.
 */
function hiddenMark(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  const ZERO_WIDTH = [0x200b, 0x200f] as const;
  const ARABIC_MARK = [0x061c, 0x061c] as const;
  const WORD_JOINER = [0x2060, 0x2060] as const;
  const NO_BREAK_SPACE_MARK = [0xfeff, 0xfeff] as const;
  return [ZERO_WIDTH, ARABIC_MARK, WORD_JOINER, NO_BREAK_SPACE_MARK].some(
    ([first, last]) => code >= first && code <= last,
  );
}

/**
 * A name as the cloud takes it (What is uploaded): at most 255 bytes, no control character, bidi override or isolate,
 * lone surrogate, `/` or `\`.
 */
export function cleanName(name: string): string {
  const made = cleaned(
    Array.from(name)
      .filter((char) => !disguises(char))
      .join(''),
    NAME_BYTES,
    true,
  );
  return made === '' ? 'file' : made;
}

/** A returned file, as a reply carries it (agent-files R12). */
interface Returned {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

function returnedFiles(value: unknown): Returned[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (each): each is Returned =>
      typeof each === 'object' &&
      each !== null &&
      typeof (each as Returned).id === 'string' &&
      typeof (each as Returned).name === 'string' &&
      typeof (each as Returned).size === 'number' &&
      typeof (each as Returned).sha256 === 'string',
  );
}

/** A returned file the daemon no longer holds, or whose bytes are not those of its record (R31's `gone`). */
export class FileGone extends Error {
  constructor() {
    super('the returned file is no longer held');
    this.name = 'FileGone';
  }
}

export interface UploaderDeps {
  readonly clock: RelayClock;
  readonly logger: Logger;
  /** The system's random source (R4's ids). */
  readonly random: (size: number) => Buffer;
  readonly cloud: ArtifactCloud;
  readonly put: ObjectPut;
  /**
   * The stage bucket's host name, exactly as the last relay token's mint answer named it, or undefined while none is
   * held or the mint named none (R5, debt D280): the only host a `PUT` goes to.
   */
  readonly bucket: () => string | undefined;
  /** What R3's five conditions are read from. */
  readonly inputs: () => Promise<StorageInputs>;
  /** The last relay token's `grants`, which `uploadWho` reads (R37). */
  readonly grants: () => readonly Grant[];
  /** A returned file's bytes by the daemon's id, through its file-serving function; FileGone when it holds none. */
  readonly read: (fileId: string, signal: AbortSignal) => AsyncIterable<Uint8Array>;
  /**
   * Whether the daemon still holds a returned file by its id, reading no byte (files-tab-redesign R4, Q8): the list
   * says `gone` for one it no longer holds. A rejection is a failure, never an answer.
   */
  readonly held: (fileId: string) => Promise<boolean>;
  readonly thumbnail: (input: ThumbnailInput) => Promise<ThumbnailResult>;
  readonly records: RecordStore;
  /** The bound host's id, or undefined when unbound. */
  readonly hostId: () => Promise<string | undefined>;
  /** A `file_info` announcement, to the sessions that may see `user`'s conversations (R7). */
  readonly announce: (user: string, body: Readonly<Record<string, unknown>>) => void;
  /**
   * The daemon's delete of a returned file by its id (files-delete-rename R11, R14), bounded at 90 s (R13) by its
   * wiring: a rejection is a failure.
   */
  readonly remove: (fileId: string) => Promise<RemoveAnswer>;
}

/** The reads' notes of these deleted file ids forgotten, and their kept thumbnails of these sha256s, which no listed record has any more (R11). */
type Forget = (ids: readonly string[], sha256s: readonly string[]) => void;

type Attributed = ReturnType<typeof uploadWho>;

interface Job {
  readonly rid: string;
  readonly reply: string;
  readonly copy: boolean;
  /** The request's fields; `id` is new for every upload, the same over its tries. */
  readonly ask: Omit<UploadRequest, 'thumbSize' | 'thumbSha256'>;
  readonly fileId: string;
  readonly user: string;
  readonly abort: AbortController;
  /** A copy's session, answered when the copy is stored or not (R31). */
  readonly answer?: (body: Readonly<Record<string, unknown>>) => void;
}

type JobEnd =
  | { readonly kind: 'stored'; readonly id: string; readonly thumb: boolean }
  | { readonly kind: 'refused'; readonly outcome: RecordOutcome; readonly code: string };

interface Thumb {
  readonly bytes: Buffer;
  readonly sha256: string;
}

/** Why no `PUT` is sent while `deps.bucket` gives none (R5, debt D280), as the log says it. */
const NO_BUCKET = 'no relay token has named the stage bucket yet, or the mint named none';

/**
 * What `cloud.artifact_try_failed` adds to a failed try, named one by one so the log-privacy guard reads each: a fixed
 * sentence of why, a failed `PUT`'s own error (S3's status, a connection's or the file route's), or the upload URL's host
 * and the bucket the mint named; never a file's name, user, text or address.
 */
interface RetryFields {
  readonly why?: string;
  readonly host?: string;
  readonly bucket?: string;
}

/** Why a try ended without a stored file: try again, wait for a `429`, or end the file. */
type TryEnd =
  | { readonly kind: 'retry'; readonly code: string; readonly fields?: RetryFields }
  | { readonly kind: 'slow'; readonly seconds: number | undefined }
  | { readonly kind: 'end'; readonly end: JobEnd };

/** The uploads of one host: built with the daemon's relay, started once, stopped at its stop. */
export class Uploader {
  /** Every failure and skip, by its code (R6, R8). */
  readonly counts = new Map<string, number>();
  private records: ArtifactRecord[] = [];
  /** The daemon file ids a list found it no longer holds (files-tab-redesign Q8): `gone` for good, not asked again. */
  private readonly lost = new Set<string>();
  private loaded: string | undefined;
  private saving: Promise<void> = Promise.resolve();
  private on = false;
  private readonly fresh: Job[] = [];
  private readonly copies: Job[] = [];
  private readonly running = new Set<Job>();
  private readonly asked = new Map<string, number[]>();
  private cancelPoll: (() => void) | undefined;
  private stopped = false;
  /** R13: the deletes and renames, one after another, and how many are running or waiting. */
  private manageTail: Promise<void> = Promise.resolve();
  private managing = 0;

  constructor(private readonly deps: UploaderDeps) {}

  async start(): Promise<void> {
    await this.readState();
    this.poll();
  }

  stop(): void {
    this.stopped = true;
    this.cancelPoll?.();
    this.end('stopped');
  }

  /** Whether every condition of R3 holds now. */
  get storing(): boolean {
    return this.on;
  }

  private poll(): void {
    this.cancelPoll = this.deps.clock.schedule(() => {
      void this.pollOnce();
    }, STATE_POLL_MS);
  }

  private async pollOnce(): Promise<void> {
    try {
      await this.readState();
    } catch (error) {
      this.deps.logger.error('cloud.artifact_state_failed', { error });
      this.on = false;
      this.end('off');
    }
    if (!this.stopped) this.poll();
  }

  private async readState(): Promise<void> {
    const state = storageState(await this.deps.inputs());
    const was = this.on;
    this.on = state.on;
    if (was !== state.on)
      this.deps.logger.info('cloud.artifacts_state', state.on ? { on: true } : { on: false, why: state.why });
    if (was && !state.on) this.end('off');
  }

  /** Every waiting and running upload ended: those running aborted, each recorded and reported `off` (R3). */
  private end(why: string): void {
    const waiting = [...this.fresh.splice(0), ...this.copies.splice(0)];
    waiting.forEach((job) => {
      void this.finish(job, { kind: 'refused', outcome: 'off', code: 'off' });
    });
    this.running.forEach((job) => {
      job.abort.abort(new Error(why));
    });
  }

  private count(code: string): void {
    this.counts.set(code, (this.counts.get(code) ?? 0) + 1);
  }

  // ------------------------------------------------------------------ the record (R4)

  private async ensureLoaded(): Promise<string | undefined> {
    const hostId = await this.deps.hostId();
    if (hostId === undefined) return undefined;
    if (this.loaded !== hostId) {
      this.records = await this.deps.records.load(hostId);
      this.loaded = hostId;
    }
    return hostId;
  }

  private keep(record: ArtifactRecord): void {
    const index = this.records.findIndex((each) => each.rid === record.rid);
    if (index >= 0) this.records[index] = record;
    else this.records.push(record);
    const hostId = this.loaded;
    if (hostId === undefined) return;
    const snapshot = [...this.records];
    const before = this.saving;
    this.saving = this.saveAfter(before, hostId, snapshot);
  }

  /** One write of the record, after the one before it: writes never overlap, and a failure is logged (R4). */
  private async saveAfter(before: Promise<void>, hostId: string, snapshot: readonly ArtifactRecord[]): Promise<void> {
    await before;
    try {
      await this.deps.records.save(hostId, snapshot);
    } catch (error) {
      this.deps.logger.error('cloud.artifact_record_failed', { error });
    }
  }

  /** The writes queued so far, done: for a test, and for the daemon's stop. */
  settled(): Promise<void> {
    return this.saving;
  }

  private newId(): string {
    return this.deps.random(ID_BYTES).toString('hex');
  }

  // ------------------------------------------------------------------ returned files (R4, R37)

  /**
   * A reply the relay relays, with the files its agent returned: each recorded, and asked for while storage is on. With
   * storage off each is recorded all the same, `off` and never uploaded, so the host's list names it and the website
   * reads it over the session (applications Version 1.6, R121: the owner, 2026-12-05, "I don't see any of the generated
   * images ... I should see them").
   */
  async returned(channel: string, reply: RelayedMessage, files: unknown): Promise<void> {
    const list = returnedFiles(files);
    if (list.length === 0) return;
    if ((await this.ensureLoaded()) === undefined) return;
    if (!this.on) {
      const at = new Date(this.deps.clock.now()).toISOString();
      list.forEach((file) => {
        this.recordOnly(channel, reply.conversation, reply.user, file, at);
      });
      return;
    }
    const attributed = uploadWho(reply.user, this.deps.grants());
    list.forEach((file) => {
      this.admit(channel, reply, file, attributed);
    });
  }

  /**
   * A channel's history (R121): every file its messages returned that no record names yet, recorded `off` and never
   * uploaded, at the message's own time, so the files returned before this daemon recorded them are listed too.
   */
  async recall(channel: string, records: readonly unknown[]): Promise<void> {
    if ((await this.ensureLoaded()) === undefined) return;
    records.forEach((record) => {
      if (typeof record !== 'object' || record === null) return;
      const { type, files, conversation, user, at } = record as Readonly<Record<string, unknown>>;
      if (type !== 'message') return;
      const when = typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : null;
      if (when === null) return;
      returnedFiles(files).forEach((file) => {
        this.recordOnly(
          channel,
          typeof conversation === 'string' ? conversation : null,
          typeof user === 'string' ? user : null,
          file,
          when,
        );
      });
    });
  }

  /** A returned file recorded `off`, never uploaded: once, by the daemon's id of the file. */
  private recordOnly(
    channel: string,
    conversation: string | null,
    user: string | null,
    file: Returned,
    at: string,
  ): void {
    if (this.records.some((each) => each.fileId === file.id)) return;
    this.keep({
      rid: this.newId(),
      fileId: file.id,
      stored: null,
      name: cleanName(file.name),
      type: declaredType(file.name),
      size: file.size,
      sha256: file.sha256,
      channel,
      conversation,
      user,
      at,
      storedAt: null,
      outcome: 'off',
    });
  }

  /**
   * The record of `rid` a session may see (R121): what a read of it over the session needs, or undefined for one it may
   * not see or that does not exist.
   */
  async find(
    viewer: Viewer,
    rid: string,
  ): Promise<
    | {
        readonly fileId: string;
        readonly size: number;
        readonly sha256: string;
        readonly user: string | null;
        readonly type: string;
      }
    | undefined
  > {
    if ((await this.ensureLoaded()) === undefined) return undefined;
    const grants = this.deps.grants();
    const record = this.records.find(
      (each) => each.rid === rid && each.deleted !== true && each.user !== null && maySee(viewer, each.user, grants),
    );
    return record === undefined
      ? undefined
      : { fileId: record.fileId, size: record.size, sha256: record.sha256, user: record.user, type: record.type };
  }

  private admit(channel: string, reply: RelayedMessage, file: Returned, attributed: Attributed): void {
    // A file the owner deleted is never recorded again (files-delete-rename R11).
    if (this.records.some((each) => each.deleted === true && each.fileId === file.id)) return;
    const name = cleanName(file.name);
    const type = declaredType(file.name);
    const record: ArtifactRecord = {
      rid: this.newId(),
      fileId: file.id,
      stored: null,
      name,
      type,
      size: file.size,
      sha256: file.sha256,
      channel,
      conversation: reply.conversation,
      user: reply.user,
      at: new Date(this.deps.clock.now()).toISOString(),
      storedAt: null,
      outcome: 'pending',
    };
    if (attributed.who === null) {
      this.keep({ ...record, outcome: attributed.why });
      this.count(attributed.why);
      return;
    }
    const { who, user } = attributed;
    if (file.size > sizeLimit(type)) {
      this.keep({ ...record, outcome: 'too_large' });
      this.deps.logger.info('cloud.artifact_upload', { id: record.rid, size: file.size, outcome: 'too_large' });
      this.deps.announce(user, { k: 'file_info', form: 'refused', message: reply.id, file: file.id, why: 'too_large' });
      return;
    }
    this.keep(record);
    this.queue({
      rid: record.rid,
      reply: reply.id,
      copy: false,
      ask: {
        id: this.newId(),
        size: file.size,
        sha256: file.sha256,
        name,
        type,
        channel: cleaned(channel, CHANNEL_BYTES, false),
        who,
      },
      fileId: file.id,
      user,
      abort: new AbortController(),
    });
  }

  private queue(job: Job): void {
    (job.copy ? this.copies : this.fresh).push(job);
    this.next();
  }

  /** R6, R31: a free slot takes a newly returned file before a copy. */
  private next(): void {
    if (this.running.size >= SLOTS || !this.on) return;
    const job = this.fresh.shift() ?? this.copies.shift();
    if (job === undefined) return;
    this.running.add(job);
    void this.runInSlot(job);
  }

  private async runInSlot(job: Job): Promise<void> {
    try {
      await this.run(job);
    } finally {
      this.running.delete(job);
      this.next();
    }
  }

  // ------------------------------------------------------------------ one upload (R5, R6, R35)

  private async run(job: Job): Promise<void> {
    let end: JobEnd;
    try {
      const thumb = await this.thumb(job);
      end = await this.tries(job, thumb, 0, 0, false);
    } catch (error) {
      if (job.abort.signal.aborted) end = { kind: 'refused', outcome: 'off', code: 'off' };
      else {
        this.deps.logger.error('cloud.artifact_upload_failed', { id: job.ask.id, size: job.ask.size, error });
        end = { kind: 'refused', outcome: 'failed', code: 'failed' };
      }
    }
    await this.finish(job, end);
  }

  private async finish(job: Job, end: JobEnd): Promise<void> {
    const record = this.records.find((each) => each.rid === job.rid);
    const outcome = end.kind === 'stored' ? 'stored' : end.outcome;
    this.deps.logger.info('cloud.artifact_upload', { id: job.ask.id, size: job.ask.size, outcome });
    if (record !== undefined)
      this.keep({
        ...record,
        outcome,
        stored: end.kind === 'stored' ? end.id : record.stored,
        storedAt: end.kind === 'stored' ? new Date(this.deps.clock.now()).toISOString() : record.storedAt,
      });
    const why = end.kind === 'refused' ? end.code : undefined;
    const body =
      end.kind === 'stored'
        ? {
            k: 'file_info',
            form: 'stored',
            message: job.reply,
            file: job.fileId,
            id: end.id,
            sha256: job.ask.sha256,
            thumb: end.thumb,
          }
        : { k: 'file_info', form: 'refused', message: job.reply, file: job.fileId, why };
    this.deps.announce(job.user, body);
    if (job.answer !== undefined && end.kind === 'stored') job.answer({ form: 'reupload', stored: end.id });
    else if (job.answer !== undefined) job.answer({ why });
    await Promise.resolve();
  }

  /** The thumbnail, made once before the first try, or null; never a reason the file waits or fails (R30). */
  private async thumb(job: Job): Promise<Thumb | null> {
    const made = await this.deps.thumbnail({
      id: job.ask.id,
      type: job.ask.type,
      size: job.ask.size,
      // Streamed from the daemon's file-serving function at each call, never held whole here.
      open: () => this.deps.read(job.fileId, job.abort.signal),
    });
    if (made.kind !== 'made') return null;
    return { bytes: made.jpeg, sha256: createHash('sha256').update(made.jpeg).digest('hex') };
  }

  /** Tries until stored, refused, given up or `busy`: `tried` failed tries so far, `slows` 429s in a row. */
  private async tries(job: Job, thumb: Thumb | null, tried: number, slows: number, granted: boolean): Promise<JobEnd> {
    const result = await this.once(job, thumb);
    const wasGranted = granted || result.granted;
    if (result.end.kind === 'end') return result.end.end;
    if (result.end.kind === 'slow') {
      if (slows + 1 >= SLOWS_IN_A_ROW) return this.giveUp(job, wasGranted, 'busy');
      await this.wait(job, (result.end.seconds ?? SLOW_DEFAULT_S) * MS_PER_SECOND);
      return this.tries(job, thumb, tried, slows + 1, wasGranted);
    }
    this.count(result.end.code);
    this.deps.logger.warn('cloud.artifact_try_failed', {
      id: job.ask.id,
      size: job.ask.size,
      code: result.end.code,
      why: result.end.fields?.why,
      host: result.end.fields?.host,
      bucket: result.end.fields?.bucket,
    });
    const delay = RETRY_DELAYS_MS[tried];
    if (delay === undefined) {
      // Given up for good: the one record at error that the file never reached the cloud (§11), its last try's reason.
      const why = result.end.fields?.why;
      this.deps.logger.error('cloud.artifact_upload_failed', {
        id: job.ask.id,
        size: job.ask.size,
        error: new Error(why === undefined ? result.end.code : `${result.end.code}: ${why}`),
      });
      return this.giveUp(job, wasGranted, 'failed');
    }
    await this.wait(job, delay);
    return this.tries(job, thumb, tried + 1, 0, wasGranted);
  }

  /** R6: the file given up; `done` with `gave_up` for an id the cloud granted. */
  private async giveUp(job: Job, granted: boolean, code: 'busy' | 'failed'): Promise<JobEnd> {
    if (granted) {
      const answer = await this.deps.cloud.done(job.ask.id, job.ask.who, true, job.abort.signal);
      if (answer.kind !== 'stored' && answer.kind !== 'refused')
        this.deps.logger.warn('cloud.artifact_gave_up_unanswered', { id: job.ask.id, code: answer.kind });
    }
    return { kind: 'refused', outcome: code, code };
  }

  /** One try: ask, send, confirm. */
  private async once(job: Job, thumb: Thumb | null): Promise<{ readonly end: TryEnd; readonly granted: boolean }> {
    const ask: UploadRequest = {
      ...job.ask,
      thumbSize: thumb === null ? 0 : thumb.bytes.length,
      thumbSha256: thumb === null ? null : thumb.sha256,
    };
    const answer: UploadAnswer = await this.deps.cloud.upload(ask, job.abort.signal);
    this.aborted(job);
    if (answer.kind === 'slow') return { end: { kind: 'slow', seconds: answer.retryAfterSeconds }, granted: false };
    if (answer.kind === 'failed') return { end: { kind: 'retry', code: 'upload_unanswered' }, granted: false };
    if (answer.kind === 'exists')
      return { end: { kind: 'end', end: { kind: 'stored', id: answer.id, thumb: false } }, granted: false };
    if (answer.kind === 'refused') return { end: { kind: 'end', end: refusal(answer.code) }, granted: false };
    return {
      end: await this.send(job, answer.file, thumb === null ? null : { target: answer.thumb, bytes: thumb.bytes }),
      granted: true,
    };
  }

  private aborted(job: Job): void {
    if (job.abort.signal.aborted) throw new Error('aborted');
  }

  private async send(
    job: Job,
    file: Presigned,
    thumb: { readonly target: Presigned | null; readonly bytes: Buffer } | null,
  ): Promise<TryEnd> {
    const bucket = this.deps.bucket();
    if (bucket === undefined) return { kind: 'retry', code: 'file_no_bucket', fields: { why: NO_BUCKET } };
    const problem = addressProblem(file.url, bucket);
    if (problem !== undefined)
      return { kind: 'retry', code: `file_${problem.code}`, fields: { host: problem.host, bucket } };
    const outcome = await this.putBounded(job, file, () => this.deps.read(job.fileId, job.abort.signal), job.ask.size);
    this.aborted(job);
    if (outcome.kind === 'failed') return { kind: 'retry', code: 'put_failed', fields: { why: outcome.detail } };
    if (thumb?.target !== null && thumb !== null) await this.sendThumb(job, thumb.target, thumb.bytes, bucket);
    return this.confirm(job, 0);
  }

  /** The thumbnail's `PUT`: refused or failed, it is logged, and the file goes on without it (R30). */
  private async sendThumb(job: Job, target: Presigned, bytes: Buffer, bucket: string): Promise<void> {
    const problem = addressProblem(target.url, bucket);
    if (problem !== undefined) {
      this.count(`thumb_${problem.code}`);
      this.deps.logger.warn('cloud.artifact_thumb_refused', {
        id: job.ask.id,
        size: bytes.length,
        code: problem.code,
        host: problem.host,
        bucket,
      });
      return;
    }
    const outcome = await this.putBounded(job, target, () => oneChunk(bytes), bytes.length);
    if (outcome.kind === 'failed') {
      this.count('thumb_put_failed');
      this.deps.logger.warn('cloud.artifact_thumb_failed', { id: job.ask.id, size: bytes.length, code: 'put_failed' });
    }
  }

  /** `done` after the `PUT`: `stored` ends the file; a `429` is waited out (R35); anything else is a failed try. */
  private async confirm(job: Job, slows: number): Promise<TryEnd> {
    const answer: DoneAnswer = await this.deps.cloud.done(job.ask.id, job.ask.who, false, job.abort.signal);
    this.aborted(job);
    if (answer.kind === 'stored') return { kind: 'end', end: { kind: 'stored', id: job.ask.id, thumb: answer.thumb } };
    if (answer.kind !== 'slow')
      return { kind: 'retry', code: answer.kind === 'refused' ? `done_${answer.code}` : 'done_unanswered' };
    if (slows + 1 >= SLOWS_IN_A_ROW) return { kind: 'slow', seconds: answer.retryAfterSeconds };
    await this.wait(job, (answer.retryAfterSeconds ?? SLOW_DEFAULT_S) * MS_PER_SECOND);
    return this.confirm(job, slows + 1);
  }

  /** R6: one `PUT`, abandoned at its bound or after 60 s without progress, or when the job is aborted. */
  private async putBounded(
    job: Job,
    target: Presigned,
    body: () => AsyncIterable<Uint8Array>,
    size: number,
  ): Promise<PutOutcome> {
    const controller = new AbortController();
    const { clock } = this.deps;
    const limitMs = (PUT_BASE_MINUTES + Math.ceil(size / PUT_MIB_PER_MINUTE)) * MS_PER_MINUTE;
    const cancelLimit = clock.schedule(() => {
      controller.abort(new Error('the PUT passed its bound'));
    }, limitMs);
    let cancelStall = clock.schedule(() => {
      controller.abort(new Error('the PUT made no progress for 60 s'));
    }, STALL_MS);
    const onJob = (): void => {
      controller.abort(job.abort.signal.reason);
    };
    job.abort.signal.addEventListener('abort', onJob, { once: true });
    const progress = (): void => {
      cancelStall();
      cancelStall = clock.schedule(() => {
        controller.abort(new Error('the PUT made no progress for 60 s'));
      }, STALL_MS);
    };
    const aborted = new Promise<PutOutcome>((resolve) => {
      controller.signal.addEventListener('abort', () => {
        resolve({ kind: 'failed', detail: abandoned(controller.signal) });
      });
    });
    try {
      const outcome = await Promise.race([this.deps.put.put(target, body, progress, controller.signal), aborted]);
      return controller.signal.aborted && outcome.kind !== 'ok'
        ? { kind: 'failed', detail: abandoned(controller.signal) }
        : outcome;
    } finally {
      cancelLimit();
      cancelStall();
      job.abort.signal.removeEventListener('abort', onJob);
    }
  }

  /** Waits `ms` on the injected clock; an abort of the job ends the wait by throwing. */
  private wait(job: Job, ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        cancel();
        reject(new Error('aborted'));
      };
      const cancel = this.deps.clock.schedule(() => {
        job.abort.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      if (job.abort.signal.aborted) onAbort();
      else job.abort.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ------------------------------------------------------------------ a session's requests (R7, R29, R31)

  /**
   * A session's `file_req`: its answer's fields but `k` and `id`. Only the session's own files are seen; any other
   * record is answered as one that does not exist. `listRoom` says whether the session's minute budget has the 256 KB a
   * list page needs (R29).
   */
  async request(
    viewer: Viewer & { readonly sid: string },
    request: FileRequest,
    listRoom: boolean,
    answer: (body: Readonly<Record<string, unknown>>) => void,
    forget: Forget,
  ): Promise<void> {
    if ((await this.ensureLoaded()) === undefined) {
      answer({ why: 'off' });
      return;
    }
    const own = this.visible(viewer);
    if (request.form === 'list') {
      if (!listRoom) answer({ why: 'busy' });
      else answer({ form: 'list', ...(await this.page(own, request.page)) });
      return;
    }
    if (request.form === 'delete' || request.form === 'rename') {
      await this.manage(viewer, request, answer, forget);
      return;
    }
    const record = own.find((each) => each.rid === request.rid);
    if (record === undefined) {
      answer({ why: 'unknown' });
      return;
    }
    await this.reupload(viewer.sid, record, answer);
  }

  /** The records a session may see (R7), none of them deleted (files-delete-rename R10, R11). */
  private visible(viewer: Viewer): ArtifactRecord[] {
    const grants = this.deps.grants();
    return this.records.filter(
      (each) => each.deleted !== true && each.user !== null && maySee(viewer, each.user, grants),
    );
  }

  // ------------------------------------------------------------------ the owner's delete and rename (R11 to R13)

  /** R13: run after every delete and rename before it, or `busy` with one running and 20 waiting. */
  private async manage(
    viewer: Viewer,
    request: Managed,
    answer: (body: Readonly<Record<string, unknown>>) => void,
    forget: Forget,
  ) {
    if (this.managing >= MANAGE_MAX) {
      answer({ why: 'busy' });
      return;
    }
    this.managing += 1;
    const turn = this.manageTail.then(() => this.manageOne(viewer, request, answer, forget));
    this.manageTail = turn;
    try {
      await turn;
    } finally {
      this.managing -= 1;
    }
  }

  /** One delete or rename, of a record the session may see when its turn comes; never rejects. */
  private async manageOne(
    viewer: Viewer,
    request: Managed,
    answer: (body: Readonly<Record<string, unknown>>) => void,
    forget: Forget,
  ): Promise<void> {
    const record = this.visible(viewer).find((each) => each.rid === request.rid);
    if (record === undefined) {
      answer({ why: 'unknown' });
      return;
    }
    if (request.form === 'rename') this.rename(record, request.name, answer);
    else await this.remove(record, answer, forget);
  }

  private managed(operation: 'delete' | 'rename', size: number, outcome: string): void {
    this.deps.logger.info('cloud.file_managed', { operation, size, outcome });
  }

  /**
   * R11: the record's uploads ended, the daemon asked to delete its file, and every record of a file id it names — or,
   * when it knows none, of the record's own — marked deleted; answered with the record's online copy's id.
   */
  private async remove(
    record: ArtifactRecord,
    answer: (body: Readonly<Record<string, unknown>>) => void,
    forget: Forget,
  ) {
    this.endUploads(record.rid);
    let removed: RemoveAnswer;
    try {
      removed = await this.deps.remove(record.fileId);
    } catch (error) {
      removed = { kind: 'failed', why: '' };
      this.deps.logger.error('cloud.file_manage_failed', { operation: 'delete', error });
    }
    if (removed.kind === 'busy' || removed.kind === 'failed') {
      if (removed.kind === 'failed' && removed.why !== '')
        this.deps.logger.error('cloud.file_manage_failed', { operation: 'delete', error: new Error(removed.why) });
      this.managed('delete', record.size, removed.kind);
      answer({ why: removed.kind });
      return;
    }
    const named = new Set([record.fileId, ...(removed.kind === 'deleted' ? removed.ids : [])]);
    const marked = this.records.filter((each) => each.deleted !== true && named.has(each.fileId));
    marked.forEach((each) => {
      this.keep({ ...each, deleted: true });
    });
    const held = new Set(this.records.filter((each) => each.deleted !== true).map((each) => each.sha256));
    const unheld = [...new Set(marked.map((each) => each.sha256))].filter((sha256) => !held.has(sha256));
    forget([...named], unheld);
    this.managed('delete', record.size, 'deleted');
    answer({ form: 'delete', stored: this.records.find((each) => each.rid === record.rid)?.stored ?? null });
  }

  /** Every queued upload of the record ended `off`, and every running one aborted (R11). */
  private endUploads(rid: string): void {
    for (const queue of [this.fresh, this.copies]) {
      const ended = queue.filter((job) => job.rid === rid);
      queue.splice(0, queue.length, ...queue.filter((job) => job.rid !== rid));
      ended.forEach((job) => {
        void this.finish(job, { kind: 'refused', outcome: 'off', code: 'off' });
      });
    }
    this.running.forEach((job) => {
      if (job.rid === rid) job.abort.abort(new Error('the file was deleted'));
    });
  }

  /**
   * R12: a name the cloud takes as it is, a returned file's name, without spaces at either end, and of the record's
   * extension in any case, holding no hidden mark (`hiddenMark`), replaces the record's name alone; any other is
   * `invalid`.
   */
  private rename(record: ArtifactRecord, name: string, answer: (body: Readonly<Record<string, unknown>>) => void) {
    const ok =
      cleanName(name) === name &&
      fileNameProblem(name, { returned: true }) === undefined &&
      name === name.trim() &&
      !Array.from(name).some(hiddenMark) &&
      extensionOf(name) === extensionOf(record.name);
    if (!ok) {
      this.managed('rename', record.size, 'invalid');
      answer({ why: 'invalid' });
      return;
    }
    this.keep({ ...record, name });
    this.managed('rename', record.size, 'renamed');
    answer({ form: 'rename', name });
  }

  /**
   * A record's list state (files-tab-redesign R4, Q8): `stored` while its online copy is the cloud's, whether or not the
   * daemon still holds its bytes (a stored copy is a real file while it is readable: for 7 days, cloud-connect-artifacts R17);
   * `server` while the daemon holds them; `gone` once it holds them no longer. A file the daemon no longer holds never
   * comes back under its id, so `gone` is remembered and not asked again.
   */
  private async state(record: ArtifactRecord): Promise<'stored' | 'server' | 'gone'> {
    if (record.outcome === 'stored') return 'stored';
    if (this.lost.has(record.fileId)) return 'gone';
    if (await this.deps.held(record.fileId)) return 'server';
    this.lost.add(record.fileId);
    return 'gone';
  }

  /** One page, newest first, of at most 100 entries and 60 KB. */
  private async page(
    records: readonly ArtifactRecord[],
    page: number,
  ): Promise<{ readonly entries: unknown[]; readonly more: boolean }> {
    const newest = [...records].reverse();
    const slice = newest.slice(page * LIST_ENTRIES, (page + 1) * LIST_ENTRIES);
    const states = await Promise.all(slice.map((each) => this.state(each)));
    const entries = slice.map((each, index) => ({
      rid: each.rid,
      stored: each.stored,
      name: each.name,
      type: each.type,
      size: each.size,
      sha256: each.sha256,
      channel: each.channel,
      at: each.at,
      state: states[index],
    }));
    const fits = (count: number): boolean =>
      Buffer.byteLength(
        JSON.stringify({ k: 'file_info', id: LARGEST_ID, form: 'list', entries: entries.slice(0, count), more: true }),
        'utf8',
      ) <= FILE_INFO_BYTES;
    const count = entries.reduce((kept, _each, index) => (fits(index + 1) ? index + 1 : kept), 0);
    return { entries: entries.slice(0, count), more: newest.length > page * LIST_ENTRIES + count };
  }

  /** R31: a copy of a record's file under a new id, with the same limits; `busy` past 6 a minute or 20 waiting. */
  private async reupload(
    sid: string,
    record: ArtifactRecord,
    answer: (body: Readonly<Record<string, unknown>>) => void,
  ): Promise<void> {
    if (!this.on) {
      answer({ why: 'off' });
      return;
    }
    const now = this.deps.clock.now();
    const recent = (this.asked.get(sid) ?? []).filter((at) => at > now - MS_PER_MINUTE);
    if (recent.length >= COPIES_PER_MINUTE || this.copies.length >= COPIES_WAITING) {
      answer({ why: 'busy' });
      return;
    }
    this.asked.set(sid, [...recent, now]);
    const attributed = uploadWho(record.user, this.deps.grants());
    if (attributed.who === null) {
      answer({ why: 'unknown' });
      return;
    }
    const abort = new AbortController();
    const held = await this.holds(record, abort.signal);
    if (!held) {
      answer({ why: 'gone' });
      return;
    }
    this.queue({
      rid: record.rid,
      reply: record.rid,
      copy: true,
      ask: {
        id: this.newId(),
        size: record.size,
        sha256: record.sha256,
        name: record.name,
        type: record.type,
        channel: record.channel,
        who: attributed.who,
      },
      fileId: record.fileId,
      user: attributed.user,
      abort,
      answer,
    });
  }

  /** Whether the daemon still holds the record's bytes, and their SHA-256 is the record's (R31). */
  private async holds(record: ArtifactRecord, signal: AbortSignal): Promise<boolean> {
    const hash = createHash('sha256');
    try {
      const iterator = this.deps.read(record.fileId, signal)[Symbol.asyncIterator]();
      const take = async (): Promise<void> => {
        const next = await iterator.next();
        if (next.done === true) return;
        hash.update(next.value);
        await take();
      };
      await take();
    } catch (error) {
      if (error instanceof FileGone) return false;
      throw error;
    }
    return hash.digest('hex') === record.sha256;
  }
}

/** Why a `PUT` was abandoned: its bound, its 60 s without progress, or its job's end, each aborted with its own words. */
function abandoned(signal: AbortSignal): string {
  return signal.reason instanceof Error ? signal.reason.message : 'abandoned';
}

function refusal(code: Extract<UploadAnswer, { kind: 'refused' }>['code']): JobEnd {
  if (code === 'invalid' || code === 'conflict' || code === 'not_allowed')
    return { kind: 'refused', outcome: code === 'not_allowed' ? 'not_allowed' : 'failed', code: 'failed' };
  return { kind: 'refused', outcome: code, code };
}

async function* oneChunk(bytes: Buffer): AsyncIterable<Uint8Array> {
  yield await Promise.resolve(bytes);
}
