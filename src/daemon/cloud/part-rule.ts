// The direct upload's part rule (the web repository's plan direct-uploads.md, Encryption of the object; R3, R6): the
// same function infra's `hosts-uploads/part-rule.ts`, the website's page and this host apply, checked by each against
// the shared vectors' `partRule` and `partRuleRefused` (tests/fixtures/cloud/upload-vectors.json).
//
// `size` is the plaintext's bytes, a safe integer from 1 to 53,676,605,440,000 (10,000 parts of 5 GiB - 1 MiB: S3's own
// bound, not a product cap). Each part but the last holds `partBytes` of plaintext: 8 MiB, or, for a file over 10,000 x
// 8 MiB, `ceil(size / 10,000)` rounded up to a whole MiB. Each part's ciphertext is its plaintext and a 16-byte tag, so
// the object holds `bytes = size + 16 x parts`.

/** One MiB. */
const MIB = 1_048_576;
/** S3's most parts an upload (read 2026-12-07, docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html). */
const MAX_PARTS = 10_000;
/** A part's plaintext below the step: 8 MiB. */
const DEFAULT_PART_MIB = 8;
const DEFAULT_PART_BYTES = DEFAULT_PART_MIB * MIB;
/** The largest file: 10,000 parts of 5,367,660,544 bytes. */
export const MAX_UPLOAD_SIZE = 53_676_605_440_000;
/** The tag AES-256-GCM adds to each part. */
export const TAG_BYTES = 16;

/** A file's parts: the plaintext of each but the last, their count, and the object's ciphertext bytes. */
export interface PartFigures {
  readonly partBytes: number;
  readonly parts: number;
  readonly bytes: number;
}

/** The part figures of a file of `size` bytes, or undefined for a size outside 1..53,676,605,440,000. */
export function partRule(size: number): PartFigures | undefined {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_UPLOAD_SIZE) return undefined;
  const partBytes =
    size <= MAX_PARTS * DEFAULT_PART_BYTES ? DEFAULT_PART_BYTES : Math.ceil(Math.ceil(size / MAX_PARTS) / MIB) * MIB;
  const parts = Math.ceil(size / partBytes);
  return { partBytes, parts, bytes: size + TAG_BYTES * parts };
}
