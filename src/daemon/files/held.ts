// The files a person sent that no agent has been given yet, kept on the host (docs/plans/archive/applications.md R81a; the owner,
// 2026-12-11: "Uploading files, whether in the image application or wherever should NOT require that any team is
// running."). An upload is checked here as it arrives and kept in a folder of the daemon's own, whoever is on its channel;
// the message that names it copies it into the channel's file space just before it is posted (server.ts), once its agents
// are there. So taking a file needs no agent, container, image or VM, and a launch, a stop and a save of a team never see
// one that waits. It outlives the team's stop and the daemon's.
//
// One folder an upload, `ASHA_HOME/uploads/<channel>/<id>/`, private to the user (0700, its files 0600): `upload.json`, its
// record, written last, and its files named by their place, `0`, `1`, …. A folder still being written ends in `.part`;
// one found at a start is removed. Kept 24 hours from its arrival, or from the last message it went with; at most 100 a
// channel and 20 GB in all beside a new one, those already sent making room for it, the oldest first; and none is taken
// that would leave the disk under 1 GiB free. A file's name is logged only where it is refused, as the space logs one.

import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  NAME_PATTERN,
  UPLOAD_REFUSALS,
  type UploadManifestEntry,
  type StateAsset,
  type StateListResponse,
  type StateRemoved,
  type StateSelector,
  type UploadRefusal,
  type UploadResponse,
} from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import { BYTES_PER_GIB } from '../resources/reader.js';
import {
  BodyReader,
  drainBounds,
  readManifest,
  readUploadFile,
  SecretScan,
  UPLOAD_STALL_MS,
  type DrainOutcome,
  type OwnSecret,
  type UploadFailure,
} from './index.js';

/** How long an upload is kept past its arrival, or past the last message it went with. */
export const HELD_MS = 86_400_000;
/** The most uploads one channel keeps. */
export const HELD_MAX_UPLOADS = 100;
/** The most bytes every channel's uploads hold together beside the one being taken. */
export const HELD_MAX_BYTES = 20_000_000_000;
/** The free bytes an upload leaves on the host's disk past its own. */
export const HELD_HEADROOM_BYTES = BYTES_PER_GIB;
/** How often uploads past their time are looked for. */
const SWEEP_MS = 3_600_000;
const RECORD = 'upload.json';
const PART = '.part';
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const READ_CHUNK = 1_048_576;
const GIGABYTE = 1_000_000_000;
/** An upload's id: 16 random bytes in hex. Matches 32 `"0"`s; rejects 31 and `"A"`s. */
const ID = /^[0-9a-f]{32}$/;

/** One kept upload, as its record on the disk holds it. */
export interface HeldUpload {
  readonly id: string;
  readonly channel: string;
  /** Who sent it: the only one whose message may name it. */
  readonly user: string;
  readonly files: readonly UploadManifestEntry[];
  /** Until when it is kept, ISO 8601. */
  readonly until: string;
  /** Whether a message has gone with it. */
  readonly sent: boolean;
}

/** An upload taken, or why not, with its status; `drain` reads the rest of a refused body (portal R8b). */
export type TakeResult =
  | { readonly ok: true; readonly answer: UploadResponse }
  | {
      readonly ok: false;
      readonly reason: UploadRefusal;
      readonly status: number;
      readonly detail: string;
      readonly drain?: (closed: Promise<void>) => Promise<DrainOutcome>;
    };

export interface HeldUploadsProps {
  /** `ASHA_HOME/uploads`. */
  readonly dir: string;
  readonly logger: Logger;
  readonly clock: () => Date;
  readonly randomHex: (bytes: number) => string;
  /** asha's own secrets, refused in any upload (portal R8b). */
  readonly ownSecrets: () => readonly OwnSecret[];
  /** The free bytes of the disk holding a folder. */
  readonly free: (dir: string) => number;
}

/** Why an upload was not taken. */
interface NotTaken {
  readonly reason: UploadRefusal;
  readonly detail: string;
  readonly name?: string;
}

/** What a reset or an erase removed of one channel's uploads. */
interface Forgotten {
  readonly channel: string;
  readonly files: number;
  readonly bytes: number;
}

/** An upload being taken now. */
interface Taking {
  readonly channel: string;
  readonly user: string;
  readonly bytes: number;
  /** Its bytes on the disk so far. */
  written: number;
  /** Given its room: the next one counts it. */
  admitted: boolean;
  /** Named by a reset or an erase while it arrived: not kept. */
  forgotten: boolean;
}

/** A reset or an erase that could not remove every upload it named: they are still kept, each logged. */
class UploadsNotRemoved extends Error {
  constructor(left: number) {
    super(`${String(left)} of the uploads named could not be removed from the disk; see the daemon log`);
    this.name = 'UploadsNotRemoved';
  }
}

/** What each removal is for, as its log line says. */
type Why = 'expired' | 'room' | 'sent' | 'refused' | 'reset' | 'unfinished';

const sizeOf = (files: readonly UploadManifestEntry[]): number => files.reduce((sum, file) => sum + file.size, 0);
const gb = (bytes: number): string => `${(bytes / GIGABYTE).toFixed(2)} GB`;

/** A record read back, or undefined for anything this did not write. */
function recordOf(text: string, channel: string, id: string): HeldUpload | undefined {
  const read = JSON.parse(text) as Partial<HeldUpload> | null;
  const whole =
    read !== null &&
    read.id === id &&
    read.channel === channel &&
    typeof read.user === 'string' &&
    typeof read.until === 'string' &&
    Number.isFinite(Date.parse(read.until)) &&
    typeof read.sent === 'boolean' &&
    Array.isArray(read.files);
  return whole ? (read as HeldUpload) : undefined;
}

export class HeldUploads {
  private readonly held = new Map<string, HeldUpload>();
  /** The bytes of each upload being taken now: the disk and the bound hold them too. */
  private readonly taking = new Map<string, Taking>();
  /** The uploads a message is copying now, by id: never removed to make room. */
  private readonly reading = new Map<string, number>();
  private sweeping: NodeJS.Timeout | undefined;
  private stopped = false;
  /** A record's temporaries so far: two messages may go with one upload at once. */
  private records = 0;

  constructor(private readonly props: HeldUploadsProps) {}

  /** The uploads of earlier runs read back, a folder that holds none removed; then those past their time, each hour. */
  async start(): Promise<void> {
    await mkdir(this.props.dir, { recursive: true, mode: DIR_MODE });
    await this.load();
    await this.sweep();
    this.sweeping = setInterval(() => {
      void this.sweep();
    }, SWEEP_MS);
    this.sweeping.unref();
  }

  /** The uploads on the disk read back alone, making nothing: for a reset with no daemon running. */
  async load(): Promise<void> {
    const channels = await readdir(this.props.dir, { withFileTypes: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    for (const channel of channels)
      if (channel.isDirectory())
        for (const id of await readdir(join(this.props.dir, channel.name))) await this.readBack(channel.name, id);
  }

  /** Saved state's listing with what is kept here, a line a channel (agent-persistence R5). */
  listedWith(saved: StateListResponse): StateListResponse {
    const of = Map.groupBy(this.held.values(), (each) => each.channel);
    const assets = [...of].map(([channel, each]): StateAsset => ({
      kind: 'channel',
      identity: channel,
      asset: 'uploads',
      bytes: each.reduce((sum, one) => sum + sizeOf(one.files), 0),
      savedAt: new Date(Math.max(...each.map((one) => Date.parse(one.until))) - HELD_MS).toISOString(),
      full: false,
      tainted: false,
    }));
    const bytes = assets.reduce((sum, each) => sum + each.bytes, 0);
    return { ...saved, assets: [...saved.assets, ...assets], totalBytes: saved.totalBytes + bytes };
  }

  /** What a reset of saved state removes of these (agent-persistence R5): a channel's, or all; never for one agent's. */
  async reset(selector: StateSelector): Promise<StateRemoved[]> {
    if ('channel' in selector && selector.name !== undefined) return [];
    const gone = await this.forget('all' in selector ? {} : { channel: selector.channel });
    return gone.map(({ channel, bytes }) => ({ kind: 'channel', identity: channel, asset: 'uploads', bytes }));
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.sweeping);
  }

  private async readBack(channel: string, id: string): Promise<void> {
    const dir = join(this.props.dir, channel, id);
    try {
      const record = ID.test(id) ? recordOf(await readFile(join(dir, RECORD), 'utf8'), channel, id) : undefined;
      if (record !== undefined) {
        this.held.set(id, record);
        return;
      }
      // An upload the daemon's stop cut, or a record of another form: nothing a message could name.
      this.props.logger.warn('uploads.unfinished_removed', { channel });
    } catch (error) {
      this.props.logger.error('uploads.unreadable_removed', { channel, error });
    }
    await this.removed(dir, channel, 'unfinished');
  }

  /** A folder removed; one that cannot be is logged, never thrown: the next start finds it again. */
  private async removed(dir: string, channel: string, why: Why): Promise<boolean> {
    try {
      // Again where a message's record is written into it meanwhile.
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return true;
    } catch (error) {
      this.props.logger.error('files.held_remove_failed', { channel, why, error });
      return false;
    }
  }

  /** One message's files taken from a request's body (agent-files R3a's form and checks), or why not. */
  async take(props: {
    readonly channel: string;
    readonly user: string;
    readonly body: AsyncIterable<Uint8Array>;
  }): Promise<TakeResult> {
    const { channel } = props;
    const refuse = (reason: UploadRefusal, detail: string, name?: string) => {
      this.props.logger.error('files.refused', { channel, reason, name: name ?? null, error: new Error(detail) });
      return { ok: false, reason, status: UPLOAD_REFUSALS[reason], detail } as const;
    };
    if (this.stopped) return refuse('stopping', 'the daemon is stopping');
    if (!NAME_PATTERN.test(channel)) throw new Error(`take: ${JSON.stringify(channel)} is not a channel name`);
    const scan = new SecretScan(this.props.ownSecrets());
    const body = new BodyReader(props.body);
    const manifest = await readManifest(body);
    const bytes = manifest.ok ? sizeOf(manifest.files) : 0;
    const refuseRead = (reason: UploadRefusal, detail: string, name?: string): TakeResult => ({
      ...refuse(reason, detail, name),
      drain: (closed) => this.drain(channel, UPLOAD_REFUSALS[reason], body, closed, bytes),
    });
    if (!manifest.ok) return refuseRead(manifest.reason, manifest.detail, manifest.name);
    const id = this.props.randomHex(16);
    const taking: Taking = { channel, user: props.user, bytes, written: 0, admitted: false, forgotten: false };
    this.taking.set(id, taking);
    try {
      const full = await this.makeRoom(taking);
      if (full !== undefined) return refuseRead(full.reason, full.detail);
      const failure = await this.write(taking, id, manifest.files, body, scan);
      if (failure !== undefined) return refuseRead(failure.reason, failure.detail, failure.name);
      this.props.logger.info('files.held', { channel, files: manifest.files.length, bytes });
      return { ok: true, answer: { upload: id, files: manifest.files } };
    } finally {
      this.taking.delete(id);
    }
  }

  /** The rest of a refused upload's body, read and discarded within its bounds, and logged (portal R8b). */
  private async drain(
    channel: string,
    status: number,
    body: BodyReader,
    closed: Promise<void>,
    named: number,
  ): Promise<DrainOutcome> {
    const { outcome, bytes } = await body.drain({ ...drainBounds(named), stopping: () => this.stopped, closed });
    this.props.logger[outcome === 'ended' ? 'info' : 'warn']('files.body_drained', { channel, status, bytes, outcome });
    return outcome;
  }

  /** The uploads already sent, the first to go first, that nothing is reading: what makes room for a new one. */
  private spare(): HeldUpload[] {
    return [...this.held.values()]
      .filter((each) => each.sent && !this.reading.has(each.id))
      .toSorted((a, b) => Date.parse(a.until) - Date.parse(b.until));
  }

  /** Room for `bytes` more of `channel`, made by removing sent uploads; or why there is none, in words to act on. */
  private async makeRoom(taking: Taking): Promise<NotTaken | undefined> {
    await this.sweep();
    const { channel, bytes } = taking;
    const others = (): Taking[] => [...this.taking.values()].filter((each) => each.admitted);
    const count = (): number => [...this.held.values(), ...others()].filter((each) => each.channel === channel).length;
    const total = (): number =>
      [...this.held.values()].reduce((sum, each) => sum + sizeOf(each.files), 0) +
      others().reduce((sum, each) => sum + each.bytes, 0);
    // Past what those arriving now have still to write.
    const free = (): number =>
      this.props.free(this.props.dir) - others().reduce((sum, each) => sum + each.bytes - each.written, 0);
    const needed = bytes + HELD_HEADROOM_BYTES;
    for (const each of this.spare()) {
      const crowded = count() >= HELD_MAX_UPLOADS && each.channel === channel;
      if (crowded || total() > HELD_MAX_BYTES || free() < needed) await this.remove(each, 'room');
    }
    if (count() >= HELD_MAX_UPLOADS)
      return {
        reason: 'too_many_uploads',
        detail: `${String(HELD_MAX_UPLOADS)} files sent to channel ${channel} wait for a message: send or wait a day for one to go`,
      };
    if (total() > HELD_MAX_BYTES)
      return {
        reason: 'space_bytes',
        detail: `the files waiting on this server for a message hold ${gb(total())}, and it keeps at most ${gb(HELD_MAX_BYTES)}: send some, or wait a day for them to go`,
      };
    if (free() < needed)
      return {
        reason: 'space_bytes',
        detail: `the server's disk has ${gb(free())} free, and taking this ${gb(bytes)} upload needs ${gb(needed)}: free some space on it and try again`,
      };
    taking.admitted = true;
    return undefined;
  }

  /** The files written and checked as they arrive, then the record, then the folder given its name; or why not, undone. */
  private async write(
    taking: Taking,
    id: string,
    files: readonly UploadManifestEntry[],
    body: BodyReader,
    scan: SecretScan,
  ): Promise<NotTaken | undefined> {
    const { channel, user } = taking;
    const dir = join(this.props.dir, channel, id);
    const part = `${dir}${PART}`;
    let done = false;
    try {
      await mkdir(part, { recursive: true, mode: DIR_MODE });
      for (const [i, file] of files.entries()) {
        const failure = await this.writeOne(join(part, String(i)), file, body, scan, taking);
        if (failure !== undefined) return failure;
      }
      const extra = await body.take(1);
      if (extra === 'stalled')
        return { reason: 'body_stalled', detail: `no body bytes for ${String(UPLOAD_STALL_MS)} ms` };
      if (extra !== 'end') return { reason: 'body_long', detail: 'the body holds more bytes than its manifest names' };
      if (this.stopped) return { reason: 'stopping', detail: 'the daemon is stopping' };
      const record: HeldUpload = { id, channel, user, files, until: this.later(), sent: false };
      await writeFile(join(part, RECORD), JSON.stringify(record), { mode: FILE_MODE });
      await rename(part, dir);
      this.held.set(id, record);
      done = true;
      if (!taking.forgotten) return undefined;
      await this.remove(record, 'reset');
      return {
        reason: 'copy_failed',
        detail: `the files sent to channel ${channel} were removed while this one arrived: send it again`,
      };
    } catch (error) {
      this.props.logger.error('files.hold_failed', { channel, error });
      return { reason: 'copy_failed', detail: `the server could not write the file: ${(error as Error).message}` };
    } finally {
      if (!done) await this.removed(part, channel, 'unfinished');
    }
  }

  private async writeOne(
    path: string,
    file: UploadManifestEntry,
    body: BodyReader,
    scan: SecretScan,
    taking: Taking,
  ): Promise<UploadFailure | undefined> {
    const box: { failure: UploadFailure | undefined } = { failure: undefined };
    const out = await open(path, 'wx', FILE_MODE);
    try {
      for await (const chunk of readUploadFile(file, body, scan.file(), box)) {
        await out.writeFile(chunk);
        taking.written += chunk.length;
      }
    } finally {
      await out.close();
    }
    return box.failure;
  }

  private later(): string {
    return new Date(this.props.clock().getTime() + HELD_MS).toISOString();
  }

  /**
   * The upload `id` for a message of `user` on `channel`, or undefined: not kept, another channel's, or another person's.
   * One that is being read, or that a prompt held for its team keeps (chat step 10, R47), is found past its day: it is not
   * removed under whoever holds it, and the next prompt that names it needs it.
   */
  async find(channel: string, user: string | undefined, id: string): Promise<HeldUpload | undefined> {
    const found = this.held.get(id);
    if (found === undefined || found.channel !== channel || found.user !== user) return undefined;
    if (Date.parse(found.until) > this.props.clock().getTime() || this.reading.has(id)) return found;
    await this.remove(found, 'expired');
    return undefined;
  }

  /**
   * The upload as the request it came in (agent-files R3a): its manifest's line, then its files' bytes, for the space's
   * own upload to check again and copy in. Kept from removal while it is read: whoever stops reading before its end
   * returns it, or it is kept for good.
   */
  async *body(upload: HeldUpload): AsyncGenerator<Uint8Array, void, undefined> {
    const { id, channel, files } = upload;
    const letGo = this.keep(upload);
    try {
      yield Buffer.from(`${JSON.stringify(files)}\n`, 'utf8');
      for (const i of files.keys())
        for await (const chunk of createReadStream(join(this.props.dir, channel, id, String(i)), {
          highWaterMark: READ_CHUNK,
        }))
          yield chunk as Uint8Array;
    } finally {
      letGo();
    }
  }

  /**
   * The upload kept from removal until the returned function is called, once (docs/plans/chat.md step 10, R47): a prompt
   * held for its application's team to start keeps its attachment as its own, so its expiry, a sweep or the making of room
   * for another cannot take it before the prompt is posted. As much as {@link body}'s own read of it is, and counted with
   * it. A reset or an erase still removes it, and the prompt is then told its file could not be given.
   */
  keep(upload: HeldUpload): () => void {
    const { id } = upload;
    this.reading.set(id, (this.reading.get(id) ?? 0) + 1);
    let kept = true;
    return () => {
      if (!kept) return;
      kept = false;
      const left = (this.reading.get(id) ?? 1) - 1;
      if (left === 0) this.reading.delete(id);
      else this.reading.set(id, left);
    };
  }

  /** Whether anything `user` sent `channel` is kept, or arriving. */
  holds(channel: string, user: string): boolean {
    return [...this.held.values(), ...this.taking.values()].some(
      (each) => each.channel === channel && each.user === user,
    );
  }

  /** A message went with it: kept another day for the next one (applications R82), or with `once`, gone. */
  async went(upload: HeldUpload, once: boolean): Promise<void> {
    if (once) {
      await this.remove(upload, 'sent');
      return;
    }
    if (!this.held.has(upload.id)) return;
    const record: HeldUpload = { ...upload, until: this.later(), sent: true };
    this.held.set(upload.id, record);
    const path = join(this.props.dir, upload.channel, upload.id, RECORD);
    this.records += 1;
    const written = `${path}.${String(this.records)}${PART}`;
    await writeFile(written, JSON.stringify(record), { mode: FILE_MODE });
    await rename(written, path);
  }

  /** A message that named it was refused, on a channel where it goes with one message alone. */
  async refused(upload: HeldUpload): Promise<void> {
    await this.remove(upload, 'refused');
  }

  /**
   * The uploads a reset or an erase names removed (agent-persistence R5, R16), all, a channel's, or one person's on it,
   * one arriving now among them: what went, a line a channel. UploadsNotRemoved when any is still on the disk.
   */
  async forget(named: { readonly channel?: string; readonly user?: string }): Promise<Forgotten[]> {
    const is = (one: { readonly channel: string; readonly user: string }): boolean =>
      (named.channel === undefined || one.channel === named.channel) &&
      (named.user === undefined || one.user === named.user);
    for (const each of this.taking.values()) if (is(each)) each.forgotten = true;
    const gone = new Map<string, Forgotten>();
    let left = 0;
    for (const one of [...this.held.values()].filter(is)) {
      if (!(await this.remove(one, 'reset'))) {
        left += 1;
        continue;
      }
      const before = gone.get(one.channel) ?? { channel: one.channel, files: 0, bytes: 0 };
      gone.set(one.channel, {
        channel: one.channel,
        files: before.files + one.files.length,
        bytes: before.bytes + sizeOf(one.files),
      });
    }
    if (left > 0) throw new UploadsNotRemoved(left);
    return [...gone.values()];
  }

  private async sweep(): Promise<void> {
    const now = this.props.clock().getTime();
    for (const each of [...this.held.values()])
      if (Date.parse(each.until) <= now && !this.reading.has(each.id)) await this.remove(each, 'expired');
  }

  /** Forgotten at once, so no message can name it, then its folder removed; kept again, for the next sweep, if it cannot be. */
  private async remove(upload: HeldUpload, why: Why): Promise<boolean> {
    const { id, channel, files } = upload;
    if (!this.held.delete(id)) return true;
    if (!(await this.removed(join(this.props.dir, channel, id), channel, why))) {
      this.held.set(id, upload);
      return false;
    }
    this.props.logger.info('files.held_removed', { channel, files: files.length, bytes: sizeOf(files), why });
    return true;
  }
}
