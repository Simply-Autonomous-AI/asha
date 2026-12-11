// An application's image uploaded straight to S3 by the website, then fetched by this host (the web repository's plan
// direct-uploads.md, as amended 2026-12-09, `amend-sdk`, and the owner's answer `sse-only` to `upload-encryption-sdk`;
// R4, R11, R12, R14, R15, R25). Since that amendment every image the website attaches comes this way: `up_part` is
// retired, and a frame of that kind is dropped as unknown.
//
// The tab's `up_s3` frame has exactly three forms, read here with their exact keys:
//
// - `{k, uid, form: 'check', app, name, size, sha256}`: every refusal of R81 that does not read the bytes (the role,
//   the channels mode on and a user stored, one upload open a session, the application ready, the disk's room for
//   `size`), answered `app_res {rid: uid, ok: true, go: true}` or that refusal. No spool file is held for it.
// - `{k, uid, form: 'ready', upload, app, name, size, sha256}`: `upload` the S3 upload's id (32 lower hex, never the
//   daemon's id the answer carries). The page has sent the whole file in one presigned `PUT` (the AWS SDK's, with the
//   file's SHA-256 as its checksum and S3's own encryption at rest); no key and no part size travel. The host asks the
//   fetch route for a presigned GET, takes it only on the bucket host the relay's mint named (R11), and reads the whole
//   object with one plain GET into a new spool file, its sha256 taken as the bytes pass. It answers `not-an-image` when
//   the first bytes are not a PNG, JPEG or WebP, `mismatch` when the length or the sha256 differ, `fetch-failed` when
//   the object cannot be had within R12's tries, and `gone` when the route answers 404. Otherwise it posts the file to
//   the daemon over loopback exactly as R81 does and answers `{rid: uid, ok: true, upload, name}`, `upload` the daemon's
//   id. The host fetches the object once and never deletes it: it stays in the account's own storage area until the
//   bucket expires it after 30 days (the owner, 2026-12-09), and nothing of it goes to Cloud Connect 4's uploader.
// - `{k, uid, form: 'cancel'}`: the session's check for that `uid` forgotten.
//
// R12's bounds: the whole fetch 10 minutes and a minute for each whole 10 MiB of the object, a GET 60 s without a byte;
// a failed GET asked again whole after 5, 30 and 120 s, each time for a new address and into a new spool file. R25: an upload is acted on once. A `ready` for an upload being
// fetched (a session that reconnected, with a new `sid`) joins it and is answered with the rest; one for an upload
// already ended is answered its outcome again with no second fetch or post; the daemon's id is spendable by one `say`
// of a session that was answered it (applications R82). Each try's line `cloud.app_upload_s3_fetch` and the upload's
// line `cloud.app_upload_s3` hold its caller, application, size, time and outcome, never its name, address or object
// key (R15).

import { createHash, type Hash } from 'node:crypto';

import type { Logger } from '../log.js';
import type { Schedule } from '../refusal-log/index.js';
import {
  appReady,
  diskRefusal,
  headOf,
  isImageStart,
  postUpload,
  refusal,
  UID,
  type Refusal,
  type Uploader,
  type UploadHead,
  type UploadsControl,
} from './app-uploads.js';
import type { AppAnswer } from './app-requests.js';
import { addressProblem } from './artifacts-cloud.js';
import { byCodeUnit } from '../../shared/order.js';
import type { Spool, SpoolFile } from './spool.js';
import type { ObjectGet, UploadsCloud } from './uploads-cloud.js';

/** `up_s3`'s largest plaintext (R3). */
export const UP_S3_BYTES = 2_048;
/**
 * The largest file: the most one S3 `PUT` takes, 5 GiB ("up to 5 GB", docs.aws.amazon.com/AmazonS3/latest/userguide/
 * upload-objects.html, read 2026-12-09). S3's own bound, not a product cap.
 */
const MAX_UP_S3_SIZE = 5_368_709_120;
/** The whole fetch's bound (R12): 10 minutes, and a minute for each whole 10 MiB of the object's bytes. */
const FETCH_BASE_MS = 600_000;
const FETCH_STEP_MS = 60_000;
const FETCH_STEP_BYTES = 10_485_760;
const FIRST_RETRY_MS = 5_000;
const SECOND_RETRY_MS = 30_000;
const THIRD_RETRY_MS = 120_000;
/** When a failed GET is asked again (R12): after 5, 30 and 120 s. */
export const RETRY_MS: readonly number[] = [FIRST_RETRY_MS, SECOND_RETRY_MS, THIRD_RETRY_MS];
/** The outcomes kept for R25's second `ready`: the newest this many. */
const OUTCOMES_KEPT = 256;
/** The bytes `isImageStart` reads: a WebP's `RIFF`, its length and `WEBP`. */
const IMAGE_START_BYTES = 12;
/**
 * An S3 upload's id as the sign route makes it: 32 lower-case hex. Matches 32 `"0"`s; rejects 31 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const S3_UPLOAD = /^[0-9a-f]{32}$/;

/** Whether `signal` has ended, read now (a wait may have ended it since it was last read). */
function passed(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** The bound on one upload's whole fetch: 10 minutes, and a minute a whole 10 MiB of `bytes` (R12). */
export function fetchBoundMs(bytes: number): number {
  return FETCH_BASE_MS + Math.floor(bytes / FETCH_STEP_BYTES) * FETCH_STEP_MS;
}

/** An `up_s3`, read and checked. */
export type UpS3 =
  | { readonly form: 'check'; readonly uid: string; readonly head: UploadHead }
  | {
      readonly form: 'ready';
      readonly uid: string;
      readonly head: UploadHead;
      /** The S3 upload's id: never the daemon's upload id. */
      readonly s3Upload: string;
    }
  | { readonly form: 'cancel'; readonly uid: string };

type Fields = Readonly<Record<string, unknown>>;

function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

const CHECK_KEYS = ['k', 'uid', 'form', 'app', 'name', 'size', 'sha256'];
const READY_KEYS = [...CHECK_KEYS, 'upload'];

/** The head of a check or a ready: `headOf`'s, with a size from 1 to {@link MAX_UP_S3_SIZE}. */
function s3HeadOf(value: Fields): UploadHead | undefined {
  const head = headOf(value);
  return head === undefined || head.size < 1 || head.size > MAX_UP_S3_SIZE ? undefined : head;
}

/** An `up_s3` of one of its three exact forms, `k` included; undefined for any other key or a bad value. */
export function readUpS3(value: Fields): UpS3 | undefined {
  const { k, uid, form } = value;
  if (k !== 'up_s3' || typeof uid !== 'string' || !UID.test(uid)) return undefined;
  if (form === 'cancel') return keysAre(value, ['k', 'uid', 'form']) ? { form, uid } : undefined;
  if (form === 'check') {
    const head = keysAre(value, CHECK_KEYS) ? s3HeadOf(value) : undefined;
    return head === undefined ? undefined : { form, uid, head };
  }
  if (form !== 'ready' || !keysAre(value, READY_KEYS)) return undefined;
  const head = s3HeadOf(value);
  const { upload } = value;
  if (head === undefined || typeof upload !== 'string' || !S3_UPLOAD.test(upload)) return undefined;
  return { form, uid, head, s3Upload: upload };
}

export interface DirectUploadsDeps {
  readonly logger: Logger;
  readonly schedule: Schedule;
  /** The monotonic clock in ms (the relay clock's `elapsed`), for the times the lines record. */
  readonly elapsed: () => number;
  readonly control: UploadsControl;
  readonly spool: Spool;
  readonly cloud: UploadsCloud;
  readonly get: ObjectGet;
  /**
   * The bucket host the relay's mint named, while it also granted `uploads` (R1, R11); undefined otherwise, and then
   * the direct path is off and a `check` or a `ready` is answered `failed`.
   */
  readonly bucket: () => string | undefined;
}

/**
 * Hands an answer to the session's queue: true when the session was there to take it, false when it had gone (an answer
 * that reached no page is logged so, upload-10mb-failure instrumentation, 2026-12-09).
 */
type Answer = (answer: AppAnswer) => boolean;

/** A session's `ready`, joined to one fetch: its `uid` and its answer. */
interface Joined {
  readonly uid: string;
  readonly answer: Answer;
}

/** One upload being fetched (R25: one a `upload`). */
interface Job {
  readonly s3Upload: string;
  readonly uid: string;
  readonly head: UploadHead;
  readonly cal: string;
  readonly user: string;
  /** When its `ready` began it, by `elapsed`. */
  readonly began: number;
  readonly joined: Map<string, Joined>;
}

/** An upload's outcome, kept for a later `ready` of it (R25). */
interface Outcome {
  readonly answer: AppAnswer;
  /** The sessions that were answered it and may spend its daemon id with one `say` (R82, R25). */
  readonly spenders: Set<string>;
  spent: boolean;
}

/** The first bytes are not an image's: the GET stops (R5). */
class NotAnImage extends Error {}
/** More bytes came than the page signed for: the GET stops. */
class TooLong extends Error {}

/** How one try of the fetch ended: the whole object in its spool file, a drop, or the end of the upload. */
type Tried =
  | { readonly kind: 'complete'; readonly file: SpoolFile }
  | { readonly kind: 'drop'; readonly detail: string }
  | { readonly kind: 'end'; readonly answer: Refusal };

/** A try's outcome as its line says it: `ok`, `dropped` with why, or the refusal's reason. */
function triedFields(tried: Tried, bounded: boolean): { readonly outcome: string; readonly detail?: string } {
  if (tried.kind === 'complete') return { outcome: 'ok' };
  if (tried.kind === 'end') return { outcome: tried.answer.reason };
  return { outcome: 'dropped', detail: bounded ? 'the fetch passed its bound' : tried.detail };
}

/** One try's bytes: into its spool file and the sha256, the first bytes checked, the length bounded by `size`. */
class Taking {
  private readonly hash: Hash = createHash('sha256');
  private start = Buffer.alloc(0);
  private checked = false;
  private length = 0;

  constructor(
    private readonly file: SpoolFile,
    private readonly size: number,
  ) {}

  /** One chunk written; throws TooLong past `size` and NotAnImage once the first bytes are not an image's. */
  take(chunk: Buffer): void {
    if (this.length + chunk.length > this.size) throw new TooLong();
    if (!this.checked) {
      this.start = Buffer.concat([this.start, chunk.subarray(0, IMAGE_START_BYTES - this.start.length)]);
      if (this.start.length === IMAGE_START_BYTES) {
        if (!isImageStart(this.start)) throw new NotAnImage();
        this.checked = true;
      }
    }
    this.file.append(chunk);
    this.hash.update(chunk);
    this.length += chunk.length;
  }

  /** Every byte in: why it is not the image the page named, or undefined when it is. */
  problem(uid: string, sha256: string): Refusal | undefined {
    if (!this.checked && !isImageStart(this.start))
      return refusal(uid, 'not-an-image', 'only a PNG, JPEG or WebP image can be attached');
    return this.length !== this.size || this.hash.digest('hex') !== sha256
      ? refusal(uid, 'mismatch', 'the image did not arrive as it was sent')
      : undefined;
  }
}

/**
 * The host's direct uploads (R4, R5, R25): every refusal answered, every failure logged. Never rejects into the relay.
 */
export class DirectUploads {
  /** Each session's checked `uid`, its one upload slot until its `ready`, `cancel` or end. */
  private readonly checks = new Map<string, string>();
  private readonly jobs = new Map<string, Job>();
  /** Each ended upload's outcome, by S3 upload id, the oldest forgotten past {@link OUTCOMES_KEPT}. */
  private readonly outcomes = new Map<string, Outcome>();

  constructor(private readonly deps: DirectUploadsDeps) {}

  /** The uploads being fetched now: what a test reads to see one ended. */
  fetching(): number {
    return this.jobs.size;
  }

  /** Spends a daemon upload id this session was answered, for one `say` (R82, R25): true once, false otherwise. */
  spend(sid: string, upload: string): boolean {
    const found = [...this.outcomes.values()].find(
      (each) => each.answer.ok && 'upload' in each.answer && each.answer.upload === upload,
    );
    if (found === undefined || found.spent || !found.spenders.has(sid)) return false;
    found.spent = true;
    return true;
  }

  /** The session ended: its check forgotten, and its place in a fetch's answers and an outcome's spenders. */
  closed(sid: string): void {
    this.checks.delete(sid);
    this.jobs.forEach((job) => job.joined.delete(sid));
    this.outcomes.forEach((outcome) => outcome.spenders.delete(sid));
  }

  /** One `up_s3` from a session's tab. An operator's never reaches here (the registry names `owner` only). */
  frame(uploader: Uploader, frame: UpS3, answer: Answer): void {
    if (uploader.role !== 'owner') {
      this.deps.logger.warn('cloud.app_upload_dropped', { reason: 'role-may-not-send', cal: uploader.cal });
      return;
    }
    if (frame.form === 'cancel') {
      if (this.checks.get(uploader.sid) === frame.uid) this.checks.delete(uploader.sid);
      return;
    }
    const logged = this.logged(uploader.cal, answer);
    if (frame.form === 'check') {
      void this.check(uploader, frame.uid, frame.head, logged);
      return;
    }
    const job = this.begin(uploader, frame, logged);
    if (job !== undefined) void this.run(job);
  }

  /** Every answer an upload is given, logged as it is handed to the session: its id, outcome and whether it was taken. */
  private logged(cal: string, answer: Answer): Answer {
    return (sent) => {
      const queued = answer(sent);
      this.deps.logger.info('cloud.upload_answered', {
        cal,
        uid: sent.rid,
        ok: sent.ok,
        reason: sent.ok ? null : sent.reason,
        queued,
      });
      return queued;
    };
  }

  /** Why the session may not begin an upload now, or undefined: the relay off, no direct path, or busy. */
  private notNow(uploader: Uploader, uid: string, head: UploadHead, began: number): Refusal | undefined {
    if (!uploader.relayOn || uploader.user === undefined || uploader.user === '') {
      this.log(uploader.cal, head, began, 'relay-off');
      return refusal(uid, 'failed', 'relay is not on');
    }
    if (this.deps.bucket() === undefined) {
      this.log(uploader.cal, head, began, 'direct-off');
      return refusal(uid, 'failed', 'direct uploads are not on for this server');
    }
    const checked = this.checks.get(uploader.sid);
    const fetching = [...this.jobs.values()].some((job) => job.joined.has(uploader.sid));
    if ((checked !== undefined && checked !== uid) || fetching)
      return refusal(uid, 'busy', 'another image is being uploaded');
    return undefined;
  }

  /** A `check` (R4): every refusal that needs no byte, and no spool file held. */
  private async check(uploader: Uploader, uid: string, head: UploadHead, answer: Answer): Promise<void> {
    const began = this.deps.elapsed();
    const no = this.notNow(uploader, uid, head, began);
    if (no !== undefined) {
      answer(no);
      return;
    }
    const room = this.room(uploader.cal, uid, head, began, answer);
    if (room === undefined) return;
    if (!room.ok) {
      this.log(uploader.cal, head, began, 'disk-full');
      answer(diskRefusal(uid, head.size, room));
      return;
    }
    const notReady = await appReady(this.deps, uid, head.app);
    if (notReady !== undefined) {
      this.log(uploader.cal, head, began, notReady.reason);
      answer(notReady);
      return;
    }
    this.checks.set(uploader.sid, uid);
    answer({ rid: uid, ok: true, go: true });
  }

  /**
   * The spool's room for `head`, or undefined once a spool that cannot be read was logged and answered `failed`, as
   * the loopback path answers it (app-uploads.ts).
   */
  private room(
    cal: string,
    uid: string,
    head: UploadHead,
    began: number,
    answer: Answer,
  ): ReturnType<DirectUploadsDeps['spool']['room']> | undefined {
    try {
      return this.deps.spool.room(head.size);
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_s3_failed', { step: 'spool', app: head.app, error });
      this.log(cal, head, began, 'failed');
      answer(refusal(uid, 'failed', 'the server could not make room to take the image'));
      return undefined;
    }
  }

  /** A `ready` answered again, joined to its fetch or refused, all undefined; or its new fetch (R5, R25). */
  private begin(uploader: Uploader, frame: Extract<UpS3, { form: 'ready' }>, answer: Answer): Job | undefined {
    const ended = this.outcomes.get(frame.s3Upload);
    if (ended !== undefined) {
      if (ended.answer.ok && !ended.spent) ended.spenders.add(uploader.sid);
      answer({ ...ended.answer, rid: frame.uid });
      return undefined;
    }
    const running = this.jobs.get(frame.s3Upload);
    if (running !== undefined) {
      if (this.checks.get(uploader.sid) === frame.uid) this.checks.delete(uploader.sid);
      running.joined.set(uploader.sid, { uid: frame.uid, answer });
      return undefined;
    }
    const began = this.deps.elapsed();
    const no = this.notNow(uploader, frame.uid, frame.head, began);
    if (no !== undefined || uploader.user === undefined) {
      answer(no ?? refusal(frame.uid, 'failed', 'relay is not on'));
      return undefined;
    }
    if (this.checks.get(uploader.sid) === frame.uid) this.checks.delete(uploader.sid);
    const job: Job = {
      s3Upload: frame.s3Upload,
      uid: frame.uid,
      head: frame.head,
      cal: uploader.cal,
      user: uploader.user,
      began,
      joined: new Map([[uploader.sid, { uid: frame.uid, answer }]]),
    };
    this.jobs.set(job.s3Upload, job);
    return job;
  }

  /** The upload's fetch to its outcome, then its line and its answers. */
  private async run(job: Job): Promise<void> {
    let outcome: AppAnswer;
    try {
      outcome = await this.fetchAndTake(job);
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_s3_failed', { step: 'fetch', app: job.head.app, error });
      outcome = refusal(job.uid, 'failed', 'the server could not take the image');
    }
    this.jobs.delete(job.s3Upload);
    const spenders = new Set(outcome.ok ? job.joined.keys() : []);
    this.remember(job.s3Upload, { answer: outcome, spenders, spent: false });
    this.log(job.cal, job.head, job.began, outcome.ok ? 'ok' : outcome.reason);
    // Each joined session is answered, one that cannot take its answer logged, never thrown past the others.
    job.joined.forEach((each) => {
      try {
        each.answer({ ...outcome, rid: each.uid });
      } catch (error) {
        this.deps.logger.error('cloud.app_upload_s3_failed', { step: 'answer', app: job.head.app, error });
      }
    });
  }

  private remember(s3Upload: string, outcome: Outcome): void {
    this.outcomes.set(s3Upload, outcome);
    const oldest = this.outcomes.keys().next();
    if (this.outcomes.size > OUTCOMES_KEPT && oldest.done !== true) this.outcomes.delete(oldest.value);
  }

  /** `ms` on the schedule, or less when `signal` (the whole fetch's bound) ends first. */
  private after(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const cancel = this.deps.schedule(() => {
        signal.removeEventListener('abort', early);
        resolve();
      }, ms);
      const early = (): void => {
        cancel();
        resolve();
      };
      signal.addEventListener('abort', early, { once: true });
    });
  }

  /** The object fetched whole into a spool file and checked, then posted to the daemon: the upload's answer. */
  private async fetchAndTake(job: Job): Promise<AppAnswer> {
    const whole = new AbortController();
    const cancel = this.deps.schedule(() => {
      whole.abort(new Error('the fetch passed its bound'));
    }, fetchBoundMs(job.head.size));
    let fetched: SpoolFile | Refusal;
    try {
      fetched = await this.tries(job, whole.signal, 0);
    } finally {
      cancel();
    }
    if ('ok' in fetched) return fetched;
    const file = fetched;
    try {
      // The application read ready once the bytes are in, just before they are posted to it.
      const notReady = await appReady(this.deps, job.uid, job.head.app);
      if (notReady !== undefined) return notReady;
      return await postUpload(this.deps, job.user, job.uid, job.head, () => file.stream());
    } finally {
      this.discard(job, file);
    }
  }

  /** Each try within the whole bound, logged: the object's spool file once one try took it whole, else the refusal. */
  private async tries(job: Job, signal: AbortSignal, drops: number): Promise<SpoolFile | Refusal> {
    const began = this.deps.elapsed();
    const tried = await this.tryOnce(job, signal);
    const fields = triedFields(tried, passed(signal));
    // A try that took the file is info; a dropped one, or one that ended the upload, a warning.
    this.deps.logger[fields.outcome === 'ok' ? 'info' : 'warn']('cloud.app_upload_s3_fetch', {
      cal: job.cal,
      app: job.head.app,
      size: job.head.size,
      try: drops + 1,
      ms: this.deps.elapsed() - began,
      ...fields,
    });
    if (tried.kind === 'complete') return tried.file;
    if (tried.kind === 'end') return tried.answer;
    const wait = RETRY_MS[drops];
    const failed = refusal(job.uid, 'fetch-failed', 'the server could not fetch the image');
    if (passed(signal) || wait === undefined) return failed;
    await this.after(wait, signal);
    // Read again after the wait: the whole bound may have passed during it.
    return passed(signal) ? failed : this.tries(job, signal, drops + 1);
  }

  /** One try: a new spool file, a new address, and one GET of the whole object into it. */
  private async tryOnce(job: Job, signal: AbortSignal): Promise<Tried> {
    const made = this.deps.spool.create(job.head.size);
    if (!made.ok) return { kind: 'end', answer: diskRefusal(job.uid, job.head.size, made) };
    const file = made.file;
    let kept = false;
    try {
      const tried = await this.into(job, file, signal);
      kept = tried.kind === 'complete';
      return tried;
    } finally {
      if (!kept) this.discard(job, file);
    }
  }

  /** An address asked for and the whole object read from it into `file`. */
  private async into(job: Job, file: SpoolFile, signal: AbortSignal): Promise<Tried> {
    const asked = await this.deps.cloud.fetch(job.s3Upload, signal);
    if (asked.kind === 'gone') return { kind: 'end', answer: refusal(job.uid, 'gone', 'the upload is no longer held') };
    if (asked.kind === 'limit')
      return { kind: 'end', answer: refusal(job.uid, 'fetch-failed', 'the server could not fetch the image') };
    if (asked.kind === 'failed') return { kind: 'drop', detail: asked.detail };
    if (asked.bytes !== job.head.size)
      return { kind: 'end', answer: refusal(job.uid, 'mismatch', 'the image did not arrive as it was sent') };
    const bucket = this.deps.bucket();
    const problem = bucket === undefined ? undefined : addressProblem(asked.url, bucket);
    if (bucket === undefined || problem !== undefined) {
      // R11: the host it gave and the one pinned, never the address's path or signature.
      const code = problem?.code ?? 'no_bucket';
      this.deps.logger.error('cloud.app_upload_s3_refused', {
        code,
        host: problem?.host ?? null,
        pinned: bucket ?? null,
        error: new Error(`the fetch route gave an address the host does not take (${code})`),
      });
      return { kind: 'end', answer: refusal(job.uid, 'fetch-failed', 'the server could not fetch the image') };
    }
    const taking = new Taking(file, job.head.size);
    const got = await this.deps.get.get(
      asked.url,
      (chunk) => {
        taking.take(chunk);
      },
      signal,
    );
    if (got.kind === 'dropped') return { kind: 'drop', detail: got.detail };
    if (got.kind === 'stopped') return { kind: 'end', answer: this.stopped(job, got.error) };
    const wrong = taking.problem(job.uid, job.head.sha256);
    return wrong === undefined ? { kind: 'complete', file } : { kind: 'end', answer: wrong };
  }

  /** The refusal for a reason the bytes gave to stop. */
  private stopped(job: Job, error: unknown): Refusal {
    if (error instanceof NotAnImage)
      return refusal(job.uid, 'not-an-image', 'only a PNG, JPEG or WebP image can be attached');
    if (error instanceof TooLong) return refusal(job.uid, 'mismatch', 'the image did not arrive as it was sent');
    this.deps.logger.error('cloud.app_upload_s3_failed', { step: 'write', app: job.head.app, error });
    return refusal(job.uid, 'failed', 'the server could not write the image to its disk');
  }

  private discard(job: Job, file: SpoolFile): void {
    try {
      file.discard();
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_s3_failed', { step: 'discard', app: job.head.app, error });
    }
  }

  /** An upload's line: its caller, application, size, time since it began and outcome, never its name (R15). */
  private log(cal: string, head: UploadHead, began: number, outcome: string): void {
    this.deps.logger.info('cloud.app_upload_s3', {
      cal,
      app: head.app,
      size: head.size,
      ms: this.deps.elapsed() - began,
      outcome,
    });
  }
}
