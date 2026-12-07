// The uploader's reading of a `429`'s `Retry-After` through the production client of the two host routes
// (`HttpsArtifactCloud`; the web plan cloud-connect-artifacts.md, R35, and the lead's call of 2026-11-29 that the cloud's
// API exposes the header to the website): a whole number of seconds from 1 to 120 is the wait, and anything else (no
// header, 0, 121, a fraction, a negative, a plus sign, an exponent, hexadecimal, a date, four digits, a space inside) is
// no wait at all, which the uploader then replaces with its own 5 seconds (`cloud-artifacts.test.ts`, "waits out a 429").
// The two routes read it the same way.

import { describe, expect, it } from 'vitest';

import { HttpsArtifactCloud, type UploadRequest } from '../../src/daemon/cloud/artifacts-cloud.js';
import type { RequestSigner } from '../../src/daemon/cloud/client.js';

const SHORTEST = 1;
const LONGEST = 120;
const SOME = 30;
const TOO_MANY_REQUESTS = 429;
const ID_LENGTH = 32;
const SHA256_LENGTH = 64;
const ID = 'a'.repeat(ID_LENGTH);
const NO_SIGNATURE: RequestSigner = { headers: () => ({}) };
const REQUEST: UploadRequest = {
  id: ID,
  size: 1,
  sha256: 'b'.repeat(SHA256_LENGTH),
  name: 'a.png',
  type: 'image/png',
  channel: 'chat',
  who: 'owner',
  thumbSize: 0,
  thumbSha256: null,
};

/** The client over a `fetch` that answers every request with a `429` carrying `header` (or none when null). */
function throttledBy(header: string | null): HttpsArtifactCloud {
  return new HttpsArtifactCloud({
    fetch: () =>
      Promise.resolve(
        new Response(null, { status: TOO_MANY_REQUESTS, headers: header === null ? {} : { 'retry-after': header } }),
      ),
    schedule: () => () => undefined,
    host: () => Promise.resolve({ cloud: 'https://api.example.test', signer: NO_SIGNATURE, token: 't' }),
  });
}

const upload = (header: string | null): Promise<unknown> =>
  throttledBy(header).upload(REQUEST, new AbortController().signal);
const done = (header: string | null): Promise<unknown> =>
  throttledBy(header).done(ID, 'owner', false, new AbortController().signal);

describe("a 429's Retry-After through the production client (R35)", () => {
  it.each([
    ['the shortest wait', String(SHORTEST), SHORTEST],
    ['an ordinary wait', String(SOME), SOME],
    ['the longest wait', String(LONGEST), LONGEST],
  ])(
    'takes %s as the seconds the cloud asked, on the upload route and the done route',
    async (_name, header, seconds) => {
      expect(await upload(header)).toEqual({ kind: 'slow', retryAfterSeconds: seconds });
      expect(await done(header)).toEqual({ kind: 'slow', retryAfterSeconds: seconds });
    },
  );

  it.each([
    ['no header', null],
    ['an empty one', ''],
    ['zero', '0'],
    ['one over the longest', String(LONGEST + 1)],
    ['four digits', '1000'],
    ['a fraction', '1.5'],
    ['a negative', '-5'],
    ['a plus sign', '+30'],
    ['an exponent, which Number() reads as 100', '1e2'],
    ['hexadecimal, which Number() reads as 16', '0x10'],
    // Headers trims the padding of a value itself, so " 30" would reach the client as "30"; a space inside survives.
    ['a count with a space inside', '3 0'],
    ['a date', 'Wed, 21 Oct 2026 07:28:00 GMT'],
  ])(
    'takes %s as no wait, for the uploader to replace with its own 5 seconds, on both routes',
    async (_name, header) => {
      expect(await upload(header)).toEqual({ kind: 'slow', retryAfterSeconds: undefined });
      expect(await done(header)).toEqual({ kind: 'slow', retryAfterSeconds: undefined });
    },
  );
});
