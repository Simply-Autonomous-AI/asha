// The host's request signature (docs/plans/archive/cloud-connect-binding.md; the web plan's R10, R40, A19).
//
// `tests/fixtures/cloud/host-signature.json` is the infra repository's `tests/fixtures/host-signature.json` minus one
// field, `testOnlyKeyPair.privateKeyJwkD`: the harness keeps no private key, so the public release's secret scan
// (`npm run scan:secrets`, no exceptions) passes. Every other field is infra's, pinned below by the SHA-256 of the
// parsed copy's `JSON.stringify` — the value computed from infra's file with that one field deleted. Ed25519 is
// deterministic and a signature verifies only over the exact bytes it signed, so the harness's canonical bytes are
// proved identical to infra's by verifying each case's recorded signature, under the vector's public key, over the
// bytes the harness rebuilds from the case's inputs. The signer itself is checked under a freshly generated key.

import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HostSigner } from '../../src/daemon/cloud/client.js';
import {
  canonicalBytes,
  exportHostKey,
  importHostKey,
  newHostKey,
  publicKeyOf,
  signRequest,
} from '../../src/daemon/cloud/signature.js';

const VECTOR_FILE = join(import.meta.dirname, '..', 'fixtures', 'cloud', 'host-signature.json');
/**
 * SHA-256 of `JSON.stringify` of infra's `tests/fixtures/host-signature.json` with `testOnlyKeyPair.privateKeyJwkD`
 * deleted (infra's own whole-file pin is c4425209…adac). Recompute it from infra's file when the vector changes there.
 */
const VECTOR_FIELDS_SHA256 = '231fd4341c4b13c4733e03254c459337ac7b44713cdc0d3e0c5f30987716acd3';

interface Case {
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly rawQuery: string;
  readonly body: string;
  readonly timestamp: string;
  readonly canonical: string;
  readonly canonicalHex: string;
  readonly signature: string;
  readonly expected: { readonly result: string };
}

const vector = JSON.parse(readFileSync(VECTOR_FILE, 'utf8')) as {
  readonly algorithm: string;
  readonly testOnlyKeyPair: { readonly publicKey: string };
  readonly cases: readonly Case[];
};
const vectorPublicKey = createPublicKey({
  key: { kty: 'OKP', crv: 'Ed25519', x: vector.testOnlyKeyPair.publicKey },
  format: 'jwk',
});

describe('the signature vector (R40)', () => {
  it('is infra’s vector minus its private key: the remaining fields hash to the pinned value', () => {
    expect(Object.keys(vector.testOnlyKeyPair)).toEqual(['publicKey']);
    expect(createHash('sha256').update(JSON.stringify(vector)).digest('hex')).toBe(VECTOR_FIELDS_SHA256);
  });

  it('holds seven Ed25519 cases', () => {
    expect([vector.algorithm, vector.cases.length]).toEqual(['Ed25519', 7]);
  });

  for (const c of vector.cases)
    it(`rebuilds "${c.name}": its canonical bytes, proved by the recorded signature`, () => {
      const canonical = canonicalBytes({
        method: c.method,
        path: c.path,
        rawQuery: c.rawQuery,
        body: c.body,
        timestamp: c.timestamp,
      });
      expect(canonical.toString('utf8')).toBe(c.canonical);
      expect(canonical.toString('hex')).toBe(c.canonicalHex);
      // The case of another request's signature is the one the cloud refuses: it must not verify over these bytes.
      const verified = verify(null, canonical, vectorPublicKey, Buffer.from(c.signature, 'base64url'));
      expect(verified).toBe(c.expected.result !== 'bad_signature');
    });
});

describe('the canonical form refuses what it cannot hold unambiguously', () => {
  const base = { method: 'POST', path: '/hosts/checkin', rawQuery: '', body: '', timestamp: '1790000000' };

  it.each([
    [{ method: 'post' }, 'cannot sign the method "post"'],
    [{ path: '/hosts/checkin?x=1' }, 'cannot sign the path "/hosts/checkin?x=1"'],
    [{ path: 'hosts/checkin' }, 'cannot sign the path "hosts/checkin"'],
    [{ path: '/a\nb' }, 'cannot sign the path "/a\\nb"'],
    [{ rawQuery: 'a\nb' }, 'cannot sign a query that holds a line break'],
    [{ timestamp: '01790000000' }, 'cannot sign the timestamp "01790000000"'],
    [{ timestamp: '-5' }, 'cannot sign the timestamp "-5"'],
  ])('refuses %j', (change, message) => {
    expect(() => canonicalBytes({ ...base, ...change })).toThrow(message);
  });
});

describe('the host key', () => {
  it('is kept as PKCS #8 and read back as the same key', () => {
    const key = newHostKey();
    // 43 base64url characters: 32 bytes, unpadded.
    expect(Buffer.from(key.publicKey, 'base64url')).toHaveLength(32);
    expect(key.publicKey).toHaveLength(43);
    const back = importHostKey(exportHostKey(key.privateKey));
    expect(back.publicKey).toBe(key.publicKey);
  });

  it('refuses a stored key that is not Ed25519', () => {
    const { privateKey: rsa } = generateKeyPairSync('rsa', { modulusLength: 1024 });
    expect(() => importHostKey(rsa.export({ format: 'der', type: 'pkcs8' }).toString('base64url'))).toThrow(
      'the stored host key is not an Ed25519 key',
    );
  });
});

describe('the signer of a request (R52)', () => {
  const key = newHostKey();
  const verifies = (method: string, path: string, headers: Readonly<Record<string, string>>): boolean =>
    verify(
      null,
      canonicalBytes({ method, path, rawQuery: '', body: '', timestamp: headers['x-sa-timestamp'] ?? '' }),
      createPublicKey(key.privateKey),
      Buffer.from(headers['x-sa-signature'] ?? '', 'base64url'),
    );

  it('signs so the signature verifies under a freshly generated key pair', () => {
    const request = { method: 'POST', path: '/hosts/checkin', rawQuery: 'a=1', body: '{}', timestamp: '1790000000' };
    const signature = signRequest(key.privateKey, request);
    expect(publicKeyOf(key.privateKey)).toBe(key.publicKey);
    expect(
      verify(null, canonicalBytes(request), createPublicKey(key.privateKey), Buffer.from(signature, 'base64url')),
    ).toBe(true);
  });

  it('signs at the clock plus the offset a clock_skew taught, in whole seconds', () => {
    let now = 1_790_000_000_400;
    const signer = new HostSigner(key.privateKey, () => now);
    const first = signer.headers('POST', '/hosts/unbind', '');
    expect(first['x-sa-timestamp']).toBe('1790000000');
    expect(verifies('POST', '/hosts/unbind', first)).toBe(true);
    // The cloud is 12 minutes ahead: the next request is stamped at its time.
    now = 1_789_999_280_000;
    signer.correct(1_790_000_000_000);
    expect(signer.offsetMs).toBe(720_000);
    const second = signer.headers('POST', '/hosts/unbind', '');
    expect(second['x-sa-timestamp']).toBe('1790000000');
    expect(verifies('POST', '/hosts/unbind', second)).toBe(true);
  });
});
