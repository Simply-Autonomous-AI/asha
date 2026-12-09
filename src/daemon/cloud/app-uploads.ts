// An application's one image, uploaded from the website over the encrypted session (docs/plans/applications.md,
// "Uploads from the website", R80, R81): the tab's `up_part` frames, read here with their exact keys, and the host's
// handling of them. A part is `{k, uid, seq, data}`, `data` the standard base64 (RFC 4648 §4, `+` and `/`, padded with
// `=`) of 1 to 80,000 bytes; the first (`seq` 0) also carries `app`, `name`, `size` and `sha256`; and `{k, uid, cancel:
// true}` ends an upload. The answer is an `app_res` (app-requests.ts): `{k, rid, ok: true, upload, name}`, `rid` the
// `uid`, or a refusal.
//
// An image of any size is taken (R81 as amended 2026-12-07, the owner: "it should not have any such limit"). The host
// has at most one upload open a session and writes its parts to a file of the spool (spool.ts) as they arrive, its
// sha256 taken as they do, so the daemon holds no more than one part in memory however large the image; the file is
// removed on a cancel, a refusal, the session's end, 30 s without a part, and once the daemon has it. The one refusal a
// size can meet is the host's own disk: a file that would leave it under the spool's headroom is not begun, and the
// answer says how much is free and how much the image needs. On the last part it checks the whole file's sha256, then
// makes the channel's space and posts the file through the daemon's own upload route over loopback, as the session's
// user, streamed from the spool: the space within 30 s and the file within 30 s and a second a megabyte. Nothing is
// written to the cloud. Each upload is logged with its size and outcome, and a refusal's detail (the host's own words),
// never its name or any text of the user's; a later part of no open upload is logged `cloud.app_upload_dropped`.

import { createHash, type Hash } from 'node:crypto';

import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import type { Schedule } from '../refusal-log/index.js';
import { appChannel, type AppAnswer, type AppsControl } from './app-requests.js';
import type { Role } from './channel-content.js';
import type { Spool, SpoolFile, SpoolRefusal } from './spool.js';

/** `up_part`'s largest plaintext (R80): 80,000 bytes as base64 is 106,668 characters, with its other fields. */
export const UP_PART_BYTES = 110_000;
/** The most bytes one part's `data` carries (R80). */
export const PART_DATA_MAX = 80_000;
/** How long an upload waits for its next part before it is dropped (R81). */
export const UPLOAD_IDLE_MS = 30_000;
/** How long each of the two daemon calls of the last part may take, the file's post a second more a whole megabyte. */
export const UPLOAD_CALL_MS = 30_000;
/** The slowest the daemon is taken to copy a posted file into the space, over loopback: 1 MB a second. */
const CALL_BYTES_PER_SECOND = 1_000_000;
const MS_PER_SECOND = 1_000;
/** A byte count in gigabytes or megabytes, as a refusal says it. */
const GIGABYTE = 1_000_000_000;
const MEGABYTE = 1_000_000;
/** How long the ready check of the application may take (app-requests' state bound). */
const READY_MS = 3_000;
/** The longest file name (R80). */
const NAME_MAX = 255;
/** The most characters of a refusal's detail (app_res's). */
const DETAIL_MAX = 200;

/**
 * An upload's id (R80): 1 to 32 letters and digits. Matches `"u1"`; rejects `""` and `"u-1"`.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9%5D%7B1%2C32%7D%24&testString=u1
 */
export const UID = /^[A-Za-z0-9]{1,32}$/;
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
/**
 * Standard base64, padded (RFC 4648 §4). Matches `"iVBO"` and `"AA=="`; rejects `"A-_B"` and `"AAA"` (by its length).
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9%2B%2F%5D*%3D%7B0%2C2%7D%24&testString=AA%3D%3D
 */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** The last C0 control character, and the C1 range (DEL through U+009F): none may be in a name. */
const C0_LAST = 0x1f;
const C1_FIRST = 0x7f;
const C1_LAST = 0x9f;
const SLASH = '/'.charCodeAt(0);
const BACKSLASH = '\\'.charCodeAt(0);

/** Whether `name` holds a path separator or a control character, which a file name may not (R80). */
function nameRefused(name: string): boolean {
  // By UTF-16 code unit: every refused character is a single unit.
  return Array.from({ length: name.length }, (_, i) => name.charCodeAt(i)).some(
    (code) => code === SLASH || code === BACKSLASH || code <= C0_LAST || (code >= C1_FIRST && code <= C1_LAST),
  );
}

/** The first part's description of the file. */
export interface UploadHead {
  readonly app: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

/** An `up_part`, read and checked. */
export type UpPart = DataPart | { readonly uid: string; readonly cancel: true };

/** A part carrying bytes; the first also its file's description. */
interface DataPart {
  readonly uid: string;
  readonly seq: number;
  readonly data: Buffer;
  readonly head?: UploadHead;
}

type Fields = Readonly<Record<string, unknown>>;

function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

/** `data`'s bytes when it is canonical padded base64 of 1 to 80,000 bytes; undefined otherwise. */
/** Base64 is written in groups of four characters. */
const BASE64_GROUP = 4;

function dataOf(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length % BASE64_GROUP !== 0 || !BASE64.test(value))
    return undefined;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0 || bytes.length > PART_DATA_MAX || bytes.toString('base64') !== value) return undefined;
  return bytes;
}

function nameOk(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= NAME_MAX && !nameRefused(value);
}

/** The file's description, `app`, `name`, `size` and `sha256`, as a first part carries it; undefined for a bad value. */
export function headOf(value: Fields): UploadHead | undefined {
  const { app, name, size, sha256 } = value;
  if (typeof app !== 'string' || !APP_SLUG.test(app) || !nameOk(name)) return undefined;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return undefined;
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return undefined;
  return { app, name, size, sha256 };
}

/** An `up_part` of its exact form (R80), `k` included; undefined for any other key or a bad value. */
export function readUpPart(value: Fields): UpPart | undefined {
  const { k, uid, seq, cancel } = value;
  if (k !== 'up_part' || typeof uid !== 'string' || !UID.test(uid)) return undefined;
  if (keysAre(value, ['k', 'uid', 'cancel'])) return cancel === true ? { uid, cancel: true } : undefined;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return undefined;
  const data = dataOf(value['data']);
  if (data === undefined) return undefined;
  if (seq > 0) return keysAre(value, ['k', 'uid', 'seq', 'data']) ? { uid, seq, data } : undefined;
  if (!keysAre(value, ['k', 'uid', 'seq', 'data', 'app', 'name', 'size', 'sha256'])) return undefined;
  const head = headOf(value);
  return head === undefined ? undefined : { uid, seq, data, head };
}

/** A PNG's eight-byte signature. */
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
/** A JPEG's start-of-image marker and the first byte of the next marker. */
const JPEG_SIGNATURE = Buffer.from('ffd8ff', 'hex');
/** A WebP file: `RIFF`, its 4-byte length, then `WEBP`. */
const RIFF = { tag: 'RIFF', at: 0 } as const;
const WEBP = { tag: 'WEBP', at: 8 } as const;

function tagAt(bytes: Buffer, mark: { readonly tag: string; readonly at: number }): boolean {
  return bytes.subarray(mark.at, mark.at + mark.tag.length).toString('latin1') === mark.tag;
}

/** Whether `bytes` begin as a PNG, a JPEG or a WebP file does (R81). */
export function isImageStart(bytes: Buffer): boolean {
  return (
    bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
    bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE) ||
    (tagAt(bytes, RIFF) && tagAt(bytes, WEBP))
  );
}

/** What the uploads ask of the daemon over loopback (channel-control.ts's LoopbackControl). */
export interface UploadsControl extends Pick<AppsControl, 'apps'> {
  /** `POST /v1/channel/space {channel}`, read to its `space_ready`; the daemon's refusal as its reason word. */
  space(
    channel: string,
    boundMs: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  /** `POST /v1/channel/files?channel=&user=`, its manifest line then the bytes: the upload's id, or the refusal's reason. */
  upload(
    channel: string,
    user: string,
    file: {
      readonly name: string;
      readonly size: number;
      readonly sha256: string;
      /** The file's bytes from its start, read as they are sent: never held whole. */
      readonly bytes: () => AsyncIterable<Uint8Array>;
    },
    boundMs: number,
  ): Promise<{ readonly ok: true; readonly upload: string } | { readonly ok: false; readonly reason: string }>;
}

export interface AppUploadsDeps {
  readonly logger: Logger;
  readonly schedule: Schedule;
  readonly control: UploadsControl;
  /** Where an upload's parts are written as they arrive (spool.ts). */
  readonly spool: Spool;
}

/** The session sending, as the relay knows it. */
export interface Uploader {
  readonly sid: string;
  readonly cal: string;
  readonly role: Role;
  /** The user Cloud Connect 3 gives the session; undefined while none is stored. */
  readonly user: string | undefined;
  /** Whether the channels mode is `on`, read at this part: an upload starts only while it is (R82's `files.attach`). */
  readonly relayOn: boolean;
}

export type Refusal = Extract<AppAnswer, { readonly ok: false }>;
type Answer = (answer: AppAnswer) => void;

interface Open {
  readonly uid: string;
  readonly head: UploadHead;
  readonly cal: string;
  readonly answer: Answer;
  /** The parts written so far, in order: the spool's file, removed when the upload ends. */
  readonly file: SpoolFile;
  /** The sha256 of the parts so far. */
  readonly hash: Hash;
  received: number;
  next: number;
  /** Set once the last part is in and the daemon is being asked: no part, cancel or idle touches it then. */
  posting: boolean;
  cancelIdle: () => void;
  readonly ready: Promise<Refusal | undefined>;
}

interface SessionUploads {
  open: Open | undefined;
  /** Uploads this session finished and has not yet sent with a `say` (R82). */
  readonly finished: Set<string>;
}

function cut(text: string): string {
  return text.slice(0, DETAIL_MAX);
}

/** The bound on posting a file of `size` bytes to the daemon: 30 s, and a second for each whole megabyte. */
export function uploadCallMs(size: number): number {
  return UPLOAD_CALL_MS + Math.floor(size / CALL_BYTES_PER_SECOND) * MS_PER_SECOND;
}

/**
 * `bytes` as the disk's refusal says them: from a gigabyte in GB to two places (1_234_000_000 is "1.23 GB"), and under
 * it in MB to one (200_000_000 is "200.0 MB").
 */
export function sizeWords(bytes: number): string {
  return bytes >= GIGABYTE ? `${(bytes / GIGABYTE).toFixed(2)} GB` : `${(bytes / MEGABYTE).toFixed(1)} MB`;
}

/**
 * The host's uploads (R81): one open upload a session, at most its one file held. Never rejects: a failure of the
 * daemon's answer is logged and answered `failed`.
 */
export class AppUploads {
  private readonly sessions = new Map<string, SessionUploads>();

  constructor(private readonly deps: AppUploadsDeps) {}

  /** The bytes held now in the spool, across every session: what a test reads to see a file freed. */
  held(): number {
    return [...this.sessions.values()].reduce((sum, each) => sum + (each.open?.received ?? 0), 0);
  }

  /** Whether the session has an upload open now (R81's one a session), which the direct path's check also reads. */
  isOpen(sid: string): boolean {
    return this.sessions.get(sid)?.open !== undefined;
  }

  /** Spends an upload this session finished for one `say` (R82): true once, false for any other id. */
  spend(sid: string, upload: string): boolean {
    return this.sessions.get(sid)?.finished.delete(upload) ?? false;
  }

  /** The session ended: its open upload, if any, freed, and its finished ids forgotten. */
  closed(sid: string): void {
    const session = this.sessions.get(sid);
    if (session === undefined) return;
    this.sessions.delete(sid);
    if (session.open !== undefined && !session.open.posting) this.drop(session, 'session-ended');
  }

  /** One part from a session's tab (R81). An operator's never reaches here (the registry names `owner` only). */
  part(uploader: Uploader, part: UpPart, answer: Answer): void {
    if (uploader.role !== 'owner') {
      this.deps.logger.warn('cloud.app_upload_dropped', { reason: 'role-may-not-send', cal: uploader.cal });
      return;
    }
    const session = this.sessions.get(uploader.sid) ?? { open: undefined, finished: new Set<string>() };
    this.sessions.set(uploader.sid, session);
    if ('cancel' in part) {
      if (session.open?.uid === part.uid && !session.open.posting) this.drop(session, 'cancelled');
      return;
    }
    if (part.head !== undefined) {
      this.begin(uploader, session, part, part.head, answer);
      return;
    }
    const open = session.open;
    if (open?.uid !== part.uid || open.posting) {
      // Logged, as nothing else of it is: no open upload of this uid, or one already posting (a page whose first part
      // never came, or that sent on after a refusal).
      this.deps.logger.warn('cloud.app_upload_dropped', { reason: 'no-upload-open', cal: uploader.cal, seq: part.seq });
      answer(refusal(part.uid, 'incomplete', 'no upload of that id is open'));
      return;
    }
    if (part.seq !== open.next) {
      // Which part came says how the gap arose: a part lost on the way, or parts out of order (upload-10mb-failure).
      const detail = `part ${String(open.next)} was expected, part ${String(part.seq)} came`;
      this.refuse(session, refusal(part.uid, 'incomplete', detail));
      return;
    }
    this.take(uploader, session, open, part.data);
  }

  private begin(uploader: Uploader, session: SessionUploads, part: DataPart, head: UploadHead, answer: Answer): void {
    // R81 as built: only while `files.attach` is stated — the mode `on` and a user stored — read at each first part.
    if (!uploader.relayOn || uploader.user === undefined || uploader.user === '') {
      this.refuseFirst(uploader.cal, head, 'relay-off', refusal(part.uid, 'failed', 'relay is not on'), answer);
      return;
    }
    if (session.open !== undefined) {
      this.refuseFirst(
        uploader.cal,
        head,
        'busy',
        refusal(part.uid, 'busy', 'another image is being uploaded'),
        answer,
      );
      return;
    }
    if (head.size < 1 || !isImageStart(part.data)) {
      const why = refusal(part.uid, 'not-an-image', 'only a PNG, JPEG or WebP image can be attached');
      this.refuseFirst(uploader.cal, head, 'not-an-image', why, answer);
      return;
    }
    const file = this.spooled(uploader.cal, part.uid, head, answer);
    if (file === undefined) return;
    const ready = this.readyCheck(part.uid, head.app);
    const open: Open = {
      uid: part.uid,
      head,
      cal: uploader.cal,
      answer,
      file,
      hash: createHash('sha256'),
      received: 0,
      next: 0,
      posting: false,
      cancelIdle: () => undefined,
      ready,
    };
    session.open = open;
    this.take(uploader, session, open, part.data);
  }

  /**
   * The upload's file in the spool, or undefined once it is refused: the host's disk with too little free for it, said
   * in plain words (the one refusal a size can meet), or the spool failing, logged.
   */
  private spooled(cal: string, uid: string, head: UploadHead, answer: Answer): SpoolFile | undefined {
    try {
      const made = this.deps.spool.create(head.size);
      if (made.ok) return made.file;
      this.refuseFirst(cal, head, 'disk-full', diskRefusal(uid, head.size, made), answer);
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_failed', { step: 'spool', app: head.app, error });
      const why = refusal(uid, 'failed', 'the server could not make room to take the image');
      this.refuseFirst(cal, head, 'failed', why, answer);
    }
    return undefined;
  }

  /** A first part refused before any upload opened: logged with `outcome` and the refusal's detail, then answered. */
  private refuseFirst(cal: string, head: UploadHead, outcome: string, why: Refusal, answer: Answer): void {
    this.log(cal, head, outcome, why.detail);
    answer(why);
  }

  /** The application's ready check, begun at the first part and read at the last. */
  private readyCheck(uid: string, app: string): Promise<Refusal | undefined> {
    return appReady(this.deps, uid, app);
  }

  private take(uploader: Uploader, session: SessionUploads, open: Open, data: Buffer): void {
    if (open.received + data.length > open.head.size) {
      this.refuse(session, refusal(open.uid, 'too-large', 'more bytes arrived than the upload named'));
      return;
    }
    try {
      open.file.append(data);
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_failed', { step: 'write', app: open.head.app, error });
      this.refuse(session, refusal(open.uid, 'failed', 'the server could not write the image to its disk'));
      return;
    }
    open.hash.update(data);
    open.received += data.length;
    open.next += 1;
    open.cancelIdle();
    if (open.received < open.head.size) {
      open.cancelIdle = this.deps.schedule(() => {
        if (session.open === open) this.refuse(session, refusal(open.uid, 'incomplete', 'no part came for 30 s'));
      }, UPLOAD_IDLE_MS);
      return;
    }
    open.posting = true;
    void this.finish(uploader, session, open);
  }

  /** The last part is in: the sha256, the ready check, then the space and the file through the daemon. */
  private async finish(uploader: Uploader, session: SessionUploads, open: Open): Promise<void> {
    try {
      await this.post(uploader, session, open);
    } finally {
      this.discard(open);
    }
  }

  /** finish's checks and calls: the spooled file is removed by its caller, whatever they answer. */
  private async post(uploader: Uploader, session: SessionUploads, open: Open): Promise<void> {
    const end = (answer: AppAnswer, outcome: string): void => {
      if (session.open === open) session.open = undefined;
      this.log(open.cal, open.head, outcome, answer.ok ? undefined : answer.detail);
      open.answer(answer);
    };
    if (open.hash.digest('hex') !== open.head.sha256) {
      end(refusal(open.uid, 'mismatch', 'the image did not arrive as it was sent'), 'mismatch');
      return;
    }
    const notReady = await open.ready;
    if (notReady !== undefined) {
      end(notReady, notReady.reason);
      return;
    }
    if (uploader.user === undefined) {
      end(refusal(open.uid, 'failed', 'no user is stored for the website'), 'failed');
      return;
    }
    const posted = await postUpload(this.deps, uploader.user, open.uid, open.head, () => open.file.stream());
    if (posted.ok && 'upload' in posted && this.sessions.get(uploader.sid) === session)
      session.finished.add(posted.upload);
    end(posted, posted.ok ? 'ok' : posted.reason);
  }

  /** A refusal of the open upload: its bytes freed, logged with its detail, answered. */
  private refuse(session: SessionUploads, answer: Refusal): void {
    const open = session.open;
    if (open === undefined) return;
    this.drop(session, answer.reason, answer.detail);
    open.answer(answer);
  }

  /** The open upload freed and logged with `outcome`, and a refusal's `detail`. */
  private drop(session: SessionUploads, outcome: string, detail?: string): void {
    const open = session.open;
    if (open === undefined) return;
    open.cancelIdle();
    this.discard(open);
    session.open = undefined;
    this.log(open.cal, open.head, outcome, detail);
  }

  /** The upload's spooled file removed; a failure to remove it is logged, never thrown into the relay. */
  private discard(open: Open): void {
    try {
      open.file.discard();
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_failed', { step: 'discard', app: open.head.app, error });
    }
  }

  /**
   * One upload's record: its caller, application, size and outcome, and a refusal's detail (the host's own words, never
   * the user's), never its name (R81).
   */
  private log(cal: string, head: UploadHead, outcome: string, detail?: string): void {
    this.deps.logger.info('cloud.app_upload', {
      cal,
      app: head.app,
      size: head.size,
      outcome,
      ...(detail === undefined ? {} : { detail }),
    });
  }
}

/**
 * Whether the application `app` is installed and `ready` (R81), read within 3 s: undefined when it is, else the
 * refusal; a failure to read is logged and answered `failed`.
 */
export async function appReady(
  deps: Pick<AppUploadsDeps, 'control' | 'logger'>,
  uid: string,
  app: string,
): Promise<Refusal | undefined> {
  try {
    const apps = await deps.control.apps(READY_MS);
    const found = apps.apps.find((each) => each.slug === app);
    if (found === undefined) return refusal(uid, 'unknown-app', 'No application of that name is installed.');
    return found.state === 'ready' ? undefined : refusal(uid, 'not-ready', cut(found.state));
  } catch (error) {
    deps.logger.error('cloud.app_upload_failed', { step: 'apps', app, error });
    return refusal(uid, 'failed', 'the server could not answer');
  }
}

/** The host's disk too full for an image of `size` bytes (R81): the one refusal a size meets, in plain words. */
export function diskRefusal(uid: string, size: number, room: Pick<SpoolRefusal, 'free' | 'needed'>): Refusal {
  return refusal(
    uid,
    'failed',
    `the server's disk has ${sizeWords(room.free)} free, and taking this ${sizeWords(size)} image needs ${sizeWords(room.needed)}: free some space on it and try again`,
  );
}

/** A refusal of the upload `rid`, the website's word and its detail. */
export function refusal(rid: string, reason: Refusal['reason'], detail: string): Refusal {
  return { rid, ok: false, reason, detail };
}

/**
 * A checked file posted to the daemon over loopback as the session's `user` (R81): the application's channel's space
 * within 30 s, then the file streamed from its start within 30 s and a second a whole megabyte. The daemon's id for it,
 * or its refusal; a failure of either call is logged and answered `failed`. The up_part path and the direct path
 * (app-uploads-s3.ts) share it.
 */
export async function postUpload(
  deps: Pick<AppUploadsDeps, 'control' | 'logger'>,
  user: string,
  uid: string,
  head: UploadHead,
  bytes: () => AsyncIterable<Uint8Array>,
): Promise<AppAnswer> {
  const channel = appChannel(head.app);
  try {
    const space = await deps.control.space(channel, UPLOAD_CALL_MS);
    if (!space.ok) return refusal(uid, 'failed', cut(space.reason));
    const posted = await deps.control.upload(
      channel,
      user,
      { name: head.name, size: head.size, sha256: head.sha256, bytes },
      uploadCallMs(head.size),
    );
    if (!posted.ok) return refusal(uid, 'failed', cut(posted.reason));
    return { rid: uid, ok: true, upload: posted.upload, name: head.name };
  } catch (error) {
    deps.logger.error('cloud.app_upload_failed', { step: 'post', app: head.app, error });
    return refusal(uid, 'failed', 'the server could not take the image');
  }
}
