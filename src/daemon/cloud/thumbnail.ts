// The thumbnail maker (web plan cloud-connect-artifacts R30, R40, R42; the owner's answer to web-cc4-thumbnail-build,
// 2026-11-28). A thumbnail of a returned picture is made only inside asha's VM, in one container of the image
// images/thumbnailer (sharp, every libvips loader blocked but the one named), started with no network, a read-only
// root, no mount, no capability and bounds, given the one file on standard input. The host decides the format from
// the file's own first bytes, never from the agent's name for it, and accepts back only a JPEG within the limits,
// read from its frame header without decoding it. Whatever goes wrong, there is no thumbnail and a logged code:
// the file's upload never waits on it or fails with it. The runner that starts the container is injected; this
// module starts no program of its own.

import type { Logger } from '../log.js';

/** The four formats, named as the image's program takes them. */
export type ThumbnailFormat = 'jpeg' | 'png' | 'gif' | 'webp';

/** The declared types a thumbnail is tried for, and the format each must prove by its signature (R40). */
const DECLARED: Readonly<Record<string, ThumbnailFormat>> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** The repository of the thumbnail image; the daemon runs it only by its exact digest tag (R42). */
export const THUMBNAIL_REPOSITORY = 'asha-image-thumbnailer';

/** Its tag, `asha-image-thumbnailer:<64 hex>`: "asha-image-thumbnailer:ab12…" matches, ":latest" does not. */
const TAG_PATTERN = /^asha-image-thumbnailer:[0-9a-f]{64}$/;

/** A file over 50 MB gets no thumbnail (Thumbnails); a thumbnail read's source is read to it (applications R124). */
export const THUMBNAIL_MAX_INPUT_BYTES = 50 * 1024 * 1024;
/** A thumbnail is at most 100 KB; one byte more is read so that an overflow is seen (R42). */
const MAX_THUMBNAIL_BYTES = 102_400;
/** The longer side, in pixels (R30). */
const MAX_SIDE = 320;
/** One container's bound, measured by the runner, which removes it then (R30, R42). */
const TIMEOUT_MS = 10_000;
/** The first quality, and the one retry's (R30). */
const QUALITIES = [80, 50] as const;

/** The flags of R42, in the order the container is started with them (A18). */
export const THUMBNAIL_FLAGS: readonly string[] = [
  '--rm',
  '-i',
  '--pull',
  'never',
  '--network',
  'none',
  '--read-only',
  '--user',
  '1000:1000',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--memory',
  '256m',
  '--memory-swap',
  '256m',
  '--cpus',
  '1',
  '--pids-limit',
  '32',
];

/** How one container ended: its exit code and standard output (cut at the bound), or past its time and removed. */
export type ThumbnailRun =
  | { readonly kind: 'exited'; readonly code: number; readonly stdout: Buffer; readonly overflow: boolean }
  | { readonly kind: 'timeout' };

/** Starts `docker <args>` in asha's VM with `input` on standard input, bounded and removed at `timeoutMs`. */
export interface ThumbnailRunner {
  run(args: readonly string[], input: Uint8Array, maxStdoutBytes: number, timeoutMs: number): Promise<ThumbnailRun>;
}

export interface ThumbnailDeps {
  /** The thumbnail image's exact tag, or null when the VM is not running or the image is not built. */
  readonly image: () => Promise<string | null>;
  readonly runner: ThumbnailRunner;
  readonly logger: Logger;
  /** A fresh container name. */
  readonly name: () => string;
}

/** The file: its host id, declared type, size, and its bytes read through the daemon's file-serving function. */
export interface ThumbnailInput {
  readonly id: string;
  readonly type: string;
  readonly size: number;
  readonly read: () => Promise<Uint8Array>;
}

export type ThumbnailResult =
  { readonly kind: 'made'; readonly jpeg: Buffer } | { readonly kind: 'none'; readonly code: string };

/** The maker as its users are given it: one file's thumbnail, or none (`makeThumbnail` over the daemon's hooks). */
export type ThumbnailMaker = (input: ThumbnailInput) => Promise<ThumbnailResult>;

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0): boolean =>
  bytes.length >= at + prefix.length && prefix.every((byte, i) => bytes[at + i] === byte);
const ascii = (text: string): number[] => [...Buffer.from(text, 'latin1')];

/** The format the first 12 bytes prove for the declared type (R40), or null: a mismatch, or not one of the four. */
export function signatureFormat(type: string, head: Uint8Array): ThumbnailFormat | null {
  const format = DECLARED[type];
  if (format === undefined) return null;
  const proven: Record<ThumbnailFormat, boolean> = {
    png: startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    jpeg: startsWith(head, [0xff, 0xd8, 0xff]),
    gif: startsWith(head, ascii('GIF87a')) || startsWith(head, ascii('GIF89a')),
    webp: startsWith(head, ascii('RIFF')) && startsWith(head, ascii('WEBP'), 8),
  };
  return proven[format] ? format : null;
}

/** The container's argument list: R42's flags, a fresh name, the exact digest tag, then the format and quality. */
export function containerArgs(tag: string, name: string, format: ThumbnailFormat, quality: number): string[] {
  if (!TAG_PATTERN.test(tag)) throw new Error(`the thumbnail image must be run by its digest tag, not ${tag}`);
  return [
    'run',
    ...THUMBNAIL_FLAGS.slice(0, 2),
    '--name',
    name,
    ...THUMBNAIL_FLAGS.slice(2),
    tag,
    format,
    String(quality),
  ];
}

/** The start-of-frame markers that carry a JPEG's size: SOF0 to SOF15 but DHT (C4), JPG (C8) and DAC (CC). */
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** A JPEG's width and height from its frame header, walking the markers without decoding; null when there is none. */
export function jpegSize(bytes: Buffer): { readonly width: number; readonly height: number } | null {
  if (!startsWith(bytes, [0xff, 0xd8])) return null;
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes.readUInt8(at + 1);
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = bytes.readUInt16BE(at + 2);
    if (SOF.has(marker)) {
      if (at + 9 > bytes.length) return null;
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    at += 2 + length;
  }
  return null;
}

/** What one container's result is: a JPEG within the limits, or the code saying why not, and whether to retry. */
function judge(run: ThumbnailRun): ThumbnailResult {
  if (run.kind === 'timeout') return { kind: 'none', code: 'timeout' };
  // A container that printed past the bound was ended by the runner, so its exit code says nothing more than this.
  if (run.overflow) return { kind: 'none', code: 'over_size' };
  if (run.code !== 0) return { kind: 'none', code: `exit_${String(run.code)}` };
  if (!startsWith(run.stdout, [0xff, 0xd8, 0xff])) return { kind: 'none', code: 'not_jpeg' };
  if (run.stdout.length > MAX_THUMBNAIL_BYTES) return { kind: 'none', code: 'over_size' };
  const size = jpegSize(run.stdout);
  if (size === null) return { kind: 'none', code: 'no_frame' };
  if (size.width > MAX_SIDE || size.height > MAX_SIDE) return { kind: 'none', code: 'over_side' };
  return { kind: 'made', jpeg: run.stdout };
}

/** One thumbnail, or none with a logged code (R30); never throws for anything the file or the container does. */
export async function makeThumbnail(deps: ThumbnailDeps, file: ThumbnailInput): Promise<ThumbnailResult> {
  const none = (code: string): ThumbnailResult => {
    deps.logger.warn('cloud.thumbnail_none', { id: file.id, size: file.size, code });
    return { kind: 'none', code };
  };
  if (DECLARED[file.type] === undefined) return none('not_image_type');
  if (file.size > THUMBNAIL_MAX_INPUT_BYTES) return none('input_too_large');
  try {
    const bytes = await file.read();
    const format = signatureFormat(file.type, bytes.subarray(0, 12));
    if (format === null) return none('signature_mismatch');
    const tag = await deps.image();
    if (tag === null) return none('unavailable');
    let result: ThumbnailResult = { kind: 'none', code: 'unavailable' };
    for (const quality of QUALITIES) {
      const run = await deps.runner.run(
        containerArgs(tag, deps.name(), format, quality),
        bytes,
        MAX_THUMBNAIL_BYTES + 1,
        TIMEOUT_MS,
      );
      result = judge(run);
      if (result.kind === 'made' || result.code !== 'over_size') break;
    }
    return result.kind === 'made' ? result : none(result.code);
  } catch (error) {
    deps.logger.error('cloud.thumbnail_runner_failed', { id: file.id, error });
    return none('runner_failed');
  }
}
