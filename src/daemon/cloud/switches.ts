// The `switches` frame's sender (docs/plans/archive/cloud-connect-all.md R12 to R14): what `asha --cloud` stored for this
// binding, told to each console session of the server's owner once after its `caps` and again when a reading differs
// from what that session was last sent, so the website can say which feature is off and the command that turns it on
// without first asking for the thing the switch guards. An operator's session is told nothing: an invited person
// learns no more of the owner's settings than sharing's statements say. It wraps the channels' hook, so the sessions
// know nothing of it; the frame is its own kind, and `caps` is unchanged.
//
// Beyond the eleven fields, the reader also reads `hardware` and `usage` and the `unread` bitmask of the sources that
// rejected (settings-state.ts); each session is sent them, together, only where its page named `settings` (R15, R16).
//
// The switches are read every 5 seconds while an owner's session is open, from the files the commands write and from
// what the relay already holds. One that cannot be read is sent as off, never guessed on, and logged
// (`cloud.switches_unreadable`) once for each change in which of them cannot be read.

import type { Logger } from '../log.js';
import type { Schedule } from '../refusal-log/index.js';
import type { FilesHook } from './channel-relay.js';
import type { Switches } from './relay-frames.js';
import type { ChannelHook, ChannelSession } from './relay-sessions.js';
import { shapeSwitches, unreadMask, type SettingSource } from './settings-state.js';

/** How often the switches are read again while an owner's session is open (R12). */
export const SWITCHES_READ_MS = 5_000;

/** Where each switch is read from; any of them may reject, and is then off (R14). */
export interface SwitchSources {
  readonly telemetry: () => boolean | Promise<boolean>;
  readonly sharing: () => boolean | Promise<boolean>;
  /** The channels' mode in force: off without the current agreement. */
  readonly channels: () => Switches['channels'] | Promise<Switches['channels']>;
  /** The files switch on with the current files text agreed. */
  readonly files: () => boolean | Promise<boolean>;
  readonly apps: () => boolean | Promise<boolean>;
  readonly inference: () => boolean | Promise<boolean>;
  /** Whether the thumbnail maker is available now (files-tab-redesign R29): the host answers a thumbnail read. */
  readonly thumbs: () => boolean | Promise<boolean>;
  /** Whether the relay answers the owner's delete and rename: it was given a files hook (files-delete-rename R8). */
  readonly manage: () => boolean | Promise<boolean>;
  /**
   * Whether the host takes an image uploaded to S3 by one presigned PUT (the web plan direct-uploads.md, `amend-sdk`,
   * step 10): the mint's answer carried `uploads: true` and a `bucket`, and the channels' mode in force is `on`.
   */
  readonly s3put: () => boolean | Promise<boolean>;
  /** FM-E04 R14: whether the hardware notice in force is agreed for the bound host id. */
  readonly hardware: () => boolean | Promise<boolean>;
  /** FM-E04 R14: the agreement text in force for the usage figures while they may be reported, else 0. */
  readonly usage: () => number | Promise<number>;
}

const FLAGS = ['telemetry', 'sharing', 'files', 'apps', 'inference', 'thumbs', 'manage', 's3put'] as const;

/**
 * direct-uploads, `amend-sdk` step 10: `s3put` is on exactly when the mint offered `uploads` and named a bucket, and the channels' mode in
 * force is `on`.
 */
export function directReady(
  grant: () => { readonly uploads: boolean; readonly bucket: string | undefined },
  mode: () => Promise<Switches['channels']>,
): () => Promise<boolean> {
  return async () => {
    const { uploads, bucket } = grant();
    return uploads && bucket !== undefined && (await mode()) === 'on';
  };
}

/** files-delete-rename R8: `manage` is on exactly when the relay is given the uploader as its files hook. */
export function manageReady(files: FilesHook | undefined): () => boolean {
  return () => files !== undefined;
}
type Flag = (typeof FLAGS)[number];

/** One source read: its value, or the error that made it off. */
async function readOne<T>(read: () => T | Promise<T>): Promise<{ readonly value: T } | { readonly error: unknown }> {
  try {
    return { value: await read() };
  } catch (error) {
    return { error };
  }
}

/** One flag read: on only where it was read and is on. */
async function readFlag(
  sources: SwitchSources,
  name: Flag,
): Promise<{ readonly name: Flag; readonly on: boolean; readonly error?: unknown }> {
  const read = await readOne(sources[name]);
  return 'value' in read ? { name, on: read.value } : { name, on: false, error: read.error };
}

/**
 * A reader of every switch (R12, R14). `live` is always true: the frame is only ever sent in an open session. A source
 * that rejects reads as off and is logged when the set of unreadable switches changes, with the first one's error.
 */
export function switchesReader(sources: SwitchSources, logger: Logger): () => Promise<Switches> {
  const last = { unreadable: '' };
  return async () => {
    const [mode, flags] = await Promise.all([
      readOne(sources.channels),
      Promise.all(FLAGS.map((name) => readFlag(sources, name))),
    ]);
    const [hardware, usage] = await Promise.all([readOne(sources.hardware), readOne(sources.usage)]);
    const failed: { readonly name: SettingSource; readonly error: unknown }[] = [
      ...('error' in mode ? [{ name: 'channels' as const, error: mode.error }] : []),
      ...flags.flatMap((each) => ('error' in each ? [{ name: each.name, error: each.error }] : [])),
      ...('error' in hardware ? [{ name: 'hardware' as const, error: hardware.error }] : []),
      ...('error' in usage ? [{ name: 'usage' as const, error: usage.error }] : []),
    ];
    const names = failed.map((each) => each.name).join(',');
    const [first] = failed;
    if (names !== last.unreadable && first !== undefined)
      logger.error('cloud.switches_unreadable', { error: first.error, switches: names });
    last.unreadable = names;
    const on = (name: Flag): boolean => flags.some((each) => each.name === name && each.on);
    return {
      live: true,
      telemetry: on('telemetry'),
      sharing: on('sharing'),
      files: on('files'),
      apps: on('apps'),
      inference: on('inference'),
      thumbs: on('thumbs'),
      manage: on('manage'),
      s3put: on('s3put'),
      reuse: true,
      channels: 'value' in mode ? mode.value : 'off',
      hardware: 'value' in hardware && hardware.value,
      usage: 'value' in usage ? usage.value : 0,
      unread: unreadMask(failed.map((each) => each.name)),
    };
  };
}

export interface SwitchesDeps {
  /** The channels' relay, told everything first, exactly as before. */
  readonly inner: ChannelHook;
  /** Every switch as the relay acts on it; never rejects ({@link switchesReader}). */
  readonly read: () => Promise<Switches>;
  readonly schedule: Schedule;
  readonly logger: Logger;
}

/** The channels' hook, with the `switches` frame sent to each owner's session (R12). */
export class SwitchesHook implements ChannelHook {
  /** Each owner's open session. */
  private readonly sessions = new Map<string, ChannelSession>();
  /** The frame each was last sent, as JSON. */
  private readonly sent = new Map<string, string>();
  private cancel: (() => void) | undefined;
  private reading = false;
  private again = false;

  constructor(private readonly deps: SwitchesDeps) {}

  opened(session: ChannelSession): void {
    this.deps.inner.opened(session);
    if (session.role !== 'owner') return;
    this.sessions.set(session.sid, session);
    void this.tell();
  }

  heard(sid: string): void {
    this.deps.inner.heard(sid);
  }

  frame(sid: string, frame: Parameters<ChannelHook['frame']>[1], n: number): void {
    this.deps.inner.frame(sid, frame, n);
  }

  closed(sid: string): void {
    this.sessions.delete(sid);
    this.sent.delete(sid);
    if (this.sessions.size === 0) {
      this.cancel?.();
      this.cancel = undefined;
    }
    this.deps.inner.closed(sid);
  }

  /**
   * Reads the switches, sends them to each session whose last frame differs, and reads again in 5 seconds; a session
   * that opens while a reading is in flight is told by one more reading right after it.
   */
  private async tell(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    this.cancel?.();
    this.cancel = undefined;
    try {
      const switches = await this.deps.read();
      [...this.sessions.values()]
        .map((each) => ({ each, shaped: shapeSwitches(switches, each.reads()) }))
        .map((one) => ({ ...one, text: JSON.stringify(one.shaped) }))
        // R16: each session's last frame is compared as shaped for it.
        .filter((one) => this.sent.get(one.each.sid) !== one.text)
        // False when the session closed meanwhile: its `closed` forgets it.
        .filter((one) => one.each.send({ kind: 'switches', switches: one.shaped }))
        .forEach((one) => this.sent.set(one.each.sid, one.text));
    } catch (error) {
      this.deps.logger.error('cloud.switches_send_failed', { error });
    } finally {
      this.reading = false;
      this.next();
    }
  }

  /** After a reading: another at once where a session opened meanwhile, else in 5 seconds while one is open. */
  private next(): void {
    if (this.again) {
      this.again = false;
      void this.tell();
    } else if (this.sessions.size > 0)
      this.cancel = this.deps.schedule(() => {
        this.cancel = undefined;
        void this.tell();
      }, SWITCHES_READ_MS);
  }
}
