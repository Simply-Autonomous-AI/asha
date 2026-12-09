// The relay-token answer's `uploads` (the web repository's plan direct-uploads.md R1; A1, the harness's half): a body
// field of the mint's answer, never a claim of its token, read leniently, so an answer with `uploads: true` grants the
// direct path, one without it or with any other value grants none, and a token whose answer carries it is still taken
// by the exact-claims check (`acct,aud,exp,hst,iat,rol,stg`). `bucket` is read with `artifacts` off and `uploads` on.

import { createSign, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { parseGrant } from '../../src/daemon/cloud/relay-api.js';
import { byCodeUnit } from '../../src/shared/order.js';

const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const HOST_ID = Buffer.alloc(16, 0x0f).toString('base64url');
const HST = '0f'.repeat(16);
const ACCT = 'a1'.repeat(20);
const OCAL = 'ca'.repeat(20);
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A host token with `claims` added to the seven a host token has. */
function hostToken(claims: Record<string, unknown> = {}): string {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64({
    aud: 'sa-relay',
    rol: 'host',
    acct: ACCT,
    hst: HST,
    stg: 'beta',
    iat: 1_000,
    exp: 1_300,
    ...claims,
  })}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

/** The mint's 200 body, `extra` added. */
function body(extra: Record<string, unknown> = {}, token = hostToken()): Record<string, unknown> {
  return {
    token,
    acct: ACCT,
    hst: HST,
    ocal: OCAL,
    keys: [{ kid: 'k1', publicKey: PEM }],
    hosts: {
      http: 'abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com',
      realtime: 'abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com',
    },
    channels: true,
    grants: [],
    ...extra,
  };
}

/** What parseGrant read of `uploads`, `artifacts` and `bucket`, or why it refused. */
function read(given: Record<string, unknown>): unknown {
  const parsed = parseGrant(given, HOST_ID);
  return parsed.ok
    ? { uploads: parsed.grant.uploads, artifacts: parsed.grant.artifacts, bucket: parsed.grant.bucket }
    : parsed;
}

describe("the relay-token answer's uploads (direct-uploads R1; A1)", () => {
  it('reads an answer with uploads true and a bucket, artifacts off', () => {
    expect(read(body({ uploads: true, bucket: BUCKET }))).toEqual({ uploads: true, artifacts: false, bucket: BUCKET });
  });

  it('reads an answer without uploads as false', () => {
    expect(read(body({ artifacts: true, bucket: BUCKET }))).toEqual({
      uploads: false,
      artifacts: true,
      bucket: BUCKET,
    });
    expect(read(body())).toEqual({ uploads: false, artifacts: false, bucket: undefined });
  });

  it('reads any value of uploads but true as false, leniently, and still takes the grant', () => {
    expect([false, 'true', 1, null, {}].map((uploads) => read(body({ uploads })))).toEqual(
      Array.from({ length: 5 }, () => ({ uploads: false, artifacts: false, bucket: undefined })),
    );
  });

  it("takes a token whose answer carries uploads: its claims are still exactly the host token's seven", () => {
    const parsed = parseGrant(body({ uploads: true, bucket: BUCKET }), HOST_ID);
    expect(parsed.ok).toBe(true);
    const token = parsed.ok ? parsed.grant.token : '';
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as object;
    expect(Object.keys(claims).sort(byCodeUnit)).toEqual(['acct', 'aud', 'exp', 'hst', 'iat', 'rol', 'stg']);
  });

  it('refuses a token that carries uploads as a claim: a new fact is a body field, never a claim', () => {
    expect(parseGrant(body({ uploads: true, bucket: BUCKET }, hostToken({ uploads: true })), HOST_ID)).toEqual({
      ok: false,
      why: 'the token is not a host token for this host',
    });
  });
});
