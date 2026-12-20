// A picture an application's team returned, sent to the website over the encrypted session (docs/plans/archive/applications.md,
// Version 1.1, R92 to R97): the tab's request, the host's answers, and the host's handling of them. Nothing is written
// to the cloud: the pieces are the session's frames, which the relay delivers and keeps none of.
//
// The request and its answers are forms of Cloud Connect 4's two kinds, `file_req` and `file_info` (relay-frames.ts),
// because the host's direction has no room for a kind of its own: its kinds add up to 11.98 of R41's 12 frames a second
// (R92). The tab asks `{k, id, form: 'read', app, sha256}`, or ends its read with `{k, id, form: 'read', cancel: true}`.
// The host answers `{k, id, form: 'read', size, parts}` at once, then the file in `parts` pieces in order,
// `{k, id, form: 'part', seq, data}`, `data` the standard base64 (RFC 4648 §4, padded) of 45,000 bytes, the last piece of
// 1 to 45,000; or it refuses with `file_info`'s own `{k, id, why}`: `off`, `unknown`, `gone`, `too_large`, `busy` or
// `failed`. The tab checks the whole against the size the head named and the sha256 it asked by.
//
// Only a file the relay itself sent this owner on the application's own channel `app-<slug>` is read (R93): the relay
// notes each message's returned files as it relays them, and a request names one by its sha256. A file of any size is
// read (R94 as amended 2026-12-07, the owner: "it should not have any such limit"): the host has at most one read open
// a session, fetches its file from the daemon into a file of the spool (spool.ts), checked whole as it arrives, and
// sends it from there a piece at a time, so the daemon holds one piece in memory however large the file; the spooled
// file is removed at the last piece, a cancel, a refusal, the session's end and 120 s without a piece leaving. The one
// refusal a size can meet is the host's own disk, too full to hold the file: `failed`, logged `disk-full`. A piece
// leaves only after every other frame of the session, at `file_info`'s rate (channel-relay.ts). Each read is logged
// with its size and outcome, never its name.
//
// A thumbnail read (Version 1.7, R124; the website's plan files-tab-redesign R29) is a host record's read with `thumb:
// true`, asked only of a host whose `switches` frame says `thumbs`: the record's file, of any size, is fetched from the
// daemon into the spool and checked whole, the daemon's thumbnail maker (thumbnail.ts) makes a JPEG of it streamed
// from there, the spooled file is removed, and that JPEG is the read's bytes,
// its head and pieces exactly a file's. Made thumbnails are kept in memory by the file's sha256 and declared type (the
// maker proves the type by the bytes' signature, so the same bytes declared otherwise are another make), the newest
// 200. One make a sha256 and type runs at a time, whoever asks: a read of a file whose thumbnail is being made waits on
// that make, and a thumbnail made for a read that was cancelled or whose session ended is kept all the same. At most
// two makes run at once across the daemon (debt D351): a session that asks and cancels on different files cannot hold
// more, each make holding its file on the disk and a container. A make past those two waits its turn, at most 60 s,
// then is refused `busy` and logged.

import { createHash } from 'node:crypto';

import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import type { Schedule } from '../refusal-log/index.js';
import { appChannel } from './app-requests.js';
import type { Role } from './channel-content.js';
import type { Spool, SpoolFile } from './spool.js';
import type { ThumbnailMaker } from './thumbnail.js';

/** The bytes one piece's `data` carries (R92): its base64 is 60,000 characters, inside `file_info`'s 61,440 bytes. */
export const READ_PART_BYTES = 45_000;
/** How long the daemon's file route may take to give the whole file (R96): this, and a second a whole megabyte. */
export const READ_CALL_MS = 30_000;
/** The slowest the daemon's file route is taken to give a file over loopback: 1 MB a second. */
const CALL_BYTES_PER_SECOND = 1_000_000;
const MS_PER_SECOND = 1_000;
/** How long a read waits for its next piece to leave before it is dropped (R96): twice the budget's minute. */
export const READ_IDLE_MS = 120_000;
/** The most returned files remembered for one channel, the newest kept (R93). */
export const NOTED_MAX = 256;
/** The most thumbnails kept in memory, by their file's sha256, the oldest out first (R124): at most 20 MB. */
export const THUMBS_KEPT = 200;
/** The most thumbnail makes running at once across the daemon, each its spooled file and a container (D351). */
export const THUMB_MAKES_MAX = 2;
/**
 * How long a make waits for its turn before it is refused `busy` (D351). A make of a small file takes at most the
 * file's 30 s and two 10 s containers, so the first make queued behind two small ones that each run to their bounds
 * still has its turn; a make's bounds grow with its file (readCallMs, thumbnailTimeoutMs), so one queued behind a large
 * file's make may wait the whole 60 s and is refused `busy`, which the Files tab shows as a type tile.
 */
export const THUMB_WAIT_MS = 60_000;
/** A request's `id`: an integer from 0 to 2^31 − 1, as every `file_req`'s. */
const ID_MAX = 2_147_483_647;

/**
 * An application's slug (R54). Matches `"image-generation"`; rejects `"Bad"`.
 * https://regex101.com/?regex=%5E%5Ba-z%5D%5Ba-z0-9-%5D%7B0%2C27%7D%24&testString=image-generation
 */
const APP_SLUG = /^[a-z][a-z0-9-]{0,27}$/;
/**
 * A sha256 in lower-case hex. Matches 64 `"a"`s; rejects 63 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=aaaa
 */
const SHA256 = /^[0-9a-f]{64}$/;
/** The hex digits of a sha256, which begin a thumbnail's key. */
const SHA256_HEX = 64;
/**
 * A returned file's id as the daemon gives it (`src/daemon/files`): 32 lower-case hex characters. Matches 32 `"0"`s;
 * rejects 31 and `"../x"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const FILE_ID = /^[0-9a-f]{32}$/;
/**
 * Standard base64, padded (RFC 4648 §4). Matches `"iVBO"` and `"AA=="`; rejects `"A-_B"`.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9%2B%2F%5D*%3D%7B0%2C2%7D%24&testString=AA%3D%3D
 */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Base64 is written in groups of four characters. */
const BASE64_GROUP = 4;

/** A `file_req` of the form `read` (R92), read and checked: the request, or the cancel of the one of that id. */
export type FileRead =
  | { readonly id: number; readonly form: 'read'; readonly app: string; readonly sha256: string }
  | { readonly id: number; readonly form: 'read'; readonly rid: string }
  | { readonly id: number; readonly form: 'read'; readonly rid: string; readonly thumb: true }
  | { readonly id: number; readonly form: 'read'; readonly cancel: true };

/** What a read of a host record (R121) is logged under in place of an application's slug. */
const FILES_READ = 'files';

type Fields = Readonly<Record<string, unknown>>;

function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

function whole(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high;
}

/**
 * A host record's read (Version 1.6, R121: `rid`, 32 hex, as a `reupload`'s) or its thumbnail's (Version 1.7, R124:
 * `rid` and `thumb`, which is true or the request is not of this form); undefined for any other keys or values, and
 * for a request that names no record.
 */
function readRecordRead(value: Fields, id: number): FileRead | undefined {
  const { rid, thumb } = value;
  if (typeof rid !== 'string' || !FILE_ID.test(rid)) return undefined;
  if (keysAre(value, ['k', 'id', 'form', 'rid'])) return { id, form: 'read', rid };
  return keysAre(value, ['k', 'id', 'form', 'rid', 'thumb']) && thumb === true
    ? { id, form: 'read', rid, thumb }
    : undefined;
}

/** A `file_req` whose `form` is `read`, of its exact form (R92), `k` included; undefined for any other key or value. */
export function readFileRead(value: Fields): FileRead | undefined {
  const { id, form, app, sha256, cancel } = value;
  if (form !== 'read' || !whole(id, 0, ID_MAX)) return undefined;
  if (keysAre(value, ['k', 'id', 'form', 'cancel'])) return cancel === true ? { id, form, cancel } : undefined;
  if ('rid' in value) return readRecordRead(value, id);
  if (!keysAre(value, ['k', 'id', 'form', 'app', 'sha256'])) return undefined;
  if (typeof app !== 'string' || !APP_SLUG.test(app)) return undefined;
  return typeof sha256 === 'string' && SHA256.test(sha256) ? { id, form, app, sha256 } : undefined;
}

/** How many pieces a file of `size` bytes is sent in (R92). */
export function partsOf(size: number): number {
  return Math.ceil(size / READ_PART_BYTES);
}

/** The bound on the daemon's giving a file of `size` bytes (R96): 30 s, and a second for each whole megabyte. */
export function readCallMs(size: number): number {
  return READ_CALL_MS + Math.floor(size / CALL_BYTES_PER_SECOND) * MS_PER_SECOND;
}

/** Whether `value` is canonical padded base64 of 1 to 45,000 bytes. */
function dataOk(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length % BASE64_GROUP !== 0 || !BASE64.test(value))
    return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length >= 1 && bytes.length <= READ_PART_BYTES && bytes.toString('base64') === value;
}

/**
 * Whether a `file_info` body whose `form` is `read` or `part`, `k` included, is of its exact form (R92): the head's
 * `size` a whole number from 1 and its `parts` the count that size makes, a piece's `seq` a whole number from 0.
 */
export function readInfoOk(body: Fields): boolean {
  if (!whole(body['id'], 0, ID_MAX)) return false;
  if (body['form'] === 'read') {
    const { size, parts } = body;
    return (
      keysAre(body, ['k', 'id', 'form', 'size', 'parts']) &&
      whole(size, 1, Number.MAX_SAFE_INTEGER) &&
      parts === partsOf(size)
    );
  }
  return (
    body['form'] === 'part' &&
    keysAre(body, ['k', 'id', 'form', 'seq', 'data']) &&
    whole(body['seq'], 0, Number.MAX_SAFE_INTEGER) &&
    dataOk(body['data'])
  );
}

/** The switches that decide whether the website may see a returned picture (Version 1.3, R105), read at a request. */
export interface ViewSwitches {
  /** Whether file storage is on now (the web plan cloud-connect-artifacts R3's five conditions). */
  readonly filesOn: boolean;
  /** Whether the machine's applications switch is on (`asha --cloud apps`, R64). */
  readonly appsOn: boolean;
  /** The channels mode now. */
  readonly mode: 'on' | 'watch' | 'off';
}

/**
 * Whether an owner's `app_res` states `files.view` and the host answers a read (Version 1.3, R105): the channels on or
 * watched, and either the applications switch or file storage on. The read stores nothing in the cloud (R97), so file
 * storage alone never decides it: the owner's "through the encrypted session, nothing in the cloud", and the 2026-12-05
 * bug, where a picture never reached the website with file storage off.
 */
export function viewAllowed(switches: ViewSwitches): boolean {
  return switches.mode !== 'off' && (switches.appsOn || switches.filesOn);
}

/** What the reads ask of the daemon over loopback (channel-control.ts's LoopbackControl). */
export interface ReadsControl {
  /**
   * `GET /v1/channel/files/<id>`, the whole call within `boundMs` and never read far past `maxBytes`: its body as it
   * arrives, or that the daemon holds no such file now (`gone`), or its refusal's status.
   */
  file(
    id: string,
    maxBytes: number,
    boundMs: number,
  ): Promise<
    | { readonly ok: true; readonly body: AsyncIterable<Uint8Array> }
    | { readonly ok: false; readonly gone: boolean; readonly status: number }
  >;
}

export interface AppReadsDeps {
  readonly logger: Logger;
  readonly schedule: Schedule;
  readonly control: ReadsControl;
  /** Where a read's file is held while its pieces leave (spool.ts). */
  readonly spool: Spool;
  /** Whether `channel` is the channel of a `ready` application now (R78's check, channel-relay.ts). */
  readonly appChannel: (channel: string) => Promise<boolean>;
}

/** The session asking, as the relay knows it at this request. */
export interface Reader {
  readonly sid: string;
  readonly cal: string;
  readonly role: Role;
  /** Whether `files.view` is stated now (R94, `viewAllowed`), read at this request. */
  readonly allowed: boolean;
  /** Whether this session is sent the messages of a conversation whose user is `user` (the relay's own rule, R37). */
  readonly sees: (user: string) => boolean;
  /**
   * The host's record of `rid` this session may see (R121: the Files tab's read, of any channel's returned file), or
   * undefined; where the daemon keeps no record, none is found. `type` is the record's declared type.
   */
  readonly record?: (rid: string) => Promise<Found | undefined>;
  /** The daemon's thumbnail maker, for a thumbnail read (R124); where the daemon makes none, such a read is `off`. */
  readonly thumbnail?: ThumbnailMaker;
}

/** Why a read is refused (R95): `file_info`'s own words for a request it does not answer. */
export type ReadRefusal = 'off' | 'unknown' | 'gone' | 'too_large' | 'busy' | 'failed';

/** What a request is told: the head or a refusal, a `file_info`'s fields but `k`. */
type Answer = (body: Fields) => void;

/** A returned file as the relay noted it. */
export interface Noted {
  readonly id: string;
  readonly size: number;
  /** The user of the message's conversation; null for a message outside one. */
  readonly user: string | null;
}

/** A file a read names: as noted, with its sha256 and, for a host record, its declared type. */
type Found = Noted & { readonly sha256: string; readonly type?: string };

/** A read that is not a cancel. */
type Asked = Exclude<FileRead, { readonly cancel: true }>;

/** The file the daemon gave, checked whole, or why not: `error` is what to log, absent for a file gone. */
type Fetched<T> =
  | { readonly ok: true; readonly bytes: T }
  | { readonly ok: false; readonly why: 'gone' | 'failed'; readonly error?: Error; readonly outcome?: string };

/** Where a read's pieces come from: the spooled file of a file's read, or a thumbnail in memory. */
interface Source {
  read(at: number, length: number): Buffer;
  discard(): void;
}

/** What a file the daemon gave that is not the size or the sha256 its record named is logged with. */
function mismatch(): Error {
  return new Error('the file the daemon gave is not the size or the sha256 its message named');
}

/** A thumbnail, in memory, as a read's source. */
function inMemory(bytes: Buffer): Source {
  return { read: (at, length) => bytes.subarray(at, at + length), discard: () => undefined };
}

/** A thumbnail make's outcome, shared by every read that waited on it (R124). */
type Made =
  | { readonly kind: 'made'; readonly jpeg: Buffer }
  | { readonly kind: 'refused'; readonly why: 'gone' | 'failed' | 'busy'; readonly outcome?: string };

/** A made thumbnail's key: the file's sha256 (64 hex, first) and its declared type, one make each (D351). */
function thumbKey(found: Found): string {
  return `${found.sha256} ${found.type ?? ''}`;
}

/** One session's open read: what it was asked, and the file while it is held. */
class OpenRead {
  /** The file's size, once its message's record is found; 0 before. */
  size = 0;
  /** The file, once the daemon gave it; undefined while it is asked for. */
  source: Source | undefined;
  /** The next piece to leave. */
  seq = 0;
  private cancelIdle: () => void = () => undefined;

  constructor(
    readonly id: number,
    readonly app: string,
    readonly cal: string,
    readonly answer: Answer,
    /** A thumbnail read (R124): logged with `thumb: true`. */
    readonly thumb: boolean,
  ) {}

  /** The file's size, from its message's record. */
  sized(size: number): void {
    this.size = size;
  }

  /** The file, as the daemon gave it. */
  loaded(source: Source): void {
    this.source = source;
  }

  /** A piece left: whether another is still to go. */
  advance(): boolean {
    this.seq += 1;
    return this.seq < partsOf(this.size);
  }

  /** The wait for the next piece begun again, `cancel` its undoing. */
  waiting(cancel: () => void): void {
    this.cancelIdle();
    this.cancelIdle = cancel;
  }

  /** The file freed and the wait ended. */
  free(): void {
    this.cancelIdle();
    this.cancelIdle = () => undefined;
    const source = this.source;
    this.source = undefined;
    source?.discard();
  }
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The host's reads (R92 to R97): one open read a session, at most its one file held. Never rejects: a failure of the
 * daemon's answer is logged and answered `failed`.
 */
export class AppReads {
  /** Each channel's returned files by sha256, the newest last (R93). */
  private readonly noted = new Map<string, Map<string, Noted>>();
  private readonly sessions = new Map<string, OpenRead>();
  /** The thumbnails made, by their file's sha256 and declared type ({@link thumbKey}), the oldest first (R124). */
  private readonly thumbs = new Map<string, Buffer>();
  /** The thumbnail makes in flight, by {@link thumbKey}: tied to no session, gone once each settles (R124). */
  private readonly making = new Map<string, Promise<Made>>();
  /** The makes running now, at most {@link THUMB_MAKES_MAX}. */
  private running = 0;
  /** The makes waiting their turn, the oldest first: each is called with its turn. */
  private readonly turns: (() => void)[] = [];

  constructor(private readonly deps: AppReadsDeps) {}

  /** The bytes held now, in the spool or in memory, across every session: what a test reads to see a file freed. */
  held(): number {
    return [...this.sessions.values()].reduce((sum, each) => sum + (each.source === undefined ? 0 : each.size), 0);
  }

  /**
   * A message the relay is relaying on `channel`, live or as history, with the files its agent returned (R93): each is
   * remembered by its sha256, the newest 256 a channel. A file of another form is not remembered, so never read.
   */
  note(channel: string, files: unknown, user: string | null): void {
    if (!Array.isArray(files)) return;
    const known = this.noted.get(channel) ?? new Map<string, Noted>();
    this.noted.set(channel, known);
    files.forEach((each: unknown) => {
      if (!isRecord(each)) return;
      const { id, size, sha256 } = each;
      if (typeof id !== 'string' || !FILE_ID.test(id) || typeof sha256 !== 'string' || !SHA256.test(sha256)) return;
      if (!whole(size, 0, Number.MAX_SAFE_INTEGER)) return;
      // Deleted first, so that a file noted again is the newest.
      known.delete(sha256);
      known.set(sha256, { id, size, user });
    });
    [...known.keys()].slice(0, Math.max(0, known.size - NOTED_MAX)).forEach((sha256) => known.delete(sha256));
  }

  /**
   * A deleted file forgotten (docs/plans/archive/files-delete-rename.md R11): every noted entry of these file ids, on any
   * channel, so no read finds it by its sha256; and the thumbnails kept of these sha256s, which no listed record still
   * has, so none is served again.
   */
  forget(ids: readonly string[], sha256s: readonly string[]): void {
    const gone = new Set(ids);
    this.noted.forEach((known) => {
      [...known].filter(([, each]) => gone.has(each.id)).forEach(([sha256]) => known.delete(sha256));
    });
    const deleted = new Set(sha256s);
    [...this.thumbs.keys()]
      .filter((key) => deleted.has(key.slice(0, SHA256_HEX)))
      .forEach((key) => this.thumbs.delete(key));
  }

  /** Whether the session has a read open: the relay keeps coming back for its pieces while it has. */
  open(sid: string): boolean {
    return this.sessions.has(sid);
  }

  /**
   * The next piece of the session's read as a `file_info`'s fields but `k`, or undefined while there is none. A piece
   * the spool cannot give ends the read `failed`, logged.
   */
  next(sid: string): Fields | undefined {
    const open = this.sessions.get(sid);
    if (open?.source === undefined) return undefined;
    let data: Buffer;
    try {
      data = open.source.read(open.seq * READ_PART_BYTES, READ_PART_BYTES);
    } catch (error) {
      this.deps.logger.error('cloud.app_read_failed', { app: open.app, step: 'piece', error });
      this.refuse(sid, open, 'failed');
      return undefined;
    }
    return { id: open.id, form: 'part', seq: open.seq, data: data.toString('base64') };
  }

  /** The piece `next` gave has left: the one after it is next, and the last one ends the read and frees its file. */
  sent(sid: string): void {
    const open = this.sessions.get(sid);
    if (open?.source === undefined) return;
    if (open.advance()) this.idle(sid, open);
    else this.drop(sid, open, 'ok');
  }

  /** The session ended: its read, if any, freed. */
  closed(sid: string): void {
    const open = this.sessions.get(sid);
    if (open !== undefined) this.drop(sid, open, 'session-ended');
  }

  /**
   * One `file_req` of the form `read` (R94, R95). `answer` is told the head or a refusal; `wake` is called once the
   * file's pieces are ready to leave.
   */
  async request(reader: Reader, read: FileRead, answer: Answer, wake: () => void): Promise<void> {
    const held = this.sessions.get(reader.sid);
    if ('cancel' in read) {
      if (held?.id === read.id) this.drop(reader.sid, held, 'cancelled');
      return;
    }
    const label = 'rid' in read ? FILES_READ : read.app;
    const thumb = 'thumb' in read;
    const refuse = (why: ReadRefusal): void => {
      this.log(reader.cal, label, 0, why, thumb);
      answer({ id: read.id, why });
    };
    if (reader.role !== 'owner' || !reader.allowed) {
      refuse('off');
      return;
    }
    if (held !== undefined) {
      refuse('busy');
      return;
    }
    const open = new OpenRead(read.id, label, reader.cal, answer, thumb);
    // Held from here, before the first wait, so that a second request of the session is `busy`.
    this.sessions.set(reader.sid, open);
    try {
      await this.begin(reader, read, open, wake);
    } catch (error) {
      this.deps.logger.error('cloud.app_read_failed', { app: label, error });
      this.refuse(reader.sid, open, 'failed');
    }
  }

  /** The request's checks in R95's order, the head, then the file from the daemon, checked whole. */
  private async begin(reader: Reader, read: Asked, open: OpenRead, wake: () => void): Promise<void> {
    const found = await this.found(reader, read);
    if (this.sessions.get(reader.sid) !== open) return;
    if (found === undefined || (found.user !== null && found.user !== '' && !reader.sees(found.user))) {
      this.refuse(reader.sid, open, 'unknown');
      return;
    }
    open.sized(found.size);
    if ('thumb' in read) {
      await this.thumbnail(reader, found, open, wake);
      return;
    }
    if (found.size < 1) {
      this.refuse(reader.sid, open, 'failed');
      return;
    }
    open.answer({ id: read.id, form: 'read', size: found.size, parts: partsOf(found.size) });
    this.idle(reader.sid, open);
    const source = await this.load(reader.sid, open, found);
    if (source === undefined) return;
    open.loaded(source);
    wake();
  }

  /**
   * A thumbnail read (R124): a kept thumbnail of the file's sha256, or one the maker makes of the file the daemon
   * gives, of any size; then its head, and its pieces as a file's. No maker is `off`; none made is `failed`.
   */
  private async thumbnail(reader: Reader, found: Found, open: OpenRead, wake: () => void): Promise<void> {
    const make = reader.thumbnail;
    if (make === undefined) {
      this.refuse(reader.sid, open, 'off');
      return;
    }
    if (found.size < 1) {
      this.refuse(reader.sid, open, 'failed');
      return;
    }
    let jpeg = this.thumbs.get(thumbKey(found));
    if (jpeg === undefined) {
      const made = await this.made(found, make);
      if (this.sessions.get(reader.sid) !== open) return;
      if (made.kind !== 'made') {
        this.refuse(reader.sid, open, made.why, made.outcome);
        return;
      }
      jpeg = made.jpeg;
    }
    open.sized(jpeg.length);
    open.answer({ id: open.id, form: 'read', size: jpeg.length, parts: partsOf(jpeg.length) });
    this.idle(reader.sid, open);
    open.loaded(inMemory(jpeg));
    wake();
  }

  /**
   * The make in flight of the file's sha256 and type, or one begun: every read of that file waits on the one make
   * (R124). A make begun waits its turn among the daemon's {@link THUMB_MAKES_MAX}.
   */
  private made(found: Found, make: ThumbnailMaker): Promise<Made> {
    const key = thumbKey(found);
    const inFlight = this.making.get(key);
    if (inFlight !== undefined) return inFlight;
    const making = this.inTurn(found, make);
    this.making.set(key, making);
    const settled = (): void => {
      if (this.making.get(key) === making) this.making.delete(key);
    };
    void making.then(settled);
    return making;
  }

  /** The make once its turn comes, its turn then handed on; refused `busy`, and logged, past {@link THUMB_WAIT_MS}. */
  private async inTurn(found: Found, make: ThumbnailMaker): Promise<Made> {
    if (!(await this.turn())) {
      this.deps.logger.warn('cloud.thumbnail_wait_timeout', {
        id: found.id,
        waitedMs: THUMB_WAIT_MS,
        making: this.running,
      });
      return { kind: 'refused', why: 'busy' };
    }
    try {
      return await this.makeOnce(found, make);
    } finally {
      const next = this.turns.shift();
      if (next === undefined) this.running -= 1;
      else next();
    }
  }

  /** A turn to make: at once while fewer than {@link THUMB_MAKES_MAX} run, else when one ends; false past the wait. */
  private turn(): Promise<boolean> {
    if (this.running < THUMB_MAKES_MAX) {
      this.running += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      // A turn handed on keeps `running` as it is: the make that ended gives its place to this one.
      const given = (): void => {
        cancel();
        resolve(true);
      };
      const cancel = this.deps.schedule(() => {
        const at = this.turns.indexOf(given);
        // `given` clears this timer before it runs, so a wait timed out is always still queued; were it not, splicing
        // at −1 would drop the last waiter unresolved.
        if (at < 0) throw new Error('a thumbnail wait timed out after its turn was given');
        this.turns.splice(at, 1);
        resolve(false);
      }, THUMB_WAIT_MS);
      this.turns.push(given);
    });
  }

  /**
   * One make: the file from the daemon into the spool, then its thumbnail made streamed from there, the spooled file
   * removed, and the thumbnail kept before any read is answered so that one whose read ended meanwhile is not made
   * again. Never rejects: a failure is logged here once, for every read that waited; the host's disk with too little
   * free for the file is `failed`, its outcome `disk-full`.
   */
  private async makeOnce(found: Found, make: ThumbnailMaker): Promise<Made> {
    try {
      const source = await this.spooledFromDaemon(found);
      if (!source.ok) {
        if (source.error !== undefined)
          this.deps.logger.error('cloud.app_read_failed', { app: FILES_READ, error: source.error });
        return {
          kind: 'refused',
          why: source.why,
          ...(source.outcome === undefined ? {} : { outcome: source.outcome }),
        };
      }
      const spooled = source.bytes;
      const made = await make({
        id: found.id,
        type: found.type ?? '',
        size: found.size,
        open: () => spooled.stream(),
      }).finally(() => {
        spooled.discard();
      });
      // The maker logged why it made none (`cloud.thumbnail_none`).
      if (made.kind !== 'made') return { kind: 'refused', why: 'failed' };
      this.keep(thumbKey(found), made.jpeg);
      return { kind: 'made', jpeg: made.jpeg };
    } catch (error) {
      this.deps.logger.error('cloud.app_read_failed', { app: FILES_READ, error });
      return { kind: 'refused', why: 'failed' };
    }
  }

  /** A thumbnail kept by its {@link thumbKey}, the oldest dropped past 200 (R124). */
  private keep(key: string, jpeg: Buffer): void {
    this.thumbs.delete(key);
    this.thumbs.set(key, jpeg);
    [...this.thumbs.keys()].slice(0, Math.max(0, this.thumbs.size - THUMBS_KEPT)).forEach((each) => {
      this.thumbs.delete(each);
    });
  }

  /**
   * The file from the daemon into the spool, checked whole against its record's size and sha256 as it arrives; undefined
   * once the read is refused, or when it ended while the daemon was asked (its spooled file then removed).
   */
  private async load(sid: string, open: OpenRead, found: Found): Promise<Source | undefined> {
    const got = await this.spooledFromDaemon(found);
    if (this.sessions.get(sid) !== open) {
      if (got.ok) got.bytes.discard();
      return undefined;
    }
    if (!got.ok) {
      if (got.error !== undefined) this.deps.logger.error('cloud.app_read_failed', { app: open.app, error: got.error });
      this.refuse(sid, open, got.why, got.outcome);
      return undefined;
    }
    return got.bytes;
  }

  /**
   * The file from the daemon, written to a file of the spool as it arrives, its size and sha256 checked against its
   * record's. Its one network call is `control.file`'s (`LoopbackControl.file`, on the network-site list), bounded at
   * {@link readCallMs} of its size. The host's disk with too little free for it is `failed`, logged `disk-full`.
   */
  private async spooledFromDaemon(found: Found): Promise<Fetched<SpoolFile>> {
    const made = this.deps.spool.create(found.size);
    if (!made.ok) return { ok: false, why: 'failed', outcome: 'disk-full' };
    const { file } = made;
    try {
      const got = await this.deps.control.file(found.id, found.size, readCallMs(found.size));
      if (!got.ok) {
        file.discard();
        return got.gone
          ? { ok: false, why: 'gone' }
          : { ok: false, why: 'failed', error: new Error(`the daemon's file route answered ${String(got.status)}`) };
      }
      const hash = createHash('sha256');
      for await (const chunk of got.body) {
        if (file.written + chunk.length > found.size) break;
        file.append(chunk);
        hash.update(chunk);
      }
      if (file.written === found.size && hash.digest('hex') === found.sha256) return { ok: true, bytes: file };
      file.discard();
      return { ok: false, why: 'failed', error: mismatch() };
    } catch (error) {
      file.discard();
      throw error;
    }
  }

  /**
   * The file a read names: of an application's read, one its ready channel returned (R93); of a host record's (R121),
   * the record the session may see. Its user is checked by the caller.
   */
  private async found(reader: Reader, read: Asked): Promise<Found | undefined> {
    if ('rid' in read) return reader.record?.(read.rid);
    const channel = appChannel(read.app);
    if (!(await this.deps.appChannel(channel))) return undefined;
    const noted = this.noted.get(channel)?.get(read.sha256);
    return noted === undefined ? undefined : { ...noted, sha256: read.sha256 };
  }

  /** The 120 s a read may go without a piece leaving, begun again (R96). */
  private idle(sid: string, open: OpenRead): void {
    open.waiting(
      this.deps.schedule(() => {
        if (this.sessions.get(sid) === open) this.refuse(sid, open, 'failed', 'stalled');
      }, READ_IDLE_MS),
    );
  }

  /** A refusal of the session's open read: its file freed, logged, answered. */
  private refuse(sid: string, open: OpenRead, why: ReadRefusal, outcome: string = why): void {
    if (this.sessions.get(sid) !== open) return;
    this.drop(sid, open, outcome);
    open.answer({ id: open.id, why });
  }

  /** The open read freed and logged with `outcome`. */
  private drop(sid: string, open: OpenRead, outcome: string): void {
    open.free();
    this.sessions.delete(sid);
    this.log(open.cal, open.app, open.size, outcome, open.thumb);
  }

  /**
   * One read's record: its caller, application, size and outcome, never the file's name (R97); a thumbnail read's
   * with `thumb: true` (R124), its size the thumbnail's once made.
   */
  private log(cal: string, app: string, size: number, outcome: string, thumb: boolean): void {
    this.deps.logger.info('cloud.app_read', { cal, app, size, outcome, ...(thumb ? { thumb: true } : {}) });
  }
}
