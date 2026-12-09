// The thumbnail program (web plan cloud-connect-artifacts R30, R42): one picture on standard input, one JPEG of at
// most 320 pixels a side on standard output, made with sharp, every libvips loader blocked but the one the daemon
// named. It runs only in its container (images/thumbnailer/Dockerfile), where sharp is under /opt/thumbnailer.

import { createRequire } from 'node:module';

import {
  ALL_LOADERS,
  EXIT,
  LOADER,
  MAX_INPUT_PIXELS,
  MAX_SIDE,
  parseArguments,
  readExactly,
  tooManyPixels,
} from './rules.js';

/** The part of sharp's API this program uses (its type declarations at 0.35.5). */
interface Pipeline {
  metadata(): Promise<{ readonly format?: string; readonly width?: number; readonly height?: number }>;
  rotate(): Pipeline;
  resize(width: number, height: number, options: { fit: 'inside'; withoutEnlargement: boolean }): Pipeline;
  jpeg(options: { quality: number }): Pipeline;
  toBuffer(): Promise<Buffer>;
}
interface Sharp {
  (input: Buffer, options: { limitInputPixels: number | false; failOn: 'error'; animated: false }): Pipeline;
  block(options: { operation: string[] }): void;
  unblock(options: { operation: string[] }): void;
  concurrency(threads: number): number;
  cache(enabled: false): unknown;
}

async function main(): Promise<number> {
  const request = parseArguments(process.argv.slice(2));
  if (request === null) return EXIT.usage;
  const sharp = createRequire(import.meta.url)('sharp') as Sharp;
  sharp.block({ operation: [ALL_LOADERS] });
  sharp.unblock({ operation: [LOADER[request.format]] });
  sharp.concurrency(1);
  sharp.cache(false);
  const input = await readExactly(process.stdin as AsyncIterable<Buffer>, request.size);
  if (input === null) return EXIT.wrongSize;
  // The header alone, read with no pixel limit so that a picture past the bound is refused by its own code, not by
  // sharp's error (which would be the failure code), before a pixel is decoded.
  const { format, width, height } = await sharp(input, {
    limitInputPixels: false,
    failOn: 'error',
    animated: false,
  }).metadata();
  if (format !== request.format) return EXIT.wrongFormat;
  if (tooManyPixels(width, height)) return EXIT.tooManyPixels;
  const image = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', animated: false });
  const output = await image
    .rotate()
    .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: request.quality })
    .toBuffer();
  process.stdout.write(output);
  return EXIT.ok;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`thumbnail failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = EXIT.failed;
  },
);
