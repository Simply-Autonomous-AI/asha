// An image's bytes for the host's direct-upload tests (the web repository's plan direct-uploads.md, `amend-sdk`): a PNG
// of a given size and the lower-hex sha256 the page names for it.

import { createHash } from 'node:crypto';

/** A prime, so the filler's bytes never line up with a chunk's edges. */
const FILLER_CYCLE = 251;

/** A PNG of `size` bytes: its signature, then bytes counting up. */
export function pngOf(size: number): Buffer {
  const bytes = Buffer.from(Array.from({ length: size }, (_, index) => index % FILLER_CYCLE));
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
  return bytes;
}

export function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
