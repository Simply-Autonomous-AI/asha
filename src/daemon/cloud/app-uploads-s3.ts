// An application's image uploaded straight to S3 by the website, then fetched by this host (the web repository's plan
// direct-uploads.md; R2 to R5, R11, R12, R14, R15, R25; the contract the lead pinned on 2026-12-07). Beside `up_part`
// (app-uploads.ts, applications R80, R81), which stays for a page or a stage without the direct path.
//
// The tab's `up_s3` frame has exactly three forms, read here with their exact keys:
//
// - `{k, uid, form: 'check', app, name, size, sha256}`: every refusal of R81 that does not read the bytes (the role,
//   the channels mode on and a user stored, one upload open a session, the application ready, the disk's room for
//   `size`), answered `app_res {rid: uid, ok: true, go: true}` or that refusal. No spool file is held for it.
// - `{k, uid, form: 'ready', upload, key, app, name, size, sha256, partBytes}`: `upload` the S3 upload's id (32 lower
//   hex, never the daemon's id the answer carries), `key` the upload's own AES-256 key as padded base64, `partBytes` the
//   part rule's (part-rule.ts). The host asks the fetch route for a pre-signed GET, takes the object only from the
//   bucket host the relay's mint named (R11), opens it part by part into one spool file as it arrives
//   (upload-crypto.ts), the plaintext's sha256 taken as it goes, and answers `not-an-image` when the first part opens
//   to anything but a PNG, JPEG or WebP, `mismatch` when a tag fails or the length or sha256 differ, `fetch-failed`
//   when the object cannot be had within R12's tries, and `gone` when the route answers 404. Otherwise it posts the
//   file to the daemon over loopback exactly as R81 does and answers `{rid: uid, ok: true, upload, name}`, `upload`
//   the daemon's id, as `up_part`'s success does. Whatever the outcome once the fetch has begun, it tells the done
//   route, which deletes the object (R14): nothing of the upload stays in the cloud, and nothing goes to Cloud Connect
//   4's uploader.
// - `{k, uid, form: 'cancel'}`: the session's check for that `uid` forgotten.
//
// R12's bounds: the whole fetch 10 minutes and a minute for each whole 10 MiB of the object, a GET 60 s without a byte;
// a dropped GET asked again after 5, 30 and 120 s, each time for a new address and from the byte it ended at; the done
// call after 5, 30 and 120 s again when it fails. R25: an upload is acted on once. A `ready` for an upload being
// fetched (a session that reconnected, with a new `sid`) joins it and is answered with the rest; one for an upload
// already ended is answered its outcome again with no second fetch or post; the daemon's id is spendable by one `say`
// of a session that was answered it (applications R82). `K` lives in this process's memory from the `ready` until the
// outcome and is then overwritten; it is never written, logged or sent to any route. Each upload's line holds its
// caller, application, size, part count and outcome, never its name, key, address or object key (R15).

import { createHash } from 'node:crypto';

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
import { partRule } from './part-rule.js';
import type { Spool, SpoolFile } from './spool.js';
import { ObjectOpener, UploadOpenFailed, uploadKeyOf } from './upload-crypto.js';
import type { ObjectGet, UploadsCloud } from './uploads-cloud.js';

/** `up_s3`'s largest plaintext (R3). */
export const UP_S3_BYTES = 2_048;
/** The whole fetch's bound (R12): 10 minutes, and a minute for each whole 10 MiB of the object's bytes. */
const FETCH_BASE_MS = 600_000;
const FETCH_STEP_MS = 60_000;
const FETCH_STEP_BYTES = 10_485_760;
const FIRST_RETRY_MS = 5_000;
const SECOND_RETRY_MS = 30_000;
const THIRD_RETRY_MS = 120_000;
/** When a dropped GET is asked again, and a failed done call (R12): after 5, 30 and 120 s. */
export const RETRY_MS: readonly number[] = [FIRST_RETRY_MS, SECOND_RETRY_MS, THIRD_RETRY_MS];
/** The outcomes kept for R25's second `ready`: the newest this many. */
const OUTCOMES_KEPT = 256;
/**
 * An S3 upload's id as the begin route makes it: 32 lower-case hex. Matches 32 `"0"`s; rejects 31 and `"A"`.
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
      readonly key: Buffer;
      readonly partBytes: number;
    }
  | { readonly form: 'cancel'; readonly uid: string };

type Fields = Readonly<Record<string, unknown>>;

function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

const CHECK_KEYS = ['k', 'uid', 'form', 'app', 'name', 'size', 'sha256'];
const READY_KEYS = [...CHECK_KEYS, 'upload', 'key', 'partBytes'];

/** The head of a check or a ready: up_part's, with a size the part rule takes. */
function s3HeadOf(value: Fields): UploadHead | undefined {
  const head = headOf(value);
  return head === undefined || partRule(head.size) === undefined ? undefined : head;
}

/** An `up_s3` of one of its three exact forms (R3), `k` included; undefined for any other key or a bad value. */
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
  const { upload, partBytes } = value;
  const key = uploadKeyOf(value['key']);
  if (head === undefined || key === undefined || typeof upload !== 'string' || !S3_UPLOAD.test(upload))
    return undefined;
  const rule = partRule(head.size);
  if (rule === undefined || partBytes !== rule.partBytes) return undefined;
  return { form, uid, head, s3Upload: upload, key, partBytes: rule.partBytes };
}

export interface DirectUploadsDeps {
  readonly logger: Logger;
  readonly schedule: Schedule;
  readonly control: UploadsControl;
  readonly spool: Spool;
  readonly cloud: UploadsCloud;
  readonly get: ObjectGet;
  /**
   * The bucket host the relay's mint named, while it also granted `uploads` (R1, R11); undefined otherwise, and then
   * the direct path is off and a `check` or a `ready` is answered `failed`.
   */
  readonly bucket: () => string | undefined;
  /** Whether the session has an `up_part` upload open (R81's one a session). */
  readonly upPartOpen: (sid: string) => boolean;
}

type Answer = (answer: AppAnswer) => void;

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
  readonly key: Buffer;
  readonly partBytes: number;
  readonly cal: string;
  readonly user: string;
  readonly parts: number;
  readonly joined: Map<string, Joined>;
}

/** An upload's outcome, kept for a later `ready` of it (R25). */
interface Outcome {
  readonly answer: AppAnswer;
  /** The sessions that were answered it and may spend its daemon id with one `say` (R82, R25). */
  readonly spenders: Set<string>;
  spent: boolean;
}

/** The first part opened to something that is not an image: the fetch stops (R5). */
class NotAnImage extends Error {}

/** How one try of the fetch ended. */
type Tried =
  | { readonly kind: 'complete' }
  | { readonly kind: 'drop'; readonly detail: string }
  | { readonly kind: 'end'; readonly answer: Refusal };

/** Where a job's bytes go: its opener, into its spool file and the plaintext's hash, the first part checked (R5). */
class Taking {
  readonly opener: ObjectOpener;
  private readonly hash = createHash('sha256');
  /** Whether the first part has opened to an image's first bytes. */
  private imageStart = false;

  constructor(job: Job, file: SpoolFile) {
    this.opener = new ObjectOpener(job.key, job.uid, job.head.size, job.partBytes, (plain) => {
      file.append(plain);
      this.hash.update(plain);
    });
  }

  get checked(): boolean {
    return this.imageStart;
  }

  /** One chunk of ciphertext opened into the spool; throws NotAnImage once the first part opens to anything else. */
  take(chunk: Buffer): void {
    this.opener.push(chunk);
    const first = this.imageStart ? undefined : this.opener.firstBytes();
    if (first === undefined) return;
    if (!isImageStart(first)) throw new NotAnImage();
    this.imageStart = true;
  }

  /** The plaintext's sha256, once every byte is in. */
  sha256(): string {
    return this.hash.digest('hex');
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
    if (frame.form === 'check') {
      void this.check(uploader, frame.uid, frame.head, answer);
      return;
    }
    this.ready(uploader, frame, answer);
  }

  /** Why the session may not begin an upload now, or undefined: the relay off, no direct path, or busy. */
  private notNow(uploader: Uploader, uid: string, head: UploadHead): Refusal | undefined {
    if (!uploader.relayOn || uploader.user === undefined || uploader.user === '') {
      this.log(uploader.cal, head, 'relay-off');
      return refusal(uid, 'failed', 'relay is not on');
    }
    if (this.deps.bucket() === undefined) {
      this.log(uploader.cal, head, 'direct-off');
      return refusal(uid, 'failed', 'direct uploads are not on for this server');
    }
    const checked = this.checks.get(uploader.sid);
    const fetching = [...this.jobs.values()].some((job) => job.joined.has(uploader.sid));
    if (this.deps.upPartOpen(uploader.sid) || (checked !== undefined && checked !== uid) || fetching)
      return refusal(uid, 'busy', 'another image is being uploaded');
    return undefined;
  }

  /** A `check` (R4): every refusal that needs no byte, and no spool file held. */
  private async check(uploader: Uploader, uid: string, head: UploadHead, answer: Answer): Promise<void> {
    const no = this.notNow(uploader, uid, head);
    if (no !== undefined) {
      answer(no);
      return;
    }
    const room = this.room(uploader.cal, uid, head, answer);
    if (room === undefined) return;
    if (!room.ok) {
      this.log(uploader.cal, head, 'disk-full');
      answer(diskRefusal(uid, head.size, room));
      return;
    }
    const notReady = await appReady(this.deps, uid, head.app);
    if (notReady !== undefined) {
      this.log(uploader.cal, head, notReady.reason);
      answer(notReady);
      return;
    }
    this.checks.set(uploader.sid, uid);
    answer({ rid: uid, ok: true, go: true });
  }

  /**
   * The spool's room for `head`, or undefined once a spool that cannot be read was logged and answered `failed`, as
   * up_part's path answers it (app-uploads.ts).
   */
  private room(
    cal: string,
    uid: string,
    head: UploadHead,
    answer: Answer,
  ): ReturnType<DirectUploadsDeps['spool']['room']> | undefined {
    try {
      return this.deps.spool.room(head.size);
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_s3_failed', { step: 'spool', app: head.app, error });
      this.log(cal, head, 'failed');
      answer(refusal(uid, 'failed', 'the server could not make room to take the image'));
      return undefined;
    }
  }

  /** A `ready` (R5, R25): answered again, joined, or begun. */
  private ready(uploader: Uploader, frame: Extract<UpS3, { form: 'ready' }>, answer: Answer): void {
    const job = this.begin(uploader, frame, answer);
    // R15: a key no fetch holds is overwritten at once; a fetch's own, at its outcome.
    if (job === undefined) frame.key.fill(0);
    else void this.run(job);
  }

  /** A `ready` answered again, joined to its fetch or refused, all undefined; or its new fetch. */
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
    const no = this.notNow(uploader, frame.uid, frame.head);
    if (no !== undefined || uploader.user === undefined) {
      answer(no ?? refusal(frame.uid, 'failed', 'relay is not on'));
      return undefined;
    }
    if (this.checks.get(uploader.sid) === frame.uid) this.checks.delete(uploader.sid);
    const job: Job = {
      s3Upload: frame.s3Upload,
      uid: frame.uid,
      head: frame.head,
      key: frame.key,
      partBytes: frame.partBytes,
      cal: uploader.cal,
      user: uploader.user,
      parts: Math.ceil(frame.head.size / frame.partBytes),
      joined: new Map([[uploader.sid, { uid: frame.uid, answer }]]),
    };
    this.jobs.set(job.s3Upload, job);
    return job;
  }

  /** The upload's fetch to its outcome, then its answers, its line and the done route. */
  private async run(job: Job): Promise<void> {
    let outcome: AppAnswer;
    try {
      outcome = await this.fetchAndTake(job);
    } catch (error) {
      this.deps.logger.error('cloud.app_upload_s3_failed', { step: 'fetch', app: job.head.app, error });
      outcome = refusal(job.uid, 'failed', 'the server could not take the image');
    } finally {
      job.key.fill(0);
    }
    this.jobs.delete(job.s3Upload);
    const spenders = new Set(outcome.ok ? job.joined.keys() : []);
    this.remember(job.s3Upload, { answer: outcome, spenders, spent: false });
    this.deps.logger.info('cloud.app_upload_s3', {
      cal: job.cal,
      app: job.head.app,
      size: job.head.size,
      parts: job.parts,
      outcome: outcome.ok ? 'ok' : outcome.reason,
    });
    // R12: done is told whatever the outcome, so a session that cannot take its answer is logged, never thrown past it.
    job.joined.forEach((each) => {
      try {
        each.answer({ ...outcome, rid: each.uid });
      } catch (error) {
        this.deps.logger.error('cloud.app_upload_s3_failed', { step: 'answer', app: job.head.app, error });
      }
    });
    await this.done(job, 0);
  }

  private remember(s3Upload: string, outcome: Outcome): void {
    this.outcomes.set(s3Upload, outcome);
    const oldest = this.outcomes.keys().next();
    if (this.outcomes.size > OUTCOMES_KEPT && oldest.done !== true) this.outcomes.delete(oldest.value);
  }

  /** The done route (R12, R13): once the outcome is known, again after 5, 30 and 120 s while it fails. */
  private async done(job: Job, tries: number): Promise<void> {
    const answer = await this.deps.cloud.done(job.s3Upload, new AbortController().signal);
    if (answer.kind === 'ok') return;
    const wait = RETRY_MS[tries];
    if (wait === undefined) {
      this.deps.logger.error('cloud.app_upload_s3_failed', {
        step: 'done',
        app: job.head.app,
        error: new Error(answer.detail),
      });
      return;
    }
    this.deps.logger.warn('cloud.app_upload_s3_retry', { step: 'done', tries: tries + 1, detail: answer.detail });
    await this.after(wait);
    await this.done(job, tries + 1);
  }

  /** `ms` on the schedule, or less when `signal` (the whole fetch's bound) ends first. */
  private after(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const cancel = this.deps.schedule(() => {
        signal?.removeEventListener('abort', early);
        resolve();
      }, ms);
      const early = (): void => {
        cancel();
        resolve();
      };
      signal?.addEventListener('abort', early, { once: true });
    });
  }

  /** The object fetched, opened and checked into the spool, then posted to the daemon: the upload's answer. */
  private async fetchAndTake(job: Job): Promise<AppAnswer> {
    const made = this.deps.spool.create(job.head.size);
    if (!made.ok) return diskRefusal(job.uid, job.head.size, made);
    const ready = appReady(this.deps, job.uid, job.head.app);
    const file = made.file;
    try {
      const taking = new Taking(job, file);
      const fetched = await this.fetchAll(job, taking);
      if (fetched !== undefined) return fetched;
      if (taking.sha256() !== job.head.sha256)
        return refusal(job.uid, 'mismatch', 'the image did not arrive as it was sent');
      const notReady = await ready;
      if (notReady !== undefined) return notReady;
      return await postUpload(this.deps, job.user, job.uid, job.head, () => file.stream());
    } finally {
      this.discard(job, file);
    }
  }

  /** Every try of the fetch within the whole bound: undefined once the object has opened whole, else the refusal. */
  private async fetchAll(job: Job, taking: Taking): Promise<Refusal | undefined> {
    const whole = new AbortController();
    const cancel = this.deps.schedule(() => {
      whole.abort(new Error('the fetch passed its bound'));
    }, fetchBoundMs(taking.opener.bytes));
    try {
      return await this.tries(job, taking, whole.signal, 0);
    } finally {
      cancel();
    }
  }

  private async tries(job: Job, taking: Taking, signal: AbortSignal, drops: number): Promise<Refusal | undefined> {
    const tried = await this.tryOnce(job, taking, signal);
    if (tried.kind === 'complete') return undefined;
    if (tried.kind === 'end') return tried.answer;
    const wait = RETRY_MS[drops];
    const failed = refusal(job.uid, 'fetch-failed', 'the server could not fetch the image');
    if (signal.aborted || wait === undefined) {
      this.deps.logger.warn('cloud.app_upload_s3_retry', {
        step: 'fetch',
        tries: drops + 1,
        detail: signal.aborted ? 'the fetch passed its bound' : tried.detail,
        last: true,
      });
      return failed;
    }
    this.deps.logger.warn('cloud.app_upload_s3_retry', { step: 'fetch', tries: drops + 1, detail: tried.detail });
    await this.after(wait, signal);
    // Read again after the wait: the whole bound may have passed during it.
    return passed(signal) ? failed : this.tries(job, taking, signal, drops + 1);
  }

  /** One address asked for and read from the byte held: the object whole, a drop, or the end of the upload. */
  private async tryOnce(job: Job, taking: Taking, signal: AbortSignal): Promise<Tried> {
    // Every byte came before the stream dropped: there is no address past the end to ask for (S3 would answer 416).
    if (taking.opener.received === taking.opener.bytes) return this.opened(job, taking);
    const asked = await this.deps.cloud.fetch(job.s3Upload, taking.opener.received, signal);
    if (asked.kind === 'gone') return { kind: 'end', answer: refusal(job.uid, 'gone', 'the upload is no longer held') };
    if (asked.kind === 'limit')
      return { kind: 'end', answer: refusal(job.uid, 'fetch-failed', 'the server could not fetch the image') };
    if (asked.kind === 'failed') return { kind: 'drop', detail: asked.detail };
    if (asked.bytes !== taking.opener.bytes)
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
    const got = await this.deps.get.get(
      asked.url,
      taking.opener.received,
      (chunk) => {
        taking.take(chunk);
      },
      signal,
    );
    if (got.kind === 'dropped') return { kind: 'drop', detail: got.detail };
    if (got.kind === 'stopped') return { kind: 'end', answer: this.stopped(job, got.error) };
    return this.opened(job, taking);
  }

  /** The object's every byte held: whole and an image, or `mismatch`. */
  private opened(job: Job, taking: Taking): Tried {
    try {
      taking.opener.end();
    } catch {
      return { kind: 'end', answer: refusal(job.uid, 'mismatch', 'the image did not arrive as it was sent') };
    }
    return taking.checked
      ? { kind: 'complete' }
      : { kind: 'end', answer: refusal(job.uid, 'mismatch', 'the image did not arrive as it was sent') };
  }

  /** The refusal for a reason the bytes gave to stop. */
  private stopped(job: Job, error: unknown): Refusal {
    if (error instanceof NotAnImage)
      return refusal(job.uid, 'not-an-image', 'only a PNG, JPEG or WebP image can be attached');
    if (error instanceof UploadOpenFailed)
      return refusal(job.uid, 'mismatch', 'the image did not arrive as it was sent');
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

  /** A refusal before any fetch: its caller, application, size and outcome, never its name (R15). */
  private log(cal: string, head: UploadHead, outcome: string): void {
    this.deps.logger.info('cloud.app_upload_s3', {
      cal,
      app: head.app,
      size: head.size,
      parts: partRule(head.size)?.parts ?? 0,
      outcome,
    });
  }
}
