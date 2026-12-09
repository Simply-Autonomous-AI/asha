// The thumbnail program's rules (web plan cloud-connect-artifacts R30, R40, R42), kept free of sharp so that the
// harness's unit tests hold them on any machine; main.ts applies them inside the container.

/** The four formats a thumbnail is made from, as the daemon names them after it checked the file's signature (R40). */
const FORMATS = ['jpeg', 'png', 'gif', 'webp'] as const;
export type Format = (typeof FORMATS)[number];

/** The one libvips loader each format may use; every other loader is blocked before a byte is read (R42). */
export const LOADER: Readonly<Record<Format, string>> = {
  jpeg: 'VipsForeignLoadJpegBuffer',
  png: 'VipsForeignLoadPngBuffer',
  gif: 'VipsForeignLoadNsgifBuffer',
  webp: 'VipsForeignLoadWebpBuffer',
};

/** Every libvips loader: blocked first, then the one of LOADER unblocked. */
export const ALL_LOADERS = 'VipsForeignLoad';

/** The longer side of a thumbnail, in pixels (R30). */
export const MAX_SIDE = 320;

/**
 * The most pixels a picture may declare before it is decoded: 16,384 squared, past a 200-megapixel phone's photo, as
 * the image edit's decode bound is (modules' engine.py). A picture past it is refused, never decoded; a file has no
 * largest size (the owner, 2026-12-07: "it should not have any such limit. Some phones take photos at up to 200 MBs."),
 * since the daemon gives the container memory for the file's own bytes.
 */
export const MAX_INPUT_PIXELS = 268_435_456;

/** The two qualities: the first try, and the one retry when the first is over 100 KB (R30). */
export const QUALITIES = [80, 50] as const;

/**
 * Exit codes the daemon logs (R30); nothing else is written but the JPEG on standard output. `wrongSize`: the input
 * was not the size the daemon named; `tooManyPixels`: the picture declares more than {@link MAX_INPUT_PIXELS}.
 */
export const EXIT = { ok: 0, usage: 2, wrongSize: 3, wrongFormat: 4, failed: 5, tooManyPixels: 6 } as const;

export interface Request {
  readonly format: Format;
  readonly quality: number;
  /** The file's size in bytes, which the input must be exactly. */
  readonly size: number;
}

/**
 * A size as the daemon writes it: decimal digits, no leading zero. Matches `"200000000"`; rejects `"0"`, `"01"`, `"1e3"`.
 * https://regex101.com/?regex=%5E%5B1-9%5D%5Cd*%24&testString=200000000
 */
const SIZE = /^[1-9]\d*$/;

/** The program's three arguments, `<format> <quality> <size>`, or null for anything else. */
export function parseArguments(argv: readonly string[]): Request | null {
  if (argv.length !== 3) return null;
  const [format, quality, size] = argv;
  if (!FORMATS.includes(format as Format)) return null;
  const q = Number(quality);
  if (!(QUALITIES as readonly number[]).includes(q)) return null;
  if (size === undefined || !SIZE.test(size) || !Number.isSafeInteger(Number(size))) return null;
  return { format: format as Format, quality: q, size: Number(size) };
}

/**
 * The input read into one buffer of exactly `size` bytes, allocated once, so a file is held once and not again as its
 * chunks; null when the input ends short of `size` or runs past it.
 */
export async function readExactly(input: AsyncIterable<Uint8Array>, size: number): Promise<Buffer | null> {
  const buffer = Buffer.allocUnsafe(size);
  let at = 0;
  for await (const chunk of input) {
    if (at + chunk.length > size) return null;
    buffer.set(chunk, at);
    at += chunk.length;
  }
  return at === size ? buffer : null;
}

/** Whether a picture of `width` by `height` declares more pixels than {@link MAX_INPUT_PIXELS}, or no size at all. */
export function tooManyPixels(width: number | undefined, height: number | undefined): boolean {
  if (width === undefined || height === undefined) return true;
  return width * height > MAX_INPUT_PIXELS;
}
