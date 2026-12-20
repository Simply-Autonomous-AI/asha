// What an application's image uploaded from the website shares on the host (docs/plans/archive/applications.md, "Uploads from
// the website", R80, R81; the web repository's plan direct-uploads.md as amended 2026-12-09, `amend-sdk`): the file's
// description `{app, name, size, sha256}` read with its exact checks, the image signature check, the daemon's
// loopback calls (the application's ready state and the upload route), the disk's refusal and the
// session as the relay knows it. The upload itself is app-uploads-s3.ts's: the page sends the whole file to S3 in one
// presigned PUT and the host fetches it whole. The relay's 80,000-byte `up_part` pieces were retired on 2026-12-09.
//
// An image of any size is taken (R81 as amended 2026-12-07, the owner: "it should not have any such limit"). The one
// refusal a size can meet is the host's own disk: a file that would leave it under the spool's headroom is not begun,
// and the answer says how much is free and how much the image needs. A checked file is posted through the daemon's own
// upload route over loopback, as the session's user, streamed from the spool within 30 s and a second a megabyte, whether or
// not the application's team runs (R81a). Nothing of a name or any text of the user's is logged.

import type { Logger } from '../log.js';
import { appChannel, type AppAnswer, type AppsControl } from './app-requests.js';
import type { Role } from './channel-content.js';
import type { SpoolRefusal } from './spool.js';

/** How long the file's post to the daemon may take, with a second more a whole megabyte. */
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

/** The file's description, as the page names it. */
export interface UploadHead {
  readonly app: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

type Fields = Readonly<Record<string, unknown>>;

function nameOk(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= NAME_MAX && !nameRefused(value);
}

/** The file's description, `app`, `name`, `size` and `sha256`, as a frame carries it; undefined for a bad value. */
export function headOf(value: Fields): UploadHead | undefined {
  const { app, name, size, sha256 } = value;
  if (typeof app !== 'string' || !APP_SLUG.test(app) || !nameOk(name)) return undefined;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return undefined;
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return undefined;
  return { app, name, size, sha256 };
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

/** The daemon's refusal of an upload: its reason word, and its own words for it. */
export interface DaemonRefused {
  readonly ok: false;
  readonly reason: string;
  readonly detail: string;
}

/** The reasons whose own words already say what to do: room on the server, and asha's own secret in the file. */
const SAID_BY_DETAIL: readonly string[] = ['space_bytes', 'too_many_uploads', 'holds_asha_secret'];

/** What the person is told when the daemon refused the file: a sentence to act on, its log holding the failure whole. */
export function uploadRefusedWords({ reason, detail }: DaemonRefused): string {
  if (SAID_BY_DETAIL.includes(reason)) return detail;
  if (reason === 'stopping') return 'The server is stopping. Attach the image again once it has started.';
  return `The server could not take the image (${reason}). Its log says why.`;
}

/** What the uploads ask of the daemon over loopback (channel-control.ts's LoopbackControl). */
export interface UploadsControl extends Pick<AppsControl, 'apps'> {
  /** `POST /v1/channel/files?channel=&user=`, its manifest line then the bytes: the upload's id, or the refusal. */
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
  ): Promise<{ readonly ok: true; readonly upload: string } | DaemonRefused>;
}

/** What the shared calls need: the daemon over loopback and the logger. */
interface UploadsDeps {
  readonly logger: Logger;
  readonly control: UploadsControl;
}

/** The session sending, as the relay knows it. */
export interface Uploader {
  readonly sid: string;
  readonly cal: string;
  readonly role: Role;
  /** The user Cloud Connect 3 gives the session; undefined while none is stored. */
  readonly user: string | undefined;
  /** Whether the channels mode is `on`, read at this frame: an upload starts only while it is (R82's `files.attach`). */
  readonly relayOn: boolean;
}

export type Refusal = Extract<AppAnswer, { readonly ok: false }>;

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
 * Whether the application `app` is installed and `ready` (R81), read within 3 s: undefined when it is, else the
 * refusal; a failure to read is logged and answered `failed`.
 */
export async function appReady(deps: UploadsDeps, uid: string, app: string): Promise<Refusal | undefined> {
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
 * A checked file posted to the daemon over loopback as the session's `user` (R81, R81a), streamed from its start within
 * 30 s and a second a whole megabyte: the daemon keeps it until a message names it, whoever is on the channel. The
 * daemon's id for it, or its refusal in words to act on; a failure of the call is logged and answered `failed`.
 */
export async function postUpload(
  deps: UploadsDeps,
  user: string,
  uid: string,
  head: UploadHead,
  bytes: () => AsyncIterable<Uint8Array>,
): Promise<AppAnswer> {
  const channel = appChannel(head.app);
  try {
    const posted = await deps.control.upload(
      channel,
      user,
      { name: head.name, size: head.size, sha256: head.sha256, bytes },
      uploadCallMs(head.size),
    );
    if (!posted.ok) return refusal(uid, 'failed', cut(uploadRefusedWords(posted)));
    return { rid: uid, ok: true, upload: posted.upload, name: head.name };
  } catch (error) {
    deps.logger.error('cloud.app_upload_failed', { step: 'post', app: head.app, error });
    return refusal(uid, 'failed', 'The server could not take the image. Its log says why.');
  }
}
