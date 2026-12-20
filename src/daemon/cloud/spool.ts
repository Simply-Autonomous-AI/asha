// The files a picture is held in while it crosses the encrypted session (docs/plans/archive/applications.md R81 and R94, as
// amended 2026-12-07: the owner's "it should not have any such limit. Some phones take photos at up to 200 MBs."): an
// upload's parts are written here as they arrive and posted to the daemon from here, and a read's file is fetched
// from the daemon to here and sent from here piece by piece. Nothing of either is held in memory but the one part or
// piece in flight, so a file of any size costs the daemon's memory nothing more than a small one.
//
// One folder, `ASHA_HOME/cloud/spool`, private to the user, emptied when the relay starts: a file there is only ever
// one an upload or a read of this daemon run holds, removed at its end. Before a file is begun the disk that holds the
// folder is asked for its free bytes, and a file that would leave less than SPOOL_HEADROOM_BYTES free is not begun:
// the caller says so in plain words, the only refusal a size can meet. Every call is synchronous: one part of at most
// 80,000 bytes or one piece of at most 45,000, a few times a second, never a wait without a bound.

import { randomBytes } from 'node:crypto';
import { closeSync, createReadStream, mkdirSync, openSync, readSync, rmSync, statfsSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { BYTES_PER_GIB } from '../resources/reader.js';

/** The free bytes a spooled file leaves on its disk past its own: 1 GiB, so the daemon's logs and state still fit. */
export const SPOOL_HEADROOM_BYTES = BYTES_PER_GIB;
/** The bytes one read of a spooled file's stream takes, as it is posted to the daemon. */
const STREAM_CHUNK = 1_048_576;
/** A spooled file's name: 16 random hex characters. */
const NAME_BYTES = 8;
/** The folder's mode and a file's: the user's alone. */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** Why a file could not be begun: the disk's free bytes, and the bytes the file and the headroom need. */
export interface SpoolRefusal {
  readonly ok: false;
  readonly free: number;
  readonly needed: number;
}

/** One file in the spool: written in order, read at any place, removed by `discard`. */
export interface SpoolFile {
  /** The bytes written so far. */
  readonly written: number;
  /** Writes `bytes` after every byte before them. Throws as the file system does (a full disk among them). */
  append(bytes: Uint8Array): void;
  /** `length` bytes from `at`, or fewer where the file ends first. */
  read(at: number, length: number): Buffer;
  /** The whole file from its start, in chunks of at most 1 MiB. */
  stream(): AsyncIterable<Uint8Array>;
  /** Closes and removes the file; a second call does nothing. */
  discard(): void;
}

/** The spool, as an upload and a read use it. */
export interface Spool {
  /**
   * Whether the disk has room for a file of `size` bytes and the headroom, read now, without making one: the direct
   * upload's `check`, which holds no file (the web plan direct-uploads.md R4).
   */
  room(size: number): { readonly ok: true } | SpoolRefusal;
  /** A new, empty file for `size` bytes, or why the disk cannot take them. */
  create(size: number): { readonly ok: true; readonly file: SpoolFile } | SpoolRefusal;
}

/** The free bytes of the disk holding `dir`, as `statfs` gives them to an unprivileged user. */
export function diskFree(dir: string): number {
  const stats = statfsSync(dir);
  return stats.bavail * stats.bsize;
}

/** The spool in one folder on the host's disk. */
export class DiskSpool implements Spool {
  constructor(
    private readonly dir: string,
    /** The free bytes of the disk holding a folder: {@link diskFree}, a stand-in in a test. */
    private readonly free: (dir: string) => number = diskFree,
  ) {}

  /** Every file an earlier run left, removed, and the folder made again: called once as the relay starts. */
  sweep(): void {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true, mode: DIR_MODE });
  }

  room(size: number): { readonly ok: true } | SpoolRefusal {
    mkdirSync(this.dir, { recursive: true, mode: DIR_MODE });
    const free = this.free(this.dir);
    const needed = size + SPOOL_HEADROOM_BYTES;
    return free < needed ? { ok: false, free, needed } : { ok: true };
  }

  create(size: number): { readonly ok: true; readonly file: SpoolFile } | SpoolRefusal {
    const room = this.room(size);
    if (!room.ok) return room;
    const path = join(this.dir, randomBytes(NAME_BYTES).toString('hex'));
    return { ok: true, file: new DiskSpoolFile(path, openSync(path, 'wx+', FILE_MODE)) };
  }
}

class DiskSpoolFile implements SpoolFile {
  written = 0;
  private open = true;

  constructor(
    private readonly path: string,
    private readonly fd: number,
  ) {}

  append(bytes: Uint8Array): void {
    this.writeFrom(bytes, 0);
    this.written += bytes.length;
  }

  read(at: number, length: number): Buffer {
    const buffer = Buffer.alloc(Math.max(0, Math.min(length, this.written - at)));
    this.readInto(buffer, at, 0);
    return buffer;
  }

  /** `bytes` from `from` on, written after the file's bytes, again for what a short write left. */
  private writeFrom(bytes: Uint8Array, from: number): void {
    if (from >= bytes.length) return;
    const n = writeSync(this.fd, bytes, from, bytes.length - from, this.written + from);
    this.writeFrom(bytes, from + n);
  }

  /** `buffer` filled from the file's byte `at`, its own `got` bytes already read, again for what a short read left. */
  private readInto(buffer: Buffer, at: number, got: number): void {
    if (got >= buffer.length) return;
    const n = readSync(this.fd, buffer, got, buffer.length - got, at + got);
    if (n === 0) throw new Error(`the spooled file ended at ${String(at + got)} of its ${String(this.written)} bytes`);
    this.readInto(buffer, at, got + n);
  }

  stream(): AsyncIterable<Uint8Array> {
    // Its own descriptor, closed by the stream: a discard while it is read does not cut it from under it.
    return createReadStream(this.path, { start: 0, end: Math.max(0, this.written - 1), highWaterMark: STREAM_CHUNK });
  }

  discard(): void {
    if (!this.open) return;
    this.open = false;
    closeSync(this.fd);
    rmSync(this.path, { force: true });
  }
}
