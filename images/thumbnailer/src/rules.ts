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

/** The largest input read, in bytes: a file over 50 MB gets no thumbnail (Thumbnails), and nothing larger is read. */
export const MAX_INPUT_BYTES = 50 * 1024 * 1024;

/** The most pixels a picture may declare before it is decoded: a decompression bomb is refused, not decoded. */
export const MAX_INPUT_PIXELS = 40_000_000;

/** The two qualities: the first try, and the one retry when the first is over 100 KB (R30). */
export const QUALITIES = [80, 50] as const;

/** Exit codes the daemon logs (R30); nothing else is written but the JPEG on standard output. */
export const EXIT = { ok: 0, usage: 2, tooLarge: 3, wrongFormat: 4, failed: 5 } as const;

export interface Request {
  readonly format: Format;
  readonly quality: number;
}

/** The program's two arguments, `<format> <quality>`, or null for anything else. */
export function parseArguments(argv: readonly string[]): Request | null {
  if (argv.length !== 2) return null;
  const [format, quality] = argv;
  if (!FORMATS.includes(format as Format)) return null;
  const q = Number(quality);
  if (!(QUALITIES as readonly number[]).includes(q)) return null;
  return { format: format as Format, quality: q };
}
