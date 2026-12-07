// The host's request signature (Cloud Connect 1, docs/plans/archive/cloud-connect-binding.md; the web plan's R10, R40 and its
// "API contract § Signed requests"). A bound host signs `bind/poll`, `checkin` and `unbind` with its Ed25519 key. The
// signed bytes are, joined by `\n` with no trailing newline:
//
//   METHOD
//   the path exactly as sent (percent-encoding never decoded), plus `?` and the query only when there is one
//   lower-case hex SHA-256 of the body bytes (of the empty string for none)
//   the `x-sa-timestamp` header, Unix seconds in decimal
//
// `tests/fixtures/cloud/host-signature.json`, a byte copy of the infra repository's vector, fixes these bytes. Pure
// `node:crypto`: no network, no dependency.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

/** One request as it is sent: what the signature covers. */
export interface SignedRequest {
  /** Upper case: `POST`. */
  readonly method: string;
  /** The path exactly as sent, without a query: `/hosts/checkin`. */
  readonly path: string;
  /** The query without its `?`, or empty for none. */
  readonly rawQuery: string;
  /** The body exactly as sent, as UTF-8 text: `''` for none. */
  readonly body: string;
  /** Unix seconds in decimal, as the `x-sa-timestamp` header carries them. */
  readonly timestamp: string;
}

/**
 * An upper-case HTTP method. Matches `"POST"`; rejects `"post"`.
 * https://regex101.com/?regex=%5E%5BA-Z%5D%2B%24&testString=POST
 */
const METHOD = /^[A-Z]+$/;
/**
 * A path the canonical form can hold: it starts `/` and has no `?`, carriage return or newline. Matches
 * `"/hosts/checkin"`; rejects `"/a?b"`.
 * https://regex101.com/?regex=%5E%5C%2F%5B%5E%3F%5Cr%5Cn%5D*%24&testString=%2Fhosts%2Fcheckin
 */
const PATH = /^\/[^?\r\n]*$/;
/**
 * A query the canonical form can hold: no carriage return or newline. Matches `"attempt=2&probe=a%20b"`; rejects
 * `"a\nb"`.
 * https://regex101.com/?regex=%5E%5B%5E%5Cr%5Cn%5D*%24&testString=attempt%3D2%26probe%3Da%2520b
 */
const QUERY = /^[^\r\n]*$/;
/**
 * Decimal Unix seconds, no sign or leading zero. Matches `"1790000000"`; rejects `"01790000000"` and `"-5"`.
 * https://regex101.com/?regex=%5E(0%7C%5B1-9%5D%5Cd%7B0%2C11%7D)%24&testString=1790000000
 */
const TIMESTAMP = /^(0|[1-9]\d{0,11})$/;

/**
 * The exact bytes a request's signature covers. A method, path, query or timestamp the form cannot hold
 * unambiguously throws: never signed as something else (PRINCIPLES §9).
 */
export function canonicalBytes(request: SignedRequest): Buffer {
  if (!METHOD.test(request.method)) throw new Error(`cannot sign the method ${JSON.stringify(request.method)}`);
  if (!PATH.test(request.path)) throw new Error(`cannot sign the path ${JSON.stringify(request.path)}`);
  if (!QUERY.test(request.rawQuery)) throw new Error('cannot sign a query that holds a line break');
  if (!TIMESTAMP.test(request.timestamp))
    throw new Error(`cannot sign the timestamp ${JSON.stringify(request.timestamp)}`);
  const target = request.rawQuery === '' ? request.path : `${request.path}?${request.rawQuery}`;
  const bodyHash = createHash('sha256').update(request.body, 'utf8').digest('hex');
  return Buffer.from(`${request.method}\n${target}\n${bodyHash}\n${request.timestamp}`, 'utf8');
}

/** The request's signature: Ed25519 over its canonical bytes, base64url without padding. */
export function signRequest(privateKey: KeyObject, request: SignedRequest): string {
  return sign(null, canonicalBytes(request), privateKey).toString('base64url');
}

/** A host's key pair: the private key, and the public key as `bind/start` sends it (base64url of its 32 bytes). */
export interface HostKey {
  readonly privateKey: KeyObject;
  readonly publicKey: string;
}

/** A new Ed25519 key pair for a binding (the web plan's binding step 1). */
export function newHostKey(): HostKey {
  const { privateKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: publicKeyOf(privateKey) };
}

/** The raw 32-byte public key of an Ed25519 private key, base64url without padding (its JWK `x`). */
export function publicKeyOf(privateKey: KeyObject): string {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  if (jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') throw new Error('the host key is not an Ed25519 key');
  return jwk.x;
}

/** The private key as the binding store keeps it: PKCS #8 DER, base64url. */
export function exportHostKey(privateKey: KeyObject): string {
  return privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
}

/** A private key the binding store kept (exportHostKey's form); anything but an Ed25519 key throws. */
export function importHostKey(stored: string): HostKey {
  const privateKey = createPrivateKey({ key: Buffer.from(stored, 'base64url'), format: 'der', type: 'pkcs8' });
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('the stored host key is not an Ed25519 key');
  return { privateKey, publicKey: publicKeyOf(privateKey) };
}
