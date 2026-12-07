// An application's one image, uploaded from the website over the encrypted session (docs/plans/applications.md,
// "Uploads from the website", R80, R81): the tab's `up_part` frames, read here with their exact keys, and the host's
// handling of them. A part is `{k, uid, seq, data}`, `data` the standard base64 (RFC 4648 §4, `+` and `/`, padded with
// `=`) of 1 to 80,000 bytes; the first (`seq` 0) also carries `app`, `name`, `size` and `sha256`; and `{k, uid, cancel:
// true}` ends an upload. The answer is an `app_res` (app-requests.ts): `{k, rid, ok: true, upload, name}`, `rid` the
// `uid`, or a refusal.
//
// The host holds at most one file a session in memory and frees it on a cancel, a refusal, the session's end and 30 s
// without a part. On the last part it checks the whole file's sha256, then makes the channel's space and posts the file
// through the daemon's own upload route over loopback, as the session's user, each call bounded by 30 s. Nothing is
// written to the cloud. Each upload is logged with its size and outcome, never its name or any text of the user's.

import { createHash } from 'node:crypto';

import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import type { Schedule } from '../refusal-log/index.js';
import { appChannel, type AppAnswer, type AppsControl } from './app-requests.js';
import type { Role } from './channel-content.js';

/** `up_part`'s largest plaintext (R80): 80,000 bytes as base64 is 106,668 characters, with its other fields. */
export const UP_PART_BYTES = 110_000;
/** The most bytes one part's `data` carries (R80). */
export const PART_DATA_MAX = 80_000;
/** The largest image the website may upload (R79, R81): 8 MiB. */
export const UPLOAD_MAX_BYTES = 8_388_608;
/** How long an upload waits for its next part before it is dropped (R81). */
export const UPLOAD_IDLE_MS = 30_000;
/** How long each of the two daemon calls of the last part may take. */
export const UPLOAD_CALL_MS = 30_000;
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
const UID = /^[A-Za-z0-9]{1,32}$/;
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

function headOf(value: Fields): UploadHead | undefined {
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
function isImageStart(bytes: Buffer): boolean {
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
    file: { readonly name: string; readonly size: number; readonly sha256: string; readonly bytes: Buffer },
    boundMs: number,
  ): Promise<{ readonly ok: true; readonly upload: string } | { readonly ok: false; readonly reason: string }>;
}

export interface AppUploadsDeps {
  readonly logger: Logger;
  readonly schedule: Schedule;
  readonly control: UploadsControl;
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

type Refusal = Extract<AppAnswer, { readonly ok: false }>;
type Answer = (answer: AppAnswer) => void;

interface Open {
  readonly uid: string;
  readonly head: UploadHead;
  readonly cal: string;
  readonly answer: Answer;
  readonly parts: Buffer[];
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

/**
 * The host's uploads (R81): one open upload a session, at most its one file held. Never rejects: a failure of the
 * daemon's answer is logged and answered `failed`.
 */
export class AppUploads {
  private readonly sessions = new Map<string, SessionUploads>();

  constructor(private readonly deps: AppUploadsDeps) {}

  /** The bytes held now, across every session: what a test reads to see a file freed. */
  held(): number {
    return [...this.sessions.values()].reduce(
      (sum, each) => sum + (each.open?.parts.reduce((bytes, part) => bytes + part.length, 0) ?? 0),
      0,
    );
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
      answer(refusal(part.uid, 'incomplete', 'no upload of that id is open'));
      return;
    }
    if (part.seq !== open.next) {
      this.refuse(session, refusal(part.uid, 'incomplete', `part ${String(open.next)} was expected`));
      return;
    }
    this.take(uploader, session, open, part.data);
  }

  private begin(uploader: Uploader, session: SessionUploads, part: DataPart, head: UploadHead, answer: Answer): void {
    // R81 as built: only while `files.attach` is stated — the mode `on` and a user stored — read at each first part.
    if (!uploader.relayOn || uploader.user === undefined || uploader.user === '') {
      this.log(uploader.cal, head, 'relay-off');
      answer(refusal(part.uid, 'failed', 'relay is not on'));
      return;
    }
    if (session.open !== undefined) {
      answer(refusal(part.uid, 'busy', 'another image is being uploaded'));
      return;
    }
    if (head.size < 1 || head.size > UPLOAD_MAX_BYTES) {
      this.log(uploader.cal, head, 'too-large');
      answer(refusal(part.uid, 'too-large', `an image is 1 to ${String(UPLOAD_MAX_BYTES)} bytes`));
      return;
    }
    if (!isImageStart(part.data)) {
      this.log(uploader.cal, head, 'not-an-image');
      answer(refusal(part.uid, 'not-an-image', 'only a PNG, JPEG or WebP image can be attached'));
      return;
    }
    const ready = this.readyCheck(part.uid, head.app);
    const open: Open = {
      uid: part.uid,
      head,
      cal: uploader.cal,
      answer,
      parts: [],
      received: 0,
      next: 0,
      posting: false,
      cancelIdle: () => undefined,
      ready,
    };
    session.open = open;
    this.take(uploader, session, open, part.data);
  }

  /** The application's ready check, begun at the first part and read at the last. */
  private async readyCheck(uid: string, app: string): Promise<Refusal | undefined> {
    try {
      const apps = await this.deps.control.apps(READY_MS);
      const found = apps.apps.find((each) => each.slug === app);
      if (found === undefined) return refusal(uid, 'unknown-app', 'No application of that name is installed.');
      return found.state === 'ready' ? undefined : refusal(uid, 'not-ready', cut(found.state));
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_failed', { step: 'apps', app, error });
      return refusal(uid, 'failed', 'the server could not answer');
    }
  }

  private take(uploader: Uploader, session: SessionUploads, open: Open, data: Buffer): void {
    if (open.received + data.length > open.head.size) {
      this.refuse(session, refusal(open.uid, 'too-large', 'more bytes arrived than the upload named'));
      return;
    }
    open.parts.push(data);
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
    const bytes = Buffer.concat(open.parts);
    open.parts.length = 0;
    const end = (answer: AppAnswer, outcome: string): void => {
      if (session.open === open) session.open = undefined;
      this.log(open.cal, open.head, outcome);
      open.answer(answer);
    };
    if (createHash('sha256').update(bytes).digest('hex') !== open.head.sha256) {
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
    const channel = appChannel(open.head.app);
    try {
      const space = await this.deps.control.space(channel, UPLOAD_CALL_MS);
      if (!space.ok) {
        end(refusal(open.uid, 'failed', cut(space.reason)), 'failed');
        return;
      }
      const posted = await this.deps.control.upload(
        channel,
        uploader.user,
        { name: open.head.name, size: open.head.size, sha256: open.head.sha256, bytes },
        UPLOAD_CALL_MS,
      );
      if (!posted.ok) {
        end(refusal(open.uid, 'failed', cut(posted.reason)), 'failed');
        return;
      }
      if (this.sessions.get(uploader.sid) === session) session.finished.add(posted.upload);
      end({ rid: open.uid, ok: true, upload: posted.upload, name: open.head.name }, 'ok');
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_failed', { step: 'post', app: open.head.app, error });
      end(refusal(open.uid, 'failed', 'the server could not take the image'), 'failed');
    }
  }

  /** A refusal of the open upload: its bytes freed, logged, answered. */
  private refuse(session: SessionUploads, answer: Refusal): void {
    const open = session.open;
    if (open === undefined) return;
    this.drop(session, answer.reason);
    open.answer(answer);
  }

  /** The open upload freed and logged with `outcome`. */
  private drop(session: SessionUploads, outcome: string): void {
    const open = session.open;
    if (open === undefined) return;
    open.cancelIdle();
    open.parts.length = 0;
    session.open = undefined;
    this.log(open.cal, open.head, outcome);
  }

  /** One upload's record: its caller, application, size and outcome, never its name (R81). */
  private log(cal: string, head: UploadHead, outcome: string): void {
    this.deps.logger.info('cloud.app_upload', { cal, app: head.app, size: head.size, outcome });
  }
}

function refusal(rid: string, reason: Refusal['reason'], detail: string): Refusal {
  return { rid, ok: false, reason, detail };
}
